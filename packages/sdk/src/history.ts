import { getAddress, isAddress, zeroPadValue, type Interface, type Log, type Provider } from "ethers";
import { accountInterface, aiGuardInterface, freezeGuardInterface, recoveryGuardInterface } from "./abi";
import { formatAmount, shortAddress } from "./format";
import type { Address, Hex } from "./types";

export interface VaultEvent {
  source: "vault" | "ai-guard" | "recovery-guard" | "freeze-guard";
  name: string;
  args: Record<string, unknown>;
  blockNumber: number;
  logIndex: number;
  transactionHash: Hex;
  /** Proposal or recovery request the event is about, when there is one. */
  proposalId: bigint | null;
}

function toArgs(iface: Interface, log: Log) {
  const parsed = iface.parseLog(log);
  if (!parsed) return null;
  const args: Record<string, unknown> = {};
  parsed.fragment.inputs.forEach((input, i) => {
    args[input.name || `arg${i}`] = parsed.args[i];
  });
  return { name: parsed.name, args };
}

async function chunked(provider: Provider, filter: { address: string; topics?: (string | null)[] }, fromBlock: number, toBlock: number, chunk: number) {
  const logs: Log[] = [];
  for (let start = fromBlock; start <= toBlock; start += chunk) {
    logs.push(...(await provider.getLogs({ ...filter, fromBlock: start, toBlock: Math.min(toBlock, start + chunk - 1) })));
  }
  return logs;
}

/**
 * Event history of a vault, straight from the chain: the vault's own events plus the shared
 * guards' events for this vault (indexed by account). For wide ranges use the indexer; this is
 * the fallback and works against any RPC node.
 */
export async function vaultHistory(
  provider: Provider,
  vault: Address,
  guards: { aiGuard: Address; recoveryGuard: Address; freezeGuard?: Address },
  options: { fromBlock: number; toBlock?: number; chunk?: number },
): Promise<VaultEvent[]> {
  const toBlock = options.toBlock ?? (await provider.getBlockNumber());
  const chunk = options.chunk ?? 5_000;
  const account = zeroPadValue(getAddress(vault), 32);
  const [own, ai, recovery, freeze] = await Promise.all([
    chunked(provider, { address: vault }, options.fromBlock, toBlock, chunk),
    chunked(provider, { address: guards.aiGuard, topics: [null, account] }, options.fromBlock, toBlock, chunk),
    chunked(provider, { address: guards.recoveryGuard, topics: [null, account] }, options.fromBlock, toBlock, chunk),
    guards.freezeGuard ? chunked(provider, { address: guards.freezeGuard, topics: [null, account] }, options.fromBlock, toBlock, chunk) : Promise.resolve([]),
  ]);
  const events: VaultEvent[] = [];
  const push = (source: VaultEvent["source"], iface: Interface, log: Log) => {
    try {
      const parsed = toArgs(iface, log);
      if (!parsed) return;
      const id = parsed.args.proposalId ?? parsed.args.requestId;
      events.push({
        source,
        name: parsed.name,
        args: parsed.args,
        blockNumber: log.blockNumber,
        logIndex: log.index,
        transactionHash: log.transactionHash,
        proposalId: typeof id === "bigint" ? id : null,
      });
    } catch {
      // unknown event
    }
  };
  for (const log of own) push("vault", accountInterface, log);
  for (const log of ai) push("ai-guard", aiGuardInterface, log);
  for (const log of recovery) push("recovery-guard", recoveryGuardInterface, log);
  for (const log of freeze) push("freeze-guard", freezeGuardInterface, log);
  return events.sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
}

function litho(value: unknown): string {
  // The indexer API sends amounts as decimal strings.
  if (typeof value === "string" && /^\d+$/.test(value)) return formatAmount(BigInt(value));
  return typeof value === "bigint" ? formatAmount(value) : String(value);
}

function duration(value: unknown): string {
  const s = Number(value);
  if (!Number.isFinite(s) || s <= 0) return "none";
  const units: [number, string][] = [[86_400, "day"], [3_600, "hour"], [60, "minute"], [1, "second"]];
  for (const [size, name] of units) {
    if (s % size === 0) return `${s / size} ${name}${s / size === 1 ? "" : "s"}`;
  }
  return `${s} seconds`;
}

