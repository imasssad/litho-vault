import type { Interface } from "ethers";
import { isSelfCall } from "./calls";
import { ProposalState, SignerType, isHumanSigner } from "./constants";
import { estimateProposalFees, estimateProposeFee } from "./fees";
import { checkPendingUpgrades } from "./migrate";
import type { TargetStatus } from "./policy";
import type { Registry } from "./registry";
import { buildReview, type TransactionReview } from "./review";
import { simulateCalls, simulateExecution, type SimulationResult } from "./simulate";
import type { Address, Call, ProposalDetails, VaultSnapshot } from "./types";
import type { LithoVault } from "./vault";

export interface InspectOptions {
  registry: Registry;
  /** The connected signer's address (for fee estimates and execution simulation). */
  from?: Address;
  userAbis?: Map<string, Interface>;
  snapshot?: VaultSnapshot;
}

async function targetStatuses(vault: LithoVault, calls: readonly Call[]): Promise<Map<string, TargetStatus>> {
  const map = new Map<string, TargetStatus>();
  const targets = [...new Set(calls.filter((c) => !isSelfCall(vault.address, c)).map((c) => c.target.toLowerCase()))];
  await Promise.all(
    targets.map(async (t) => {
      const [allowed, denied] = await Promise.all([vault.targetAllowed(t), vault.targetDenied(t)]);
      map.set(t, { allowed, denied });
    }),
  );
  return map;
}

/**
 * Whether `execute` accepts `address` as the caller: human signers, and agents that are active
 * and allowed to execute (anyone else is refused, which would read as a failed simulation).
 */
function mayExecute(snapshot: VaultSnapshot, address: Address): boolean {
  const signer = snapshot.signers.find((s) => s.address.toLowerCase() === address.toLowerCase());
  if (!signer) return false;
  if (isHumanSigner(signer.type)) return true;
  const p = snapshot.agents.find((a) => a.address.toLowerCase() === address.toLowerCase())?.permission;
  const now = snapshot.blockTimestamp;
  return signer.type === SignerType.AGENT && !!p && p.enabled && p.canExecute && now >= p.validAfter && (p.validUntil === 0n || now <= p.validUntil);
}

async function tokensToMeasure(snapshot: VaultSnapshot, calls: readonly Call[], registry: Registry): Promise<Address[]> {
  const tokens = new Set(snapshot.limitedAssets.map((a) => a.asset));
  for (const c of calls) {
    if (isSelfCall(snapshot.address, c) || c.data === "0x") continue;
    const info = await registry.tokenInfo(c.target).catch(() => null);
    if (info?.kind === "erc20") tokens.add(info.address);
  }
  return [...tokens].slice(0, 32);
}

/** Review of a batch before it is proposed: decoding, policy, simulation and the propose fee. */
export async function reviewDraft(vault: LithoVault, calls: readonly Call[], options: InspectOptions): Promise<TransactionReview> {
  const snapshot = options.snapshot ?? (await vault.snapshot());
  const [targets, tokens] = await Promise.all([targetStatuses(vault, calls), tokensToMeasure(snapshot, calls, options.registry)]);
  const simulation = await simulateCalls(vault.provider, vault.address, calls, tokens).catch(
    (error): SimulationResult => ({
      method: "unavailable",
      success: false,
      calls: [],
      balanceChanges: [],
      gasUsed: null,
      error: null,
      notes: [String((error as Error).message).slice(0, 200)],
    }),
  );
  const propose = options.from ? await estimateProposeFee(vault.provider, vault.address, options.from, calls).catch(() => null) : null;
  const upgradeChecks = await checkPendingUpgrades(vault.address, calls, vault.provider).catch(() => "unavailable" as const);
  return buildReview({
    snapshot,
    calls,
    registry: options.registry,
    targets,
    userAbis: options.userAbis,
    simulation,
    fees: { propose },
    upgradeChecks,
  });
}

/**
 * Review of an existing proposal: everything in the draft review plus who approved, the live
 * requirement (including AI escalation), timelock and expiry. When the proposal is ready, the
 * simulation runs the vault's real `execute` code.
 */
export async function reviewProposal(
  vault: LithoVault,
  id: bigint,
  options: InspectOptions & { details?: ProposalDetails },
): Promise<{ review: TransactionReview; details: ProposalDetails }> {
  const [snapshot, details] = await Promise.all([
    options.snapshot ?? vault.snapshot(),
    options.details ?? vault.proposalDetails(id),
  ]);
  const calls = details.calls;
  const [targets, tokens] = await Promise.all([targetStatuses(vault, calls), tokensToMeasure(snapshot, calls, options.registry)]);
  const executor =
    options.from && mayExecute(snapshot, options.from) ? options.from : snapshot.signers.find((s) => isHumanSigner(s.type))?.address;
  let simulation: SimulationResult;
  if (details.state === ProposalState.READY && executor) {
    simulation = await simulateExecution(vault.provider, vault.address, id, executor);
    const batch = await simulateCalls(vault.provider, vault.address, calls, tokens).catch(() => null);
    if (batch) {
      simulation.balanceChanges = batch.balanceChanges;
      simulation.calls = batch.calls;
    }
  } else {
    simulation = await simulateCalls(vault.provider, vault.address, calls, tokens);
  }
  const fees = executor
    ? await estimateProposalFees(
        vault.provider,
        vault.address,
        id,
        executor,
        calls,
        snapshot.signers.length,
        simulation.gasUsed,
        snapshot.limitedAssets.length,
      ).catch(() => null)
    : null;
  const upgradeChecks = await checkPendingUpgrades(vault.address, calls, vault.provider).catch(() => "unavailable" as const);
  const review = await buildReview({
    snapshot,
    calls,
    registry: options.registry,
    targets,
    userAbis: options.userAbis,
    proposal: details.proposal,
    state: details.state,
    status: details.status,
    approvals: details.approvals,
    simulation,
    fees: fees ?? undefined,
    upgradeChecks,
  });
  return { review, details };
}
