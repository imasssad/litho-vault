import type { Interface } from "ethers";
import { accountInterface } from "./abi";
import { displayAccount } from "./address";
import { adminFunctionForSelector } from "./calls";
import { decodeCalls, type DecodedCall, type Warning } from "./decode";
import { AIBlock, NATIVE_ASSET, PROPOSAL_STATE_LABEL, ProposalState } from "./constants";
import type { FeeEstimate } from "./fees";
import { formatDuration, formatTimestamp, formatTokenUnits, shortAddress } from "./format";
import type { PendingUpgradeCheck } from "./migrate";
import { checkPolicy, type TargetStatus } from "./policy";
import type { Registry } from "./registry";
import type { SimulationResult } from "./simulate";
import type { ApprovalEntry, ApprovalStatus, Call, Proposal, VaultSnapshot } from "./types";

export interface ReviewInput {
  snapshot: VaultSnapshot;
  calls: readonly Call[];
  registry: Registry;
  targets: Map<string, TargetStatus>;
  userAbis?: Map<string, Interface>;
  /** Present when reviewing an existing proposal. */
  proposal?: Proposal;
  state?: ProposalState;
  status?: ApprovalStatus;
  approvals?: ApprovalEntry[];
  simulation?: SimulationResult | null;
  fees?: { propose?: FeeEstimate | null; approve?: FeeEstimate | null; execute?: FeeEstimate | null };
  /**
   * On-chain checks for any `upgradeTo` in the batch, from `checkPendingUpgrades` (Autha LVT-07):
   * registry publication, and guard plus signature-oracle equality. `reviewDraft` and
   * `reviewProposal` fill this in; a caller building the review by hand should too, because
   * without it an upgrade shows only the generic calldata warning. "unavailable" means the check
   * itself failed to run: the review then says "could not verify" on any upgrade in the batch —
   * never nothing, and never anything reassuring (Autha LVT-10).
   */
  upgradeChecks?: PendingUpgradeCheck[] | "unavailable";
}

export interface TransactionReview {
  /** 1. What kind of action this is. */
  actionType: string;
  /** 2. Assets involved. */
  assets: string[];
  /** 3. Amounts, one per movement. */
  amounts: string[];
  /** 4. Who receives assets or permissions. */
  recipients: string[];
  /** 5. Contracts called. */
  contracts: { address: string; label: string | null; known: boolean }[];
  /** 6. Functions called. */
  functions: string[];
  /** 7. Decoded calldata per call. */
  decodedCalls: DecodedCall[];
  /** 8. Raw calldata per call. */
  rawCalls: { target: string; value: bigint; data: string }[];
  /** 9. Simulation result. */
  simulation: { status: "success" | "failed" | "unavailable"; summary: string; result: SimulationResult | null };
  /** 10. Approvals required. */
  requiredApprovals: { total: bigint; humans: bigint; raisedByAI: boolean };
  /** 11. Approvals so far (null for a batch not yet proposed). */
  currentApprovals: { total: bigint; humans: bigint; agents: bigint; approvers: ApprovalEntry[] } | null;
  /** 12. Timelock and expiry. */
  timing: { delaySeconds: bigint; executableAt: bigint | null; validUntil: bigint | null; summary: string };
  /** 13. Policy warnings and violations (plus per-call warnings). */
  warnings: Warning[];
  /** 14. Estimated fees in LITHO. */
  fees: { propose: FeeEstimate | null; approve: FeeEstimate | null; execute: FeeEstimate | null };

  state: ProposalState | null;
  /** At least one call targets a contract or function that is not known. */
  unknownContractCall: boolean;
  /** The vault will refuse this batch as it stands. */
  blocked: boolean;
  /** Signers must explicitly acknowledge the danger warnings before approving. */
  requiresAcknowledgement: boolean;
}

export const UNKNOWN_CALL_WARNING =
  "This transaction calls a contract or function that is not known. It could transfer all funds or hand over control of the vault. Approve only if you have verified the target address and calldata with the proposer through a separate, trusted channel.";

function amountOf(call: DecodedCall): string | null {
  if (call.amount === null || !call.asset) {
    return call.tokenId !== null && call.asset ? `${call.asset.symbol} #${call.tokenId}` : null;
  }
  if (call.kind === "nft-transfer" && call.tokenId !== null) {
    return `${call.amount > 1n ? `${call.amount} × ` : ""}${call.asset.symbol} #${call.tokenId}`;
  }
  const max = 2n ** 255n;
  if (call.amount >= max) return `unlimited ${call.asset.symbol}`;
  return formatTokenUnits(call.amount, call.asset.decimals, call.asset.symbol);
}

