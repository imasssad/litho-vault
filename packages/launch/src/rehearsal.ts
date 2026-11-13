import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BaseWallet,
  Contract,
  ContractFactory,
  Wallet,
  formatEther,
  getAddress,
  id as keccakId,
  type ContractTransactionResponse,
  type JsonRpcProvider,
  type TransactionResponse,
} from "ethers";
import {
  LithoVault,
  LithoVaultAccountAbi,
  NATIVE_ASSET,
  ProposalState,
  RecoveryGuardAbi,
  RecoveryGuardClient,
  Registry,
  SignerType,
  UNKNOWN_CALL_WARNING,
  VaultFactory,
  addSignature,
  adminCalls,
  callBuilders,
  decodeError,
  emptyBundle,
  proposalIdFromReceipt,
  reviewDraft,
  reviewFields,
  reviewProposal,
  revertDataOf,
  verifyBundle,
  type Call,
} from "@litho-vault/sdk";
import { CONTRACTS_DIR, loadArtifact } from "./artifacts";
import { deploySystem, writeRecord, type DeploymentRecord } from "./deploy";
import { MAINNET_CHAIN_ID, type NetworkTarget } from "./network";
import { formatChecks, verifyDeployment } from "./verify";

export type StepStatus = "pending" | "pass" | "fail" | "waiting" | "manual";

export interface StepRecord {
  n: number;
  title: string;
  status: StepStatus;
  startedAt?: string;
  finishedAt?: string;
  txs: { label: string; hash: string; gasUsed: string }[];
  notes: string[];
  /** Results of completed sub-stages, so a resumed run does not repeat them. */
  data: Record<string, string>;
}

export interface RehearsalState {
  schema: 1;
  network: string;
  chainId: number;
  startedAt: string;
  vault?: string;
  steps: Record<number, StepRecord>;
}

export interface RehearsalActors {
  /** Deploys, funds the vault and tops up gas; also relays off-chain signatures. */
  deployer: BaseWallet;
  /** The three vault signers (A, B, C) of the 2-of-3 vault. */
  signers: [BaseWallet, BaseWallet, BaseWallet];
  /** Replaces signer C in step 11 (D). */
  newSigner: BaseWallet;
  /** The two recovery guardians. */
  guardians: [BaseWallet, BaseWallet];
}

export interface RehearsalOptions {
  target: NetworkTarget;
  provider: JsonRpcProvider;
  actors: RehearsalActors;
  /** Deployment record file; reused when it exists, otherwise step 1 deploys and writes it. */
  recordFile: string;
  stateFile: string;
  reportFile: string;
  /** LITHO sent to the vault in step 4. */
  fundWei: bigint;
  /** LITHO moved per transfer. */
  amountWei: bigint;
  /** Minimum gas balance kept on every actor that sends transactions. */
  gasFloorWei: bigint;
  /** Default delay used in step 13 on live networks (local chains use 1 hour and advance time). */
  timelockSeconds: number;
  /** Waits longer than this end the run with status "waiting"; rerun later to resume. */
  maxInlineWaitSeconds: number;
  recipient?: string;
  /** An existing LEP100 token the deployer holds; required on mainnet. */
  token?: string;
  tokenAmount: bigint;
  /** Results of the manual platform checks in step 16 (platform → "pass" | "fail" | note). */
  platformResults?: Record<string, string>;
  log?: (message: string) => void;
}

export const STEPS = [
  "Deploy factory",
  "Verify factory",
  "Create test 2-of-3 vault",
  "Fund with minimal LITHO",
  "Propose transfer",
  "Approve with independent signers",
  "Revoke and re-approve",
  "Execute",
  "Test batch",
  "Test LEP100 token",
  "Replace signer",
  "Change threshold",
  "Test timelock",
  "Test recovery",
  "Test policy restrictions",
  "Test Thanos across all supported platforms",
] as const;

export const PLATFORMS = ["web", "extension", "windows", "macos", "ios", "android"] as const;

