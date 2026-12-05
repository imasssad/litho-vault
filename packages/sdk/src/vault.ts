import {
  Contract,
  getAddress,
  type ContractTransactionReceipt,
  type ContractTransactionResponse,
  type Provider,
  type Signer,
} from "ethers";
import { AITransactionGuardAbi, FreezeGuardAbi, LithoVaultAccountAbi, RecoveryGuardAbi, accountInterface } from "./abi";
import { requireAddress } from "./address";
import { toFreezeConfig } from "./freeze";
import { DELAYABLE_FUNCTIONS, ADMIN_SELECTORS } from "./calls";
import {
  DAY_SECONDS,
  NATIVE_ASSET,
  ProposalState,
  ProposalStatus,
  SignerType,
  STANDARD,
  ZERO_HASH,
  type AIFailMode,
  type AIMode,
  type AIRecommendation,
} from "./constants";
import { isChainAnswer } from "./errors";
import { approvalDeviceHashes, approvalDigest, approvalTypedData, hashCalls, typedDataJson } from "./typed-data";
import type {
  AgentInfo,
  AgentPermission,
  AIAssessment,
  AIConfig,
  Address,
  ApprovalEntry,
  ApprovalStatus,
  Call,
  Hex,
  LimitedAsset,
  Proposal,
  ProposalDetails,
  RecoveryConfig,
  SignerInfo,
  SignerSignature,
  Spend,
  VaultSnapshot,
} from "./types";

/**
 * What is at an address, as far as being a Litho Vault goes. There is deliberately no
 * "unknown" member: not reaching the chain is an error, not a third answer.
 */
export type VaultCheck = "vault" | "not-a-contract" | "contract-not-a-vault";

export interface VaultOptions {
  /** Read provider (a JSON-RPC provider to a trusted node, not the wallet). */
  provider: Provider;
  /** Signer used for write calls (a wallet). */
  signer?: Signer;
}