function actionTypeOf(decoded: DecodedCall[]): string {
  const kinds = new Set(decoded.map((d) => d.kind));
  const label: Record<string, string> = {
    "native-transfer": "LITHO transfer",
    "token-transfer": "Token transfer",
    "token-approval": "Token approval",
    "nft-transfer": "NFT transfer",
    "nft-approval": "NFT approval",
    configuration: "Configuration change",
    "nested-approval": "Approval on another vault",
    "contract-call": "Contract call",
    "unknown-call": "Unknown contract call",
    "empty-call": "Empty call",
  };
  if (decoded.length === 1) return label[decoded[0]!.kind] ?? "Contract call";
  if (kinds.size === 1) return `Batch of ${decoded.length} × ${label[[...kinds][0]!] ?? "calls"}`;
  return `Batch of ${decoded.length} calls (${[...kinds].map((k) => label[k] ?? k).join(", ")})`;
}

function simulationSummary(sim: SimulationResult | null | undefined): TransactionReview["simulation"] {
  if (!sim || sim.method === "unavailable") {
    return { status: "unavailable", summary: "Simulation unavailable", result: sim ?? null };
  }
  if (sim.success) {
    const changes = sim.balanceChanges
      .filter((c) => c.delta !== 0n)
      .map((c) => `${c.asset === NATIVE_ASSET ? "LITHO" : shortAddress(c.asset)} ${c.delta > 0n ? "+" : ""}${c.delta}`);
    const scope = sim.method === "execute" ? "Execution" : sim.method === "batch" ? "All calls" : "Each call";
    return {
      status: "success",
      summary: `${scope} succeeded in simulation${changes.length ? `; balance changes (base units): ${changes.join(", ")}` : ""}`,
      result: sim,
    };
  }
  const failed = sim.calls.find((c) => c.outcome === "failed");
  return {
    status: "failed",
    summary: `Simulation failed${failed ? ` at call #${failed.index + 1}` : ""}: ${sim.error?.message ?? "reverted"}`,
    result: sim,
  };
}