export const PLATFORM_CHECKLIST = [
  "Connect a wallet (injected, WalletConnect or the Thanos extension) and confirm the chain is shown correctly",
  "Import the rehearsal vault by address; signers, threshold, policies and recovery match the report",
  "Open a proposal: all 14 review fields are shown, including the unknown-call warning for raw calls",
  "Approve on-chain, and sign an off-chain approval and share it as a link",
  "Execute a ready proposal and see it in history",
  "Reject a wrong-chain wallet and a spoofed wallet announcement",
];

/** Thrown when a step must wait longer than allowed; the run can be resumed after `until`. */
export class PendingWait extends Error {
  constructor(readonly until: bigint, reason: string) {
    super(`${reason}; resume after ${new Date(Number(until) * 1000).toISOString()}`);
  }
}

class StepFailure extends Error {}

const ACCOUNT_ABI = LithoVaultAccountAbi as unknown as string;

export interface RehearsalReport {
  state: RehearsalState;
  complete: boolean;
  resumeAfter?: string;
  failed: number[];
}

export async function runRehearsal(opts: RehearsalOptions): Promise<RehearsalReport> {
  const { target, provider, actors } = opts;
  const log = opts.log ?? (() => {});
  const mainnet = target.chainId === MAINNET_CHAIN_ID;
  const [A, B, C] = actors.signers;
  const D = actors.newSigner;
  const [G1, G2] = actors.guardians;
  const recipient = getAddress(opts.recipient ?? Wallet.createRandom().address);
  const registry = new Registry(provider);

  const state: RehearsalState = existsSync(opts.stateFile)
    ? (JSON.parse(await readFile(opts.stateFile, "utf8")) as RehearsalState)
    : { schema: 1, network: target.label, chainId: target.chainId, startedAt: new Date().toISOString(), steps: {} };
  if (state.chainId !== target.chainId) throw new Error(`State file ${opts.stateFile} belongs to chain ${state.chainId}`);
  if (state.vault && (await provider.getCode(state.vault)) === "0x") {
    throw new Error(`State file ${opts.stateFile} refers to vault ${state.vault}, which has no code on this chain (was the chain reset?)`);
  }
  STEPS.forEach((title, i) => {
    state.steps[i + 1] ??= { n: i + 1, title, status: "pending", txs: [], notes: [], data: {} };
  });
  const save = async () => {
    await mkdir(path.dirname(opts.stateFile), { recursive: true });
    await writeFile(opts.stateFile, `${JSON.stringify(state, null, 2)}\n`);
    await mkdir(path.dirname(opts.reportFile), { recursive: true });
    await writeFile(opts.reportFile, renderReport(state, target, recipient));
  };

  // ------------------------------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------------------------------
  const readRecord = async () => JSON.parse(await readFile(opts.recordFile, "utf8")) as DeploymentRecord;
  let s: StepRecord = state.steps[1]!;
  const note = (text: string) => {
    s.notes.push(text);
    log(`  ${text}`);
  };
  const ensure = (ok: boolean, what: string) => {
    if (!ok) throw new StepFailure(what);
    note(`✔ ${what}`);
  };
  const once = async (key: string, fn: () => Promise<string>): Promise<string> => {
    if (s.data[key] !== undefined) return s.data[key]!;
    const value = await fn();
    s.data[key] = value;
    await save();
    return value;
  };
  const send = async (label: string, pending: Promise<ContractTransactionResponse | TransactionResponse>) => {
    const tx = await pending;
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new StepFailure(`${label}: transaction ${tx.hash} failed`);
    s.txs.push({ label, hash: receipt.hash, gasUsed: receipt.gasUsed.toString() });
    log(`  tx ${label}: ${receipt.hash}`);
    return receipt;
  };
  const now = async () => BigInt((await provider.getBlock("latest"))!.timestamp);
  const waitUntil = async (ts: bigint, reason: string) => {
    const current = await now();
    if (current >= ts) return;
    const delta = ts - current;
    if (target.local) {
      await provider.send("evm_increaseTime", [Number(delta) + 1]);
      await provider.send("evm_mine", []);
      note(`advanced local time by ${delta}s (${reason})`);
      return;
    }
    if (delta > BigInt(opts.maxInlineWaitSeconds)) throw new PendingWait(ts, reason);
    log(`  waiting ${delta}s: ${reason}`);
    while ((await now()) < ts) await new Promise((r) => setTimeout(r, 5_000));
  };
  // A deadline check is only meaningful against the block it was decided on. On a live chain the
  // next block can arrive between reading the timestamp and the call landing, so a call sent
  // "before the deadline" can execute after it and succeed. Returns the block to pin the call to,
  // or undefined if the deadline has already passed.
  const blockBefore = async (ts: bigint) => {
    const b = (await provider.getBlock("latest"))!;
    return BigInt(b.timestamp) < ts ? b.number : undefined;
  };
  const expectRevert = async (what: string, fn: () => Promise<unknown>, names: string[]) => {
    try {
      await fn();
    } catch (error) {
      const decoded = decodeError(revertDataOf(error));
      if (decoded && names.includes(decoded.name)) {
        note(`✔ ${what}: rejected with ${decoded.name}`);
        return;
      }
      throw new StepFailure(`${what}: expected ${names.join(" or ")}, got ${decoded?.name ?? (error as Error).message}`);
    }
    throw new StepFailure(`${what}: expected a revert, but the call succeeded`);
  };

  let vault: LithoVault | undefined = state.vault ? new LithoVault(state.vault, { provider }) : undefined;
  const v = () => {
    if (!vault) throw new StepFailure("No vault yet (step 3 has not run)");
    return vault;
  };
  const raw = (signer: BaseWallet) => new Contract(v().address, ACCOUNT_ABI, signer);
  const propose = async (key: string, proposer: BaseWallet, calls: Call[]) =>
    BigInt(await once(key, async () => String(proposalIdFromReceipt((await send(`${key}: propose`, v().withSigner(proposer).propose(calls))) as never))));
  const approve = async (key: string, signer: BaseWallet, pid: bigint) => {
    await once(key, async () => (await send(`${key}: approve`, v().withSigner(signer).approve(pid))).hash);
  };
  const execute = async (key: string, executor: BaseWallet, pid: bigint) => {
    await once(key, async () => {
      const details = await v().proposalDetails(pid);
      await waitUntil(details.proposal.executableAt, `timelock of proposal #${pid}`);
      const receipt = await send(`${key}: execute`, v().withSigner(executor).execute(pid));
      const state = (await v().proposalDetails(pid)).state;
      if (state !== ProposalState.EXECUTED) throw new StepFailure(`proposal #${pid} is not executed`);
      return receipt.hash;
    });
  };
  const nativeBalance = (a: string) => provider.getBalance(a);

  // Gas top-ups: every actor that sends transactions keeps a small balance.
  const topUp = async () => {
    for (const w of [A, B, C, D, G1, G2]) {
      const balance = await provider.getBalance(w.address);
      if (balance < opts.gasFloorWei / 2n) {
        const receipt = await (await actors.deployer.sendTransaction({ to: w.address, value: opts.gasFloorWei - balance })).wait();
        log(`  topped up ${w.address} with ${formatEther(opts.gasFloorWei - balance)} LITHO (${receipt!.hash})`);
      }
    }
  };

  // ------------------------------------------------------------------------------------------
  // Steps
  // ------------------------------------------------------------------------------------------
  const steps: Record<number, () => Promise<void>> = {
    1: async () => {
      let record: DeploymentRecord;
      if (existsSync(opts.recordFile)) {
        record = await readRecord();
        note(`reusing the deployment in ${path.relative(process.cwd(), opts.recordFile)}`);
      } else if (!target.local) {
        // Outside a local chain the system is deployed only by `npm run deploy` (with its checks
        // and, on mainnet, the key ceremony); the rehearsal must never deploy a second system.
        throw new Error(
          `no deployment record at ${path.relative(process.cwd(), opts.recordFile)}: deploy with \`npm run deploy -w @litho-vault/launch\` first, or restore the committed record`,
        );
      } else {
        record = await deploySystem(target, provider, actors.deployer, log);
        for (const c of Object.values(record.contracts)) s.txs.push({ label: `deploy ${c.name}`, hash: c.tx, gasUsed: "" });
        await writeRecord(target, record, opts.recordFile);
      }
      ensure(record.chainId === target.chainId, `deployment record is for chain ${target.chainId}`);
      s.data.factory = record.contracts.factory.address;
      note(`factory ${record.contracts.factory.address}`);
    },

    2: async () => {
      const record = await readRecord();
      const checks = await verifyDeployment(provider, record);
      for (const line of formatChecks(checks).split("\n")) note(line);
      ensure(checks.every((c) => c.ok), `all ${checks.length} deployment checks pass`);
    },

    3: async () => {
      await topUp();
      const record = await readRecord();
      const factory = new VaultFactory(record.contracts.factory.address, provider, A);
      const config = {
        signers: [
          { address: A.address, type: SignerType.KEY },
          { address: B.address, type: SignerType.KEY },
          { address: C.address, type: SignerType.KEY },
          { address: G1.address, type: SignerType.RECOVERY },
          { address: G2.address, type: SignerType.RECOVERY },
        ],
        threshold: 2,
        minHumanApprovals: 2,
        salt: await once("salt", async () => keccakId(`litho-vault-rehearsal:${target.label}:${Date.now()}`)),
      };
      const predicted = await factory.predictAddress(A.address, config);
      const address = await once("vault", async () => VaultFactory.createdFromReceipt((await send("create vault", factory.create(config))) as never).account);
      vault = new LithoVault(address, { provider });
      state.vault = address;
      ensure(getAddress(address) === getAddress(predicted), `vault deployed at its predicted address ${address}`);
      ensure(await factory.isAccount(address), "factory recognises the vault");
      const snap = await vault.snapshot();
      ensure(snap.threshold === 2n && snap.counts.humans === 3n && snap.counts.guardians === 2n, "2-of-3 with two recovery guardians");
      ensure(snap.standard === "LEP100-15", "vault reports LEP100-15");
    },

    4: async () => {
      await topUp();
      const before = await nativeBalance(v().address);
      if (before < opts.fundWei) await once("fund", async () => (await send("fund vault", actors.deployer.sendTransaction({ to: v().address, value: opts.fundWei - before }))).hash);
      ensure((await nativeBalance(v().address)) >= opts.fundWei, `vault holds at least ${formatEther(opts.fundWei)} LITHO`);
    },

    5: async () => {
      const calls = [callBuilders.native(recipient, opts.amountWei)];
      const review = await reviewDraft(v(), calls, { registry, from: A.address });
      ensure(review.simulation.status === "success", "simulation of the transfer succeeds before proposing");
      const pid = await propose("transfer", A, calls);
      s.data.proposalId = String(pid);
      const details = await v().proposalDetails(pid);
      ensure(details.status.humanApprovals === 1n, `proposal #${pid} created with the proposer's approval`);
    },

    6: async () => {
      const pid = BigInt(state.steps[5]!.data.proposalId!);
      await approve("B", B, pid);
      // C signs off-chain (EIP-712); the deployer, who is not a signer, relays the signature.
      await once("C-signature", async () => {
        const details = await v().proposalDetails(pid);
        const signature = await v().withSigner(C).signApproval(pid);
        const identity = { chainId: BigInt(target.chainId), vault: v().address, proposalId: pid, configEpoch: details.proposal.configEpoch, digest: details.digest };
        const bundle = addSignature(emptyBundle(identity), signature);
        const signers = new Set((await v().signers()).map((x) => x.address.toLowerCase()));
        const check = await verifyBundle(provider, bundle, identity, (a) => signers.has(a.toLowerCase()));
        if (check.valid.length !== 1) throw new StepFailure(`C's signature did not verify: ${JSON.stringify(check.invalid)}`);
        return (await send("relay C's signature", v().withSigner(actors.deployer).approveWithSignatures(pid, check.valid))).hash;
      });
      const status = (await v().proposalDetails(pid)).status;
      ensure(status.humanApprovals === 3n && status.thresholdMet, "3 approvals recorded: A (proposer), B (on-chain), C (EIP-712 signature relayed by a non-signer)");
    },

    7: async () => {
      const pid = BigInt(state.steps[5]!.data.proposalId!);
      await once("revoke", async () => (await send("B revokes", v().withSigner(B).revoke(pid))).hash);
      const afterRevoke = (await v().proposalDetails(pid)).status.humanApprovals;
      ensure(afterRevoke === 2n || s.data.reapprove !== undefined, "B's revocation removed one approval");
      await approve("reapprove", B, pid);
      ensure((await v().proposalDetails(pid)).status.humanApprovals === 3n, "B re-approved");
    },

    8: async () => {
      const pid = BigInt(state.steps[5]!.data.proposalId!);
      const vaultBefore = BigInt(await once("vaultBefore", async () => String(await nativeBalance(v().address))));
      await execute("execute", C, pid);
      ensure(vaultBefore - (await nativeBalance(v().address)) === opts.amountWei, `vault paid exactly ${formatEther(opts.amountWei)} LITHO`);
      if (opts.recipient === undefined) ensure((await nativeBalance(recipient)) >= opts.amountWei, "recipient received the transfer");
      await expectRevert("executing twice", () => raw(C).getFunction("execute").staticCall(pid), ["NotPending", "ProposalNotOpen"]);
    },

    9: async () => {
      const second = getAddress(D.address);
      const calls = [callBuilders.native(recipient, opts.amountWei / 2n), callBuilders.native(second, opts.amountWei / 2n)];
      const vaultBefore = BigInt(await once("vaultBefore", async () => String(await nativeBalance(v().address))));
      const pid = await propose("batch", A, calls);
      await approve("B", B, pid);
      await execute("execute", A, pid);
      ensure(vaultBefore - (await nativeBalance(v().address)) === (opts.amountWei / 2n) * 2n, "both calls of the batch executed atomically");
      ensure((await v().proposalCalls(pid)).length === 2, "proposal stored 2 calls");
    },

    10: async () => {
      const tokenAddress = await once("token", async () => {
        if (opts.token) {
          const token = new Contract(opts.token, ["function transfer(address,uint256) returns (bool)"], actors.deployer);
          await send("deposit LEP100 into the vault", token.getFunction("transfer")(v().address, opts.tokenAmount));
          return getAddress(opts.token);
        }
        if (mainnet) throw new StepFailure("Set LEP100_TOKEN to a token the deployer holds for the mainnet rehearsal");
        const art = loadArtifact("contracts/test/Mocks.sol", "MockToken");
        const token = await new ContractFactory(art.abi as never, art.bytecode, actors.deployer).deploy();
        await send("deploy test LEP100 token", Promise.resolve(token.deploymentTransaction()!));
        const address = await token.getAddress();
        await send("mint LEP100 to the vault", (token as Contract).getFunction("mint")(v().address, opts.tokenAmount));
        return address;
      });
      const info = await registry.tokenInfo(tokenAddress);
      ensure(info?.kind === "erc20", `${info?.symbol ?? tokenAddress} is detected as an LEP100 (ERC-20) token`);
      const token = new Contract(tokenAddress, ["function balanceOf(address) view returns (uint256)"], provider);
      const amount = opts.tokenAmount / 2n;
      const before = BigInt(await once("balance", async () => String(await token.getFunction("balanceOf")(v().address))));
      const calls = [callBuilders.tokenTransfer(tokenAddress, recipient, amount)];
      const review = await reviewDraft(v(), calls, { registry, from: A.address });
      ensure(review.simulation.result?.balanceChanges.some((b) => b.asset.toLowerCase() === tokenAddress.toLowerCase()) ?? false, "the review shows the token balance change");
      const pid = await propose("transfer", A, calls);
      await approve("B", B, pid);
      await execute("execute", B, pid);
      ensure(before - (await token.getFunction("balanceOf")(v().address)) === amount, `vault sent ${amount} base units of the token`);
    },

    11: async () => {
      const epochBefore = BigInt(await once("epoch", async () => String(await v().configEpoch())));
      const pid = await propose("replace", A, [adminCalls(v().address).replaceSigner(C.address, D.address)]);
      await approve("B", B, pid);
      await execute("execute", A, pid);
      const signers = (await v().signers()).map((x) => x.address);
      ensure(signers.includes(getAddress(D.address)) && !signers.includes(getAddress(C.address)), "C was replaced by D");
      ensure((await v().configEpoch()) > epochBefore, "configuration epoch advanced (older proposals are now stale)");
      await expectRevert("the removed signer approving", () => raw(C).getFunction("propose").staticCall([callBuilders.native(recipient, 1n)], 0, 0, keccakId("")), ["NotAuthorized"]);
    },

    12: async () => {
      const up = await propose("raise", A, [adminCalls(v().address).changeThreshold(3)]);
      await approve("raise-B", B, up);
      await execute("raise-execute", A, up);
      ensure((await v().snapshot()).threshold === 3n, "threshold raised to 3");
      const down = await propose("lower", A, [adminCalls(v().address).changeThreshold(2)]);
      await approve("lower-B", B, down);
      await waitUntil((await v().proposalDetails(down)).proposal.executableAt, "timelock");
      if (!s.data["lower-D"]) {
        await expectRevert("executing with 2 of 3 approvals", () => raw(A).getFunction("execute").staticCall(down), ["NotReady"]);
      }
      await once("lower-D", async () => {
        const signature = await v().withSigner(D).signApproval(down);
        return (await send("relay D's signature", v().withSigner(actors.deployer).approveWithSignatures(down, [signature]))).hash;
      });
      await execute("lower-execute", A, down);
      ensure((await v().snapshot()).threshold === 2n, "threshold back to 2 with 3 approvals");
    },

    13: async () => {
      const delay = target.local ? 3_600 : opts.timelockSeconds;
      const set = await propose("set", A, [adminCalls(v().address).setDefaultDelay(delay)]);
      await approve("set-B", B, set);
      await execute("set-execute", A, set);
      ensure((await v().snapshot()).defaultDelay === BigInt(delay), `default delay is ${delay}s`);
      const pid = await propose("transfer", A, [callBuilders.native(recipient, opts.amountWei / 10n)]);
      await approve("transfer-B", B, pid);
      const details = await v().proposalDetails(pid);
      ensure(details.proposal.executableAt >= details.proposal.createdAt + BigInt(delay), "proposal is queued behind the timelock");
      if (!s.data["transfer-execute"]) {
        const pending = await blockBefore(details.proposal.executableAt);
        if (pending !== undefined) {
          await expectRevert("executing before the timelock ends", () => raw(A).getFunction("execute").staticCall(pid, { blockTag: pending }), ["TimelockActive", "NotReady"]);
        }
      }
      await execute("transfer-execute", A, pid);
      note("✔ executed after the timelock");
      const reset = await propose("reset", A, [adminCalls(v().address).setDefaultDelay(0)]);
      await approve("reset-B", B, reset);
      await execute("reset-execute", A, reset);
      ensure((await v().snapshot()).defaultDelay === 0n, "default delay removed again (the removal itself waited for the timelock)");
    },

    14: async () => {
      const record = await readRecord();
      const guard = new RecoveryGuardClient(record.contracts.recoveryGuard.address, provider);
      const cfg = { enabled: true, threshold: 2, delay: 86_400n, window: 86_400n };
      const setup = await propose("configure", A, [adminCalls(v().address).configureRecovery(cfg)]);
      await approve("configure-B", B, setup);
      await execute("configure-execute", A, setup);
      ensure((await guard.config(v().address)).enabled, "recovery enabled: 2 of 2 guardians, 1 day delay");
      // B's key is "lost": the guardians replace B with a fresh address.
      const replacement = await once("replacement", async () => Wallet.createRandom().address);
      const requestId = BigInt(
        await once("request", async () => String(RecoveryGuardClient.requestIdFromLogs((await send("G1 proposes recovery", guard.withSigner(G1).propose(v().address, B.address, replacement))).logs))),
      );
      await once("approve-G2", async () => (await send("G2 approves recovery", guard.withSigner(G2).approve(v().address, requestId))).hash);
      const request = await guard.request(v().address, requestId);
      const pendingRecovery = s.data.execute ? undefined : await blockBefore(request.executeAfter);
      if (pendingRecovery !== undefined) {
        const guardContract = new Contract(record.contracts.recoveryGuard.address, RecoveryGuardAbi as unknown as string, G1);
        await expectRevert("executing recovery before the delay", () => guardContract.getFunction("executeRecovery").staticCall(v().address, requestId, { blockTag: pendingRecovery }), ["RecoveryNotReady"]);
      }
      await waitUntil(request.executeAfter, "recovery delay (1 day)");
      await once("execute", async () => (await send("execute recovery", guard.withSigner(G1).execute(v().address, requestId))).hash);
      const signers = (await v().signers()).map((x) => x.address);
      ensure(signers.includes(getAddress(replacement)) && !signers.includes(getAddress(B.address)), "B was replaced by the guardians' new signer");
    },

    15: async () => {
      // Signers are now A and D (threshold 2).
      const policy = adminCalls(v().address);
      const setup = await propose("setup", A, [
        policy.setAssetLimit(NATIVE_ASSET, opts.amountWei, opts.amountWei * 3n),
        policy.setTargetAllowlistEnabled(true),
        policy.setTargetAllowed(recipient, true),
      ]);
      await approve("setup-D", D, setup);
      await execute("setup-execute", A, setup);
      const snap = await v().snapshot();
      ensure(snap.targetAllowlistEnabled && snap.nativeLimit.maxPerTx === opts.amountWei, "per-transaction limit and allow list active");
      const proposeStatic = (calls: Call[]) => raw(A).getFunction("propose").staticCall(calls.map((c) => ({ ...c })), 0, 0, keccakId(""));
      await expectRevert("a transfer above the per-transaction limit", () => proposeStatic([callBuilders.native(recipient, opts.amountWei + 1n)]), ["TxLimitExceeded"]);
      await expectRevert("a call to a target outside the allow list", () => proposeStatic([callBuilders.native(Wallet.createRandom().address, 1n)]), ["TargetNotAllowed"]);
      const draft = await reviewDraft(v(), [callBuilders.native(Wallet.createRandom().address, 1n)], { registry, from: A.address });
      ensure(draft.warnings.length > 0, "the review screen warns about the policy violation before proposing");
      const ok = await propose("allowed", A, [callBuilders.native(recipient, opts.amountWei / 10n)]);
      await approve("allowed-D", D, ok);
      await execute("allowed-execute", D, ok);
      note("✔ a transfer within the policy executed");
    },

    16: async () => {
      // Automated part: the review the apps render, built by the same SDK code, on this chain.
      const pid = BigInt(state.steps[5]!.data.proposalId!);
      const { review } = await reviewProposal(v(), pid, { registry, from: A.address });
      const fields = reviewFields(review);
      ensure(fields.length === 14, `the review of proposal #${pid} has all 14 fields`);
      const record = await readRecord();
      const unknown = await reviewDraft(v(), [callBuilders.raw(record.contracts.factory.address, "0xdeadbeef")], { registry, from: A.address });
      ensure(unknown.warnings[0]?.message === UNKNOWN_CALL_WARNING, "a call to an unknown contract function shows the unknown-call warning first");
      // Manual part: each platform build is checked by a person against this vault.
      const results = opts.platformResults ?? {};
      for (const p of PLATFORMS) note(`${p}: ${results[p] ?? "not yet checked"}`);
      const failed = PLATFORMS.filter((p) => results[p] && results[p] !== "pass");
      if (failed.length) throw new StepFailure(`platform checks failed: ${failed.join(", ")}`);
      if (PLATFORMS.some((p) => results[p] !== "pass")) {
        s.status = "manual";
        return;
      }
      note("✔ all six platforms checked");
    },
  };

  const failed: number[] = [];
  let resumeAfter: string | undefined;
  for (let n = 1; n <= STEPS.length; n++) {
    s = state.steps[n]!;
    if (s.status === "pass") continue;
    if (failed.length) break;
    log(`Step ${n}: ${s.title}`);
    s.startedAt ??= new Date().toISOString();
    s.status = "pending";
    s.notes = s.notes.filter((x) => !x.startsWith("✔") && !x.startsWith("PASS") && !x.startsWith("FAIL"));
    try {
      await steps[n]!();
      if (s.status === "pending") s.status = "pass";
      s.finishedAt = new Date().toISOString();
    } catch (error) {
      if (error instanceof PendingWait) {
        s.status = "waiting";
        s.notes.push(error.message);
        resumeAfter = new Date(Number(error.until) * 1000).toISOString();
        log(`  ${error.message}`);
        await save();
        break;
      }
      s.status = "fail";
      s.notes.push(`✘ ${(error as Error).message}`);
      log(`  FAILED: ${(error as Error).message}`);
      failed.push(n);
    }
    await save();
  }
  await save();
  const complete = Object.values(state.steps).every((x) => x.status === "pass");
  return { state, complete, resumeAfter, failed };
}

