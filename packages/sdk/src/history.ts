import { getAddress, zeroPadValue, type Interface, type Log, type Provider } from "ethers";
import { accountInterface, aiGuardInterface, recoveryGuardInterface } from "./abi";
import type { Address, Hex } from "./types";

export interface VaultEvent {
  source: "vault" | "ai-guard" | "recovery-guard";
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
  guards: { aiGuard: Address; recoveryGuard: Address },
  options: { fromBlock: number; toBlock?: number; chunk?: number },
): Promise<VaultEvent[]> {
  const toBlock = options.toBlock ?? (await provider.getBlockNumber());
  const chunk = options.chunk ?? 5_000;
  const account = zeroPadValue(getAddress(vault), 32);
  const [own, ai, recovery] = await Promise.all([
    chunked(provider, { address: vault }, options.fromBlock, toBlock, chunk),
    chunked(provider, { address: guards.aiGuard, topics: [null, account] }, options.fromBlock, toBlock, chunk),
    chunked(provider, { address: guards.recoveryGuard, topics: [null, account] }, options.fromBlock, toBlock, chunk),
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
  return events.sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
}

const DESCRIPTIONS: Record<string, (a: Record<string, unknown>) => string> = {
  AccountInitialized: (a) => `Vault created with threshold ${a.threshold}`,
  Deposit: (a) => `Received ${a.amount} wei from ${a.sender}`,
  ProposalCreated: (a) => `Proposal #${a.proposalId} created by ${a.proposer}`,
  ApprovalAdded: (a) => `${a.signer} approved proposal #${a.proposalId}`,
  ApprovalRevoked: (a) => `${a.signer} revoked approval of proposal #${a.proposalId}`,
  ProposalExecuted: (a) => `Proposal #${a.proposalId} executed by ${a.executor}`,
  ProposalCancelled: (a) => `Proposal #${a.proposalId} cancelled by ${a.cancelledBy}`,
  SignerAdded: (a) => `Signer ${a.signer} added`,
  SignerRemoved: (a) => `Signer ${a.signer} removed`,
  SignerReplaced: (a) => `Signer ${a.oldSigner} replaced by ${a.newSigner}`,
  ThresholdChanged: (a) => `Threshold changed to ${a.threshold}`,
  MinHumanApprovalsChanged: (a) => `Human minimum changed to ${a.minHumanApprovals}`,
  ConfigurationChanged: (a) => `Configuration epoch ${a.previousEpoch} → ${a.newEpoch}`,
  DefaultDelaySet: (a) => `Default timelock set to ${a.delay}s`,
  SelfCallDelaySet: (a) => `Timelock for ${a.selector} set to ${a.delay}s`,
  AssetLimitSet: (a) => `Limits for ${a.asset} set`,
  TargetAllowlistEnabled: (a) => `Allow list ${a.enabled ? "on" : "off"}`,
  TargetAllowedSet: (a) => `${a.target} ${a.allowed ? "added to" : "removed from"} the allow list`,
  TargetDeniedSet: (a) => `${a.target} ${a.denied ? "added to" : "removed from"} the deny list`,
  AgentPermissionSet: (a) => `Agent ${a.agent} permissions updated`,
  AgentTargetSet: (a) => `Agent ${a.agent} target ${a.target} ${a.allowed ? "allowed" : "removed"}`,
  AgentSelectorSet: (a) => `Agent ${a.agent} function ${a.selector} ${a.allowed ? "allowed" : "removed"}`,
  AgentAssetLimitSet: (a) => `Agent ${a.agent} limits for ${a.asset} set`,
  AgentRevoked: (a) => `Agent ${a.agent} revoked`,
  AgentActivity: (a) => `Agent ${a.agent} counted toward proposal #${a.proposalId}`,
  HashApproved: (a) => `Vault ${a.approved ? "signed" : "withdrew signature of"} hash ${a.hash}`,
  AIConfigSet: () => "AI guard settings changed",
  AIAssessmentRecorded: (a) => `AI assessment for proposal #${a.proposalId}: risk ${a.riskScore}`,
  RecoveryConfigured: () => "Recovery settings changed",
  RecoveryProposed: (a) => `Recovery #${a.requestId} proposed: replace ${a.oldSigner} with ${a.newSigner}`,
  RecoveryApproved: (a) => `Guardian ${a.guardian} approved recovery #${a.requestId}`,
  RecoveryCancelled: (a) => `Recovery #${a.requestId} cancelled`,
  RecoveryExecuted: (a) => `Recovery #${a.requestId} executed`,
};

export function describeEvent(event: Pick<VaultEvent, "name" | "args">): string {
  return DESCRIPTIONS[event.name]?.(event.args) ?? event.name;
}