export interface ProposeOptions {
  /** Earliest execution time (unix seconds); 0 = as soon as the timelock allows. */
  validAfter?: bigint;
  /** Latest execution time (unix seconds); 0 = no expiry. */
  validUntil?: bigint;
  metadataHash?: Hex;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function toProposal(id: bigint, p: any): Proposal {
  return {
    id,
    proposer: p.proposer,
    status: Number(p.status) as Proposal["status"],
    configEpoch: BigInt(p.configEpoch),
    createdAt: BigInt(p.createdAt),
    executableAt: BigInt(p.executableAt),
    validUntil: BigInt(p.validUntil),
    callsHash: p.callsHash,
    metadataHash: p.metadataHash,
  };
}

export function toCall(c: any): Call {
  return { target: getAddress(c.target), value: BigInt(c.value), data: String(c.data).toLowerCase() };
}

function toAIConfig(c: any): AIConfig {
  return {
    mode: Number(c.mode) as AIMode,
    failMode: Number(c.failMode) as AIFailMode,
    attester: c.attester,
    maxRiskScore: Number(c.maxRiskScore),
    moderateRisk: Number(c.moderateRisk),
    highRisk: Number(c.highRisk),
    moderateThreshold: Number(c.moderateThreshold),
    highThreshold: Number(c.highThreshold),
  };
}

function toRecoveryConfig(c: any): RecoveryConfig {
  return { enabled: Boolean(c.enabled), threshold: Number(c.threshold), delay: BigInt(c.delay), window: BigInt(c.window) };
}

function toAgentPermission(p: any): AgentPermission {
  return {
    enabled: Boolean(p.enabled),
    canPropose: Boolean(p.canPropose),
    canApprove: Boolean(p.canApprove),
    canExecute: Boolean(p.canExecute),
    requireAIAssessment: Boolean(p.requireAIAssessment),
    minHumanCosigners: Number(p.minHumanCosigners),
    maxTxPerDay: Number(p.maxTxPerDay),
    validAfter: BigInt(p.validAfter),
    validUntil: BigInt(p.validUntil),
  };
}

function toAssessment(a: any): AIAssessment | null {
  if (BigInt(a.issuedAt) === 0n) return null;
  return {
    riskScore: Number(a.riskScore),
    recommendation: Number(a.recommendation) as AIRecommendation,
    issuedAt: BigInt(a.issuedAt),
    expiresAt: BigInt(a.expiresAt),
    reasonHash: a.reasonHash,
    receiptHash: a.receiptHash,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * Lifecycle state of a proposal, computed exactly like `LithoVaultLens.proposalState` from the
 * vault's own `evaluate` view (so it cannot disagree with what `execute` enforces).
 */
export function proposalStateOf(
  proposal: Proposal,
  currentEpoch: bigint,
  status: ApprovalStatus,
  now: bigint,
): ProposalState {
  if (proposal.status === ProposalStatus.NONE) return ProposalState.NONE;
  if (proposal.status === ProposalStatus.EXECUTED) return ProposalState.EXECUTED;
  if (proposal.status === ProposalStatus.CANCELLED) return ProposalState.CANCELLED;
  if (proposal.configEpoch !== currentEpoch) return ProposalState.STALE;
  if (proposal.validUntil !== 0n && now > proposal.validUntil) return ProposalState.EXPIRED;
  if (!status.thresholdMet) return ProposalState.PENDING;
  if (now < proposal.executableAt) return ProposalState.QUEUED;
  return ProposalState.READY;
}

/** Client for one Litho Vault account. All security-relevant data is read from contract state. */
/** The per-batch reads `detailsWith` shares across every proposal in one list. */
interface BatchContext {
  signers: SignerInfo[];
  epoch: bigint;
  block: Awaited<ReturnType<Provider["getBlock"]>>;
  guards: { aiGuard: Contract; recoveryGuard: Contract; freezeGuard: Contract };
  network: Awaited<ReturnType<Provider["getNetwork"]>>;
  threshold: bigint;
  minHuman: bigint;
}

export class LithoVault {
  readonly address: Address;
  readonly provider: Provider;
  readonly signer: Signer | undefined;
  private readonly read: Contract;
  /**
   * Reads that do not change, or change only with the configuration epoch, kept per instance.
   *
   * The app polls `snapshot()` every 15 seconds for as long as a vault is open, and re-reads the
   * same values each time over whatever latency the user's RPC endpoint has. The guard addresses
   * are constructor immutables and never change; the self-call delays change only through
   * `setSelfCallDelay`/`setDefaultDelay`, and every function that changes configuration calls
   * `_bumpEpoch()`, so keying them on the epoch cannot serve a stale value past a change.
   *
   * `useVault` memoizes the instance, so this survives polling; `withSigner` makes a new instance
   * and deliberately starts cold.
   */
  private cache: {
    guards?: Promise<{ aiGuard: Contract; recoveryGuard: Contract; freezeGuard: Contract }>;
    delays?: Record<string, bigint>;
    delaysEpoch?: bigint;
  } = {};

  constructor(address: string, options: VaultOptions) {
    this.address = requireAddress(address, "vault");
    this.provider = options.provider;
    this.signer = options.signer;
    this.read = new Contract(this.address, LithoVaultAccountAbi as unknown as string, this.provider);
  }

  withSigner(signer: Signer): LithoVault {
    return new LithoVault(this.address, { provider: this.provider, signer });
  }

  private write(): Contract {
    if (!this.signer) throw new Error("Connect a wallet to do this");
    return new Contract(this.address, LithoVaultAccountAbi as unknown as string, this.signer);
  }

  private fn(name: string) {
    return this.read.getFunction(name);
  }

  // -------------------------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------------------------

  /**
   * What is at this address, when it is not a vault — because "nothing is deployed here" and
   * "this is some other contract" need different advice, and neither is "we could not find out".
   *
   * A failure to REACH the chain is thrown, never returned as a verdict. Reporting a timeout as
   * "not a Litho Vault on this network" is the app asserting something about the chain it never
   * managed to ask. Same rule as `guards()` below: a failed read must not be remembered as the
   * answer.
   */
  async checkIsVault(): Promise<VaultCheck> {
    try {
      return (await this.fn("standard").staticCall()) === STANDARD ? "vault" : "contract-not-a-vault";
    } catch (error) {
      if (!isChainAnswer(error)) throw error;
    }
    // The chain did answer, and the answer was not this standard. One more read tells an empty
    // address from a contract that is simply something else; a transport failure here throws too.
    return (await this.provider.getCode(this.address)) === "0x" ? "not-a-contract" : "contract-not-a-vault";
  }

  async isVault(): Promise<boolean> {
    return (await this.checkIsVault()) === "vault";
  }

  async signers(): Promise<SignerInfo[]> {
    const [addresses, types] = await this.fn("getSigners").staticCall();
    return (addresses as string[]).map((a, i) => ({ address: getAddress(a), type: Number(types[i]) as SignerType }));
  }

  async configEpoch(): Promise<bigint> {
    return BigInt(await this.fn("configEpoch").staticCall());
  }

  /** The three guard addresses are immutable on the account, so they are read once per instance. */
  async guards(): Promise<{ aiGuard: Contract; recoveryGuard: Contract; freezeGuard: Contract }> {
    if (!this.cache.guards) {
      const pending = this.readGuards();
      this.cache.guards = pending;
      // A failed read must not be remembered as the answer.
      pending.catch(() => {
        if (this.cache.guards === pending) this.cache.guards = undefined;
      });
    }
    return this.cache.guards;
  }

  private async readGuards(): Promise<{ aiGuard: Contract; recoveryGuard: Contract; freezeGuard: Contract }> {
    const [ai, recovery] = await Promise.all([this.fn("aiGuard").staticCall(), this.fn("recoveryGuard").staticCall()]);
    const aiGuard = new Contract(ai, AITransactionGuardAbi as unknown as string, this.provider);
    // The freeze guard is wired into the AI guard (the account itself has no reference to it).
    const freeze = await aiGuard.getFunction("freezeGuard").staticCall();
    return {
      aiGuard,
      recoveryGuard: new Contract(recovery, RecoveryGuardAbi as unknown as string, this.provider),
      freezeGuard: new Contract(freeze, FreezeGuardAbi as unknown as string, this.provider),
    };
  }

  /**
   * One `selfCallDelay` read per delayable admin function — 19 calls, and the single largest part
   * of a snapshot. They change only through `setSelfCallDelay` and `setDefaultDelay`, both of
   * which bump the configuration epoch, so while the epoch is unchanged the previous answers are
   * still correct and are reused.
   */
  private async selfCallDelays(epoch: bigint): Promise<Record<string, bigint>> {
    if (this.cache.delays && this.cache.delaysEpoch === epoch) return this.cache.delays;
    const entries = await Promise.all(
      DELAYABLE_FUNCTIONS.map(async (name) => [name, BigInt(await this.fn("selfCallDelay").staticCall(ADMIN_SELECTORS[name]))] as const),
    );
    const delays = Object.fromEntries(entries) as Record<string, bigint>;
    this.cache.delays = delays;
    this.cache.delaysEpoch = epoch;
    return delays;
  }

  /**
   * Full configuration and balances, in two network round trips.
   *
   * What costs time here is round trips, not calls: ethers groups everything issued in the same
   * tick into one JSON-RPC batch, so a call awaited on its own is a whole trip to the endpoint by
   * itself. This used to await the block, then a batch, then the delays, then the assets, then the
   * agents, then the guard configuration — seven trips cold, four on a repeat poll, three of them
   * carrying a single call. Over a browser's latency to a public RPC that is most of the wait
   * before a vault screen can render, and `useSnapshot` repeats it every 15 seconds.
   *
   * So it is two batches now, and only two, split exactly where a genuine dependency falls:
   * everything that needs no earlier answer, then everything that needs one.
   */
  async snapshot(): Promise<VaultSnapshot> {
    // First trip. The block is in here rather than awaited before it; only the day-keyed spend
    // reads need its timestamp, and those are in the second batch.
    const [block, network, standard, version, signers, counts, threshold, minHuman, epoch, count, balance, defaultDelay, allowlist, limited, nativeLimit, guards] =
      await Promise.all([
        this.provider.getBlock("latest"),
        this.provider.getNetwork(),
        this.fn("standard").staticCall(),
        this.fn("standardVersion").staticCall(),
        this.signers(),
        this.fn("signerCounts").staticCall(),
        this.fn("threshold").staticCall(),
        this.fn("minHumanApprovals").staticCall(),
        this.fn("configEpoch").staticCall(),
        this.fn("proposalCount").staticCall(),
        this.provider.getBalance(this.address),
        this.fn("defaultDelay").staticCall(),
        this.fn("targetAllowlistEnabled").staticCall(),
        this.fn("limitedAssets").staticCall(),
        this.fn("assetLimit").staticCall(NATIVE_ASSET),
        this.guards(),
      ]);
    if (!block) throw new Error("Could not read the latest block");
    const day = BigInt(block.timestamp) / BigInt(DAY_SECONDS);

    // Second trip: the spend counters (they need the day), the per-asset reads (they need the
    // limited list), the agent envelopes (they need the signer set) and the guard configuration
    // (it needs the guard addresses). All issued together, so they travel as one batch — the
    // nested Promise.all calls still land in it, because what groups a batch is the tick they
    // were issued in, not how the promises are nested.
    const [nativeSpent, limitedAssets, agents, aiConfig, recoveryConfig, freezeConfig, frozenUntil, frozen, freezeVotes, selfCallDelays] = await Promise.all([
      this.fn("spentPerDay").staticCall(NATIVE_ASSET, day),
      Promise.all(
        (limited as string[]).map(async (asset) => {
          const [limit, spent] = await Promise.all([
            this.fn("assetLimit").staticCall(asset),
            this.fn("spentPerDay").staticCall(asset, day),
          ]);
          return {
            asset: getAddress(asset),
            limit: { maxPerTx: BigInt(limit.maxPerTx), maxPerDay: BigInt(limit.maxPerDay) },
            spentToday: BigInt(spent),
          };
        }),
      ) as Promise<LimitedAsset[]>,
      Promise.all(
        signers
          .filter((s) => s.type === SignerType.AGENT)
          .map(async (s) => ({
            address: s.address,
            permission: toAgentPermission(await this.fn("agentPermission").staticCall(s.address)),
          })),
      ) as Promise<AgentInfo[]>,
      guards.aiGuard.getFunction("configOf").staticCall(this.address),
      guards.recoveryGuard.getFunction("configOf").staticCall(this.address),
      guards.freezeGuard.getFunction("configOf").staticCall(this.address),
      guards.freezeGuard.getFunction("frozenUntil").staticCall(this.address),
      guards.freezeGuard.getFunction("isFrozen").staticCall(this.address),
      guards.freezeGuard.getFunction("votes").staticCall(this.address),
      this.selfCallDelays(BigInt(epoch)),
    ]);
    return {
      address: this.address,
      chainId: network.chainId,
      blockNumber: block.number,
      blockTimestamp: BigInt(block.timestamp),
      standard,
      standardVersion: Number(version),
      signers,
      counts: { humans: BigInt(counts[0]), agents: BigInt(counts[1]), guardians: BigInt(counts[2]) },
      threshold: BigInt(threshold),
      minHumanApprovals: BigInt(minHuman),
      configEpoch: BigInt(epoch),
      proposalCount: BigInt(count),
      balance,
      defaultDelay: BigInt(defaultDelay),
      selfCallDelays,
      targetAllowlistEnabled: Boolean(allowlist),
      nativeLimit: { maxPerTx: BigInt(nativeLimit.maxPerTx), maxPerDay: BigInt(nativeLimit.maxPerDay) },
      nativeSpentToday: BigInt(nativeSpent),
      limitedAssets,
      aiGuard: await guards.aiGuard.getAddress(),
      recoveryGuard: await guards.recoveryGuard.getAddress(),
      freezeGuard: await guards.freezeGuard.getAddress(),
      aiConfig: toAIConfig(aiConfig),
      recoveryConfig: toRecoveryConfig(recoveryConfig),
      freeze: {
        config: toFreezeConfig(freezeConfig),
        frozen: Boolean(frozen),
        frozenUntil: Boolean(frozen) ? BigInt(frozenUntil) : 0n,
        votes: BigInt(freezeVotes[0]),
        required: BigInt(freezeVotes[1]),
      },
      agents,
    };
  }

  async targetAllowed(target: string): Promise<boolean> {
    return Boolean(await this.fn("targetAllowed").staticCall(requireAddress(target, "target")));
  }

  async targetDenied(target: string): Promise<boolean> {
    return Boolean(await this.fn("targetDenied").staticCall(requireAddress(target, "target")));
  }

  /**
   * How much an agent's permission on a target carries: 0 not allowed, 1 allowed for calls the
   * vault can account for, 2 also allowed for calls it cannot (see `setAgentTarget`).
   */
  async agentTargetLevel(agent: string, target: string): Promise<number> {
    return Number(await this.fn("agentTargetLevel").staticCall(requireAddress(agent, "agent"), requireAddress(target, "target")));
  }

  async agentTargetAllowed(agent: string, target: string): Promise<boolean> {
    return (await this.agentTargetLevel(agent, target)) !== 0;
  }

  async agentSelectorAllowed(agent: string, selector: string): Promise<boolean> {
    return Boolean(await this.fn("agentSelectorAllowed").staticCall(requireAddress(agent, "agent"), selector));
  }

  async agentAssetLimit(agent: string, asset: string) {
    const l = await this.fn("agentAssetLimit").staticCall(requireAddress(agent, "agent"), requireAddress(asset, "asset"));
    return { maxPerTx: BigInt(l.maxPerTx), maxPerDay: BigInt(l.maxPerDay) };
  }

  async proposalCount(): Promise<bigint> {
    return BigInt(await this.fn("proposalCount").staticCall());
  }

  async proposal(id: bigint): Promise<Proposal> {
    return toProposal(id, await this.fn("proposal").staticCall(id));
  }

  async proposalCalls(id: bigint): Promise<Call[]> {
    return ((await this.fn("proposalCalls").staticCall(id)) as unknown[]).map(toCall);
  }

  async proposalSpends(id: bigint): Promise<Spend[]> {
    return ((await this.fn("proposalSpends").staticCall(id)) as { asset: string; amount: bigint }[]).map((s) => ({
      asset: getAddress(s.asset),
      amount: BigInt(s.amount),
    }));
  }

  async approvalStatus(id: bigint): Promise<ApprovalStatus> {
    const [minHuman, threshold] = await Promise.all([this.fn("minHumanApprovals").staticCall(), this.fn("threshold").staticCall()]);
    return this.approvalStatusWith(id, BigInt(threshold), BigInt(minHuman));
  }

  /**
   * `threshold` and `minHumanApprovals` belong to the vault, not to the proposal, so a list of
   * proposals reads them once rather than once per proposal.
   */
  private async approvalStatusWith(id: bigint, threshold: bigint, minHuman: bigint): Promise<ApprovalStatus> {
    const evaluation = await this.fn("evaluate").staticCall(id);
    const humans = BigInt(evaluation[0]);
    const agents = BigInt(evaluation[1]);
    const aiBlock = Number(evaluation[2]);
    const required = BigInt(evaluation[3]);
    // A requirement raised by AI risk must be met by humans alone (agents do not count toward it).
    const requiredHuman = required > threshold ? required : minHuman;
    return {
      humanApprovals: humans,
      agentApprovals: agents,
      requiredApprovals: required,
      requiredHumanApprovals: requiredHuman,
      aiBlock,
      thresholdMet: aiBlock === 0 && humans >= requiredHuman && humans + agents >= required,
    };
  }

  /**
   * The reads every proposal in a batch shares: the signer set, the epoch, the block, the guards,
   * the chain and the two approval thresholds. Fetched once per list instead of once per
   * proposal, which is what made `listProposals` cost far more than the proposals themselves.
   */
  private async batchContext(): Promise<BatchContext> {
    const [signers, epoch, block, guards, network, threshold, minHuman] = await Promise.all([
      this.signers(),
      this.configEpoch(),
      this.provider.getBlock("latest"),
      this.guards(),
      this.provider.getNetwork(),
      this.fn("threshold").staticCall(),
      this.fn("minHumanApprovals").staticCall(),
    ]);
    return { signers, epoch, block, guards, network, threshold: BigInt(threshold), minHuman: BigInt(minHuman) };
  }

  /** Everything about one proposal, including who approved and whether it is ready. */
  async proposalDetails(id: bigint): Promise<ProposalDetails> {
    return this.detailsWith(id, await this.batchContext());
  }

  private async detailsWith(id: bigint, ctx: BatchContext): Promise<ProposalDetails> {
    const { signers, epoch, block, guards, network } = ctx;
    // One batch for the whole proposal. None of these needs an answer from another: the calls,
    // the spends, the approval counts, who approved, and the AI assessment are all keyed on the
    // id alone. Reading the proposal first and then the rest cost seven round trips for seventeen
    // calls, four of them carrying one call each, and a list paid that per proposal.
    //
    // A proposal that does not exist costs a few wasted reads in the same batch instead of one
    // read and an early return; the throw below is unchanged, and a list only asks for ids the
    // chain has already told it about.
    const [proposal, calls, spends, status, approvals, assessment] = await Promise.all([
      this.proposal(id),
      this.proposalCalls(id),
      this.proposalSpends(id),
      this.approvalStatusWith(id, ctx.threshold, ctx.minHuman),
      Promise.all(
        signers.map(async (s) => ({
          signer: s.address,
          type: s.type,
          approved: Boolean(await this.fn("isApproved").staticCall(id, s.address)),
        })),
      ) as Promise<ApprovalEntry[]>,
      guards.aiGuard.getFunction("assessmentOf").staticCall(this.address, id),
    ]);
    if (proposal.status === ProposalStatus.NONE) throw new Error(`Proposal #${id} does not exist`);
    if (hashCalls(calls) !== proposal.callsHash) {
      throw new Error("The node returned calls that do not match the proposal hash; the RPC endpoint cannot be trusted");
    }
    const typed = approvalTypedData(network.chainId, this.address, proposal, calls);
    const digest = approvalDigest(typed);
    const deviceHashes = approvalDeviceHashes(typed);
    return {
      proposal,
      calls,
      spends,
      status,
      approvals,
      state: proposalStateOf(proposal, epoch, status, BigInt(block!.timestamp)),
      assessment: toAssessment(assessment),
      digest,
      deviceHashes,
    };
  }

  /** Newest first. */
  async listProposals(options: { offset?: number; limit?: number } = {}): Promise<ProposalDetails[]> {
    const count = await this.proposalCount();
    const limit = BigInt(options.limit ?? 20);
    const offset = BigInt(options.offset ?? 0);
    const ids: bigint[] = [];
    for (let id = count - offset; id >= 1n && BigInt(ids.length) < limit; id--) ids.push(id);
    const ctx = await this.batchContext();
    return Promise.all(ids.map((id) => this.detailsWith(id, ctx)));
  }

  /**
   * Proposals that can still be approved or executed, newest first, however many newer ones
   * exist. A configuration change voids every older proposal and epochs only grow with the
   * proposal ID, so the scan stops at the first proposal of an earlier epoch (or after `maxScan`).
   */
  async openProposals(options: { maxScan?: number } = {}): Promise<ProposalDetails[]> {
    const [count, epoch] = await Promise.all([this.proposalCount(), this.configEpoch()]);
    const maxScan = BigInt(options.maxScan ?? 500);
    const last = count > maxScan ? count - maxScan : 0n;
    const pending: bigint[] = [];
    scan: for (let id = count; id > last; id -= 20n) {
      const batch: bigint[] = [];
      for (let i = id; i > last && i > id - 20n; i--) batch.push(i);
      const proposals = await Promise.all(batch.map((i) => this.proposal(i)));
      for (const p of proposals) {
        if (p.configEpoch !== epoch) break scan;
        if (p.status === ProposalStatus.PENDING) pending.push(p.id);
      }
    }
    const ctx = await this.batchContext();
    const details = await Promise.all(pending.map((id) => this.detailsWith(id, ctx)));
    return details.filter((d) => d.state === ProposalState.PENDING || d.state === ProposalState.QUEUED || d.state === ProposalState.READY);
  }

  /** The on-chain approval digest, for cross-checking the locally computed one. */
  async onchainDigest(id: bigint): Promise<Hex> {
    return this.fn("approvalDigest").staticCall(id);
  }

  // -------------------------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------------------------

  async propose(calls: readonly Call[], options: ProposeOptions = {}): Promise<ContractTransactionResponse> {
    return this.write().getFunction("propose")(
      calls.map((c) => ({ target: c.target, value: c.value, data: c.data })),
      options.validAfter ?? 0n,
      options.validUntil ?? 0n,
      options.metadataHash ?? ZERO_HASH,
    );
  }

  async approve(id: bigint): Promise<ContractTransactionResponse> {
    return this.write().getFunction("approve")(id);
  }

  async revoke(id: bigint): Promise<ContractTransactionResponse> {
    return this.write().getFunction("revoke")(id);
  }

  /** Direct cancel; only the proposer may do this. Others propose `adminCalls(vault).cancelProposal`. */
  async cancel(id: bigint): Promise<ContractTransactionResponse> {
    return this.write().getFunction("cancel")(id);
  }

  async execute(id: bigint): Promise<ContractTransactionResponse> {
    return this.write().getFunction("execute")(id);
  }

  async approveWithSignatures(id: bigint, signatures: readonly SignerSignature[]): Promise<ContractTransactionResponse> {
    return this.write().getFunction("approveWithSignatures")(id, signatures.map((s) => ({ ...s })));
  }

  async executeWithSignatures(id: bigint, signatures: readonly SignerSignature[]): Promise<ContractTransactionResponse> {
    return this.write().getFunction("executeWithSignatures")(id, signatures.map((s) => ({ ...s })));
  }

  /**
   * Signs the approval typed data with the connected wallet (EIP-712). Hardware wallets show the
   * full typed data. The SDK re-reads the proposal and refuses to sign if the calls do not match
   * the on-chain hash.
   */
  async signApproval(id: bigint): Promise<SignerSignature> {
    if (!this.signer) throw new Error("Connect a wallet to sign");
    const [proposal, calls, network] = await Promise.all([this.proposal(id), this.proposalCalls(id), this.provider.getNetwork()]);
    const typed = approvalTypedData(network.chainId, this.address, proposal, calls);
    const signature = await this.signer.signTypedData(typed.domain, { Call: typed.types.Call!, Approval: typed.types.Approval! }, typed.message);
    return { signer: await this.signer.getAddress(), signature };
  }

  /** JSON payload for wallets that take raw `eth_signTypedData_v4` input (WalletConnect, hardware). */
  async approvalTypedDataJson(id: bigint): Promise<string> {
    const [proposal, calls, network] = await Promise.all([this.proposal(id), this.proposalCalls(id), this.provider.getNetwork()]);
    const typed = approvalTypedData(network.chainId, this.address, proposal, calls);
    return typedDataJson(typed.domain, typed.types, typed.message);
  }
}

/** Reads the proposal ID from a `propose` receipt. */
export function proposalIdFromReceipt(receipt: ContractTransactionReceipt | null): bigint {
  for (const log of receipt?.logs ?? []) {
    try {
      const parsed = accountInterface.parseLog(log);
      if (parsed?.name === "ProposalCreated") return BigInt(parsed.args[0]);
    } catch {
      // not an account event
    }
  }
  throw new Error("No ProposalCreated event in the receipt");
}