export function renderReport(state: RehearsalState, target: NetworkTarget, recipient: string): string {
  const link = (kind: "tx" | "address", value: string) => (target.explorerUrl ? `[${value.slice(0, 12)}…](${target.explorerUrl.replace(/\/$/, "")}/${kind}/${value})` : `\`${value}\``);
  const icon: Record<StepStatus, string> = { pass: "✅", fail: "❌", waiting: "⏳", manual: "📝", pending: "⬜" };
  const lines = [
    `# Launch rehearsal — ${state.network} (chain ${state.chainId})`,
    "",
    `Started ${state.startedAt}. Generated by \`npm run rehearse -w @litho-vault/launch\` (Tasklist §13).`,
    "",
    state.vault ? `Rehearsal vault: ${link("address", state.vault)}` : "No vault created yet.",
    `Transfer recipient: \`${recipient}\``,
    "",
    "| # | Step | Result | Transactions |",
    "|---|---|---|---|",
  ];
  for (const s of Object.values(state.steps)) lines.push(`| ${s.n} | ${s.title} | ${icon[s.status]} ${s.status} | ${s.txs.length} |`);
  lines.push("");
  for (const s of Object.values(state.steps)) {
    lines.push(`## ${s.n}. ${s.title} — ${s.status}`, "");
    for (const n of s.notes) lines.push(`- ${n}`);
    if (s.txs.length) {
      lines.push("", "| Transaction | Hash | Gas used |", "|---|---|---|");
      for (const t of s.txs) lines.push(`| ${t.label} | ${link("tx", t.hash)} | ${t.gasUsed} |`);
    }
    if (s.n === 16) {
      lines.push("", "Manual checklist for each platform (web, extension, Windows, macOS, iOS, Android):", "");
      for (const item of PLATFORM_CHECKLIST) lines.push(`- [ ] ${item}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

export { CONTRACTS_DIR };