const DESCRIPTIONS: Record<string, (a: Record<string, unknown>, ad: (v: unknown) => string) => string> = {
  AccountInitialized: (a) => `Vault created with threshold ${a.threshold}`,
  Deposit: (a, ad) => `Received ${litho(a.amount)} LITHO from ${ad(a.sender)}`,
  ProposalCreated: (a, ad) => `Proposal #${a.proposalId} created by ${ad(a.proposer)}`,
  ApprovalAdded: (a, ad) => `${ad(a.signer)} approved proposal #${a.proposalId}`,
  ApprovalRevoked: (a, ad) => `${ad(a.signer)} revoked approval of proposal #${a.proposalId}`,
  ProposalExecuted: (a, ad) => `Proposal #${a.proposalId} executed by ${ad(a.executor)}`,
  ProposalCancelled: (a, ad) => `Proposal #${a.proposalId} cancelled by ${ad(a.cancelledBy)}`,
  SignerAdded: (a, ad) => `Signer ${ad(a.signer)} added`,
  SignerRemoved: (a, ad) => `Signer ${ad(a.signer)} removed`,
  SignerReplaced: (a, ad) => `Signer ${ad(a.oldSigner)} replaced by ${ad(a.newSigner)}`,
  ThresholdChanged: (a) => `Threshold changed to ${a.threshold}`,
  MinHumanApprovalsChanged: (a) => `Human minimum changed to ${a.minHumanApprovals}`,
  ConfigurationChanged: (a) => `Configuration epoch ${a.previousEpoch} -> ${a.newEpoch}`,
  DefaultDelaySet: (a) => `Default timelock set to ${duration(a.delay)}`,
  SelfCallDelaySet: (a) => `Timelock for ${a.selector} set to ${duration(a.delay)}`,
  AssetLimitSet: (a, ad) => `Limits for ${ad(a.asset)} set`,
  TargetAllowlistEnabled: (a) => `Allow list ${a.enabled ? "on" : "off"}`,
  TargetAllowedSet: (a, ad) => `${ad(a.target)} ${a.allowed ? "added to" : "removed from"} the allow list`,
  TargetDeniedSet: (a, ad) => `${ad(a.target)} ${a.denied ? "added to" : "removed from"} the deny list`,
  AgentPermissionSet: (a, ad) => `Agent ${ad(a.agent)} permissions updated`,
  AgentTargetSet: (a, ad) => `Agent ${ad(a.agent)} target ${ad(a.target)} ${a.allowed ? "allowed" : "removed"}`,
  AgentSelectorSet: (a, ad) => `Agent ${ad(a.agent)} function ${a.selector} ${a.allowed ? "allowed" : "removed"}`,
  AgentAssetLimitSet: (a, ad) => `Agent ${ad(a.agent)} limits for ${ad(a.asset)} set`,
  AgentRevoked: (a, ad) => `Agent ${ad(a.agent)} revoked`,
  AgentActivity: (a, ad) => `Agent ${ad(a.agent)} counted toward proposal #${a.proposalId}`,
  HashApproved: (a) => `Vault ${a.approved ? "signed" : "withdrew signature of"} hash ${String(a.hash).slice(0, 10)}...`,
  AIConfigSet: () => "AI guard settings changed",
  AIAssessmentRecorded: (a) => `AI assessment for proposal #${a.proposalId}: risk ${a.riskScore}`,
  RecoveryConfigured: () => "Recovery settings changed",
  RecoveryProposed: (a, ad) => `Recovery #${a.requestId} proposed: replace ${ad(a.oldSigner)} with ${ad(a.newSigner)}`,
  RecoveryApproved: (a, ad) => `Guardian ${ad(a.guardian)} approved recovery #${a.requestId}`,
  RecoveryCancelled: (a) => `Recovery #${a.requestId} cancelled`,
  RecoveryExecuted: (a) => `Recovery #${a.requestId} executed`,
  FreezeConfigured: (a) => {
    const c = a.config as { enabled?: boolean; threshold?: unknown; duration?: unknown } | undefined;
    return c?.enabled ? `Emergency freeze on: ${c.threshold} signer(s), ${duration(c.duration)}` : "Emergency freeze off";
  },
  FreezeVoted: (a, ad) => `${ad(a.signer)} voted to freeze the vault (${a.votes} of ${a.required})`,
  Frozen: (a) => `Vault frozen until ${new Date(Number(a.until) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`,
  Unfrozen: () => "Emergency freeze lifted",
};

/**
 * One-line, human-readable description of an event. Amounts are shown in LITHO and addresses are
 * shortened; pass `label` to show address-book names instead.
 */
export function describeEvent(event: Pick<VaultEvent, "name" | "args">, label?: (address: string) => string | undefined): string {
  const ad = (v: unknown) => {
    const text = String(v);
    return (isAddress(text) && label?.(getAddress(text))) || shortAddress(text, 4);
  };
  return DESCRIPTIONS[event.name]?.(event.args, ad) ?? event.name;
}

/** Category of an event, for filtering and icons. */
export function eventCategory(name: string): "funds" | "proposals" | "signers" | "policy" | "recovery" | "agents" | "other" {
  for (const [group, names] of Object.entries(EVENT_GROUPS)) if ((names as readonly string[]).includes(name)) return group as keyof typeof EVENT_GROUPS;
  return "other";
}

export const EVENT_GROUPS = {
  funds: ["Deposit"],
  proposals: ["ProposalCreated", "ApprovalAdded", "ApprovalRevoked", "ProposalExecuted", "ProposalCancelled", "HashApproved"],
  signers: ["AccountInitialized", "SignerAdded", "SignerRemoved", "SignerReplaced", "ThresholdChanged", "MinHumanApprovalsChanged"],
  policy: ["DefaultDelaySet", "SelfCallDelaySet", "AssetLimitSet", "TargetAllowlistEnabled", "TargetAllowedSet", "TargetDeniedSet", "ConfigurationChanged"],
  recovery: ["RecoveryConfigured", "RecoveryProposed", "RecoveryApproved", "RecoveryCancelled", "RecoveryExecuted", "FreezeConfigured", "FreezeVoted", "Frozen", "Unfrozen"],
  agents: ["AgentPermissionSet", "AgentTargetSet", "AgentSelectorSet", "AgentAssetLimitSet", "AgentRevoked", "AgentActivity", "AIConfigSet", "AIAssessmentRecorded"],
} as const satisfies Record<string, readonly string[]>;