/** The same warning for several calls (e.g. "Configuration change" for each call of a preset) is shown once. */
function uniqueWarnings(warnings: Warning[]): Warning[] {
  const seen = new Set<string>();
  return warnings.filter((w) => {
    const key = `${w.level}|${w.code}|${w.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** "Removes a timelock delay" for a delay that is already none (a new vault's default) is not a removal. */
function delayAlreadyZero(w: Warning, calls: readonly Call[], snapshot: VaultSnapshot): boolean {
  if (w.code !== "timelock-removed" || w.callIndex === undefined) return false;
  try {
    const parsed = accountInterface.parseTransaction({ data: calls[w.callIndex]!.data });
    if (parsed?.name === "setDefaultDelay") return snapshot.defaultDelay === 0n;
    if (parsed?.name === "setSelfCallDelay") {
      const fn = adminFunctionForSelector(String(parsed.args[0]));
      return fn !== null && (snapshot.selfCallDelays[fn] ?? 0n) === 0n;
    }
  } catch {
    // not a call we can read: keep the warning
  }
  return false;
}

/** "f ×18, g" for a list of function labels with repeats, in first-seen order. */
export function groupRepeats(labels: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const l of labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts].map(([l, n]) => (n > 1 ? `${l} ×${n}` : l));
}

/** Builds the pre-approval review of a batch or proposal (Tasklist §6). */
export async function buildReview(input: ReviewInput): Promise<TransactionReview> {
  const { snapshot, calls } = input;
  const decodedCalls = await decodeCalls(calls, {
    vault: snapshot.address,
    registry: input.registry,
    userAbis: input.userAbis,
    freezeGuard: snapshot.freezeGuard,
    chainId: snapshot.chainId,
  });
  const decimals = new Map<string, number>();
  for (const d of decodedCalls) if (d.asset) decimals.set(d.asset.address.toLowerCase(), d.asset.decimals);
  const policy = checkPolicy({ snapshot, calls, targets: input.targets, decimals, simulation: input.simulation });

  const assets = [...new Set(decodedCalls.flatMap((d) => (d.asset ? [d.asset.symbol === "LITHO" && d.asset.address === NATIVE_ASSET ? "LITHO" : `${d.asset.symbol} (${shortAddress(d.asset.address)})`] : [])))];
  const amounts = decodedCalls.map(amountOf).filter((a): a is string => a !== null);
  const recipients = [...new Set(decodedCalls.flatMap((d) => (d.recipient ? [d.recipient] : [])))];
  // Each contract once, in the order the calls reach it (a 19-call preset names the vault once).
  const contracts = [...new Map(decodedCalls.filter((d) => d.targetIsContract).map((d) => [d.target.toLowerCase(), d] as const)).values()].map((d) => ({
    address: d.target,
    label: d.isSelfCall ? "This vault" : d.targetLabel?.label ?? null,
    known: !d.unknownContract,
  }));
  const functions = decodedCalls.map((d) => d.signature ?? (d.data === "0x" ? "(plain transfer)" : `unknown ${d.selector}`));

  const unknownContractCall = decodedCalls.some((d) => d.targetIsContract && !d.isSelfCall && (!d.decoded || d.unknownContract));
  const warnings: Warning[] = uniqueWarnings(
    [...policy.violations, ...decodedCalls.flatMap((d) => d.warnings), ...policy.warnings].filter((w) => !delayAlreadyZero(w, calls, snapshot)),
  );

  const status = input.status;
  const required = status?.requiredApprovals ?? snapshot.threshold;
  const timing = (() => {
    const p = input.proposal;
    if (p) {
      const parts = [
        p.executableAt > snapshot.blockTimestamp ? `executable from ${formatTimestamp(p.executableAt)}` : "no timelock remaining",
        p.validUntil !== 0n ? `expires ${formatTimestamp(p.validUntil)}` : "no expiry",
      ];
      return { delaySeconds: p.executableAt > p.createdAt ? p.executableAt - p.createdAt : 0n, executableAt: p.executableAt, validUntil: p.validUntil || null, summary: parts.join("; ") };
    }
    return {
      delaySeconds: policy.delay,
      executableAt: null,
      validUntil: null,
      summary: policy.delay > 0n ? `timelock of ${formatDuration(policy.delay)} after proposing` : "no timelock",
    };
  })();

  if (status?.aiBlock === AIBlock.MISSING) warnings.push({ level: "warning", code: "ai-missing", message: "Blocked until a valid AI assessment is recorded" });
  if (status?.aiBlock === AIBlock.TOO_RISKY) warnings.push({ level: "danger", code: "ai-too-risky", message: "The AI assessment's risk exceeds the vault's limit" });
  // While frozen, only calls to the vault itself or its freeze guard run (FreezeGuard.blocks).
  const callsOut = calls.some((c) => c.target.toLowerCase() !== snapshot.address.toLowerCase() && c.target.toLowerCase() !== snapshot.freezeGuard.toLowerCase());
  const frozenBlock = snapshot.freeze.frozen && callsOut;
  if (frozenBlock) {
    warnings.unshift({ level: input.proposal ? "danger" : "warning", code: "vault-frozen", message: `The vault is frozen until ${formatTimestamp(snapshot.freeze.frozenUntil)}: this cannot execute until the freeze ends or is lifted` });
  }
  if (input.state === ProposalState.STALE) warnings.push({ level: "danger", code: "stale", message: "The vault's configuration changed; this proposal can never be executed" });
  if (input.state === ProposalState.EXPIRED) warnings.push({ level: "danger", code: "expired", message: "This proposal has expired" });
  // A pending upgrade, checked against the chain rather than taken at its word (Autha LVT-07).
  // A check that could not run, or a call that is not canonical, is said out loud as danger or
  // "could not verify" — never silence, and never a reassuring line (Autha LVT-10).
  const upgradeish = decodedCalls.filter((d) => d.adminFunction === "upgradeTo" || d.adminFunction === "setImplementationRegistry");
  if (input.upgradeChecks === "unavailable" && upgradeish.length > 0) {
    for (const d of upgradeish) {
      warnings.push({ level: "danger", code: "upgrade-check-unavailable", callIndex: d.index, message: `The on-chain check of this ${d.adminFunction} could not run: registry publication and guard equality are UNVERIFIED. Do not approve on this review alone` });
    }
  }
  for (const u of input.upgradeChecks === "unavailable" ? [] : input.upgradeChecks ?? []) {
    if (!u.canonical || u.implementation === null) {
      warnings.push({ level: "danger", code: "upgrade-non-canonical", callIndex: u.callIndex, message: `This upgradeTo's calldata carries bytes beyond its arguments. The chain will decode an implementation this review cannot vouch for, so nothing about this upgrade is verified. Rebuild the proposal with canonical calldata; there is no honest reason for the extra bytes` });
      continue;
    }
    const impl = shortAddress(u.implementation);
    if (!u.registryKnown) {
      warnings.push({ level: "danger", code: "upgrade-registry-unverifiable", callIndex: u.callIndex, message: `A registry change earlier in this proposal has non-canonical calldata, so WHICH registry will check ${impl} is unknown. Nothing about this upgrade is verified; rebuild the proposal with canonical calldata` });
      continue;
    }
    if (u.foreignRegistry) {
      warnings.push({ level: "danger", code: "upgrade-foreign-registry", callIndex: u.callIndex, message: `This proposal itself installs registry ${u.registry ? shortAddress(u.registry) : "(unknown)"} and then upgrades to ${impl} under it. That registry is neither this chain's release registry nor the one the vault had - anyone can deploy a registry that publishes anything, so "published" from it would mean nothing, and nothing about this upgrade is vouched for. Treat this exactly like leaving the registry` });
      continue;
    }
    if (u.registry === null) {
      warnings.push({ level: "danger", code: "upgrade-no-registry", callIndex: u.callIndex, message: `No registry vouches for ${impl}: when this upgrade runs, the published-release check will be off (the vault has opted out, or a call in this same proposal opts it out first), so only your own verification of the address stands between the vault and arbitrary code` });
    } else if (u.published === false) {
      warnings.push({ level: "danger", code: "upgrade-not-published", callIndex: u.callIndex, message: `The registry at ${shortAddress(u.registry)} has NOT published ${impl}: this upgrade will fail on execution - or, if the registry is changed first, run code no release process has vouched for` });
    } else if (u.published === null) {
      warnings.push({ level: "warning", code: "upgrade-publication-unknown", callIndex: u.callIndex, message: `Could not verify whether ${impl} is a published release; treat it as unverified` });
    } else {
      warnings.push({ level: "info", code: "upgrade-published", callIndex: u.callIndex, message: `${impl} is published in registry ${shortAddress(u.registry)} - the registry this vault already enforces, not one this proposal installs` });
    }
    if (u.guardChange === null) {
      warnings.push({ level: "warning", code: "upgrade-guards-unknown", callIndex: u.callIndex, message: `Could not compare the new implementation's guard contracts with this vault's; a guard change silently drops the AI, recovery and freeze settings` });
    } else if (u.guardChange.changed.length > 0) {
      const stateful = u.guardChange.changed.filter((k) => k !== "signatureOracle");
      if (stateful.length > 0) {
        warnings.push({ level: "danger", code: "upgrade-guard-change", callIndex: u.callIndex, message: `The new implementation uses different guard contracts (${stateful.join(", ")}): the AI, recovery and freeze settings stored in the current guards DO NOT move across and will read back as off` });
      }
      if (u.guardChange.changed.includes("signatureOracle")) {
        warnings.push({ level: "danger", code: "upgrade-signature-oracle-change", callIndex: u.callIndex, message: `The new implementation checks signatures through a different contract: which wallet signatures this vault accepts would be decided by code this proposal does not show` });
      }
    } else {
      warnings.push({ level: "info", code: "upgrade-guards-kept", callIndex: u.callIndex, message: `The new implementation keeps this vault's guard contracts and signature oracle` });
    }
  }

  const simulation = simulationSummary(input.simulation);
  if (simulation.status === "failed") warnings.unshift({ level: "danger", code: "simulation-failed", message: simulation.summary });
  // The unknown-call warning always comes first so no platform can bury it.
  if (unknownContractCall) warnings.unshift({ level: "danger", code: "unknown-contract-call", message: UNKNOWN_CALL_WARNING });

  // A frozen vault still accepts proposals (they can run once the freeze ends), so the freeze
  // blocks execution of an existing proposal but not drafting a new one.
  // An NFT contract as a level-1 agent target is refused, not merely warned about: level 1
  // promises the agent's caps measure the target, and for NFTs that promise is false (Autha
  // LVT-08 — the token ID is charged as an amount). The SDK is the configuration's gatekeeper
  // because the contract cannot afford an ERC-165 probe under EIP-170.
  const erc721AgentTarget = warnings.some((w) => w.code === "erc721-agent-target");
  const blocked = (frozenBlock && input.proposal !== undefined) || policy.violations.length > 0 || simulation.status === "failed" || input.state === ProposalState.STALE || input.state === ProposalState.EXPIRED || erc721AgentTarget;
  return {
    actionType: actionTypeOf(decodedCalls),
    assets,
    amounts,
    recipients,
    contracts,
    functions,
    decodedCalls,
    rawCalls: calls.map((c) => ({ target: c.target, value: c.value, data: c.data })),
    simulation,
    requiredApprovals: {
      total: required,
      humans: status?.requiredHumanApprovals ?? snapshot.minHumanApprovals,
      raisedByAI: required > snapshot.threshold,
    },
    currentApprovals: status
      ? {
          total: status.humanApprovals + status.agentApprovals,
          humans: status.humanApprovals,
          agents: status.agentApprovals,
          approvers: (input.approvals ?? []).filter((a) => a.approved),
        }
      : null,
    timing,
    warnings: dedupe(warnings),
    fees: { propose: input.fees?.propose ?? null, approve: input.fees?.approve ?? null, execute: input.fees?.execute ?? null },
    state: input.state ?? null,
    unknownContractCall,
    blocked,
    requiresAcknowledgement: unknownContractCall || warnings.some((w) => w.level === "danger"),
  };
}

function dedupe(warnings: Warning[]): Warning[] {
  const seen = new Set<string>();
  return warnings.filter((w) => {
    const key = `${w.code}:${w.callIndex ?? ""}:${w.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface ReviewField {
  key: string;
  label: string;
  value: string;
}

/**
 * The 14 review fields in a fixed order, as plain text, so every platform shows the same review.
 */
export function reviewFields(review: TransactionReview): ReviewField[] {
  const fee = (f: FeeEstimate | null) => (f ? f.formatted : "-");
  const approvals = review.currentApprovals;
  return [
    { key: "actionType", label: "Action type", value: review.actionType },
    { key: "asset", label: "Asset", value: review.assets.join(", ") || "None" },
    { key: "amount", label: "Amount", value: review.amounts.join(", ") || "None" },
    { key: "recipient", label: "Recipient", value: review.recipients.map((r) => displayAccount(r)).join(", ") || "None" },
    {
      key: "contract",
      label: "Contract",
      value: review.contracts.map((c) => `${c.label ? `${c.label} ` : ""}${displayAccount(c.address)}${c.known ? "" : " (UNKNOWN)"}`).join(", ") || "None",
    },
    { key: "function", label: "Function", value: groupRepeats(review.functions).join(", ") },
    {
      key: "decoded",
      label: "Decoded calldata",
      value: review.decodedCalls
        .map((d) => `#${d.index + 1} ${d.summary}${d.args.length ? ` - ${d.args.map((a) => `${a.name}: ${a.display}`).join(", ")}` : ""}`)
        .join("\n"),
    },
    {
      key: "raw",
      label: "Raw calldata",
      value: review.rawCalls.map((c, i) => `#${i + 1} to ${c.target}, value ${c.value}, data ${c.data}`).join("\n"),
    },
    { key: "simulation", label: "Simulation result", value: review.simulation.summary },
    {
      key: "required",
      label: "Required approvals",
      value: `${review.requiredApprovals.total} (at least ${review.requiredApprovals.humans} human)${review.requiredApprovals.raisedByAI ? " - raised by AI risk" : ""}`,
    },
    {
      key: "current",
      label: "Current approvals",
      value: approvals
        ? `${approvals.total} (${approvals.humans} human, ${approvals.agents} agent)${approvals.approvers.length ? `: ${approvals.approvers.map((a) => displayAccount(a.signer)).join(", ")}` : ""}`
        : "Not proposed yet",
    },
    { key: "timing", label: "Expiration / timelock", value: review.timing.summary },
    {
      key: "warnings",
      label: "Policy warnings",
      value: review.warnings.length ? review.warnings.map((w) => `[${w.level}] ${w.message}`).join("\n") : "None",
    },
    {
      key: "fee",
      label: "Estimated fee",
      value: `propose ${fee(review.fees.propose)}, approve ${fee(review.fees.approve)}, execute ${fee(review.fees.execute)}`,
    },
  ];
}

export function stateLabel(state: ProposalState | null): string {
  return state === null ? "Draft" : PROPOSAL_STATE_LABEL[state];
}
