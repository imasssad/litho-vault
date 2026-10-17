import { formatUnits } from "ethers";
import type { Store } from "@litho-vault/indexer";
import { shortAccount } from "@litho-vault/sdk";

export type Severity = "info" | "warning" | "high" | "critical";
export const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, high: 2, critical: 3 };

/** The 11 alert types of Tasklist §11, plus the emergency freeze (LEP100-15 §74). */
export const RULES = [
  "signer-change",
  "threshold-change",
  "recovery",
  "large-transfer",
  "new-contract",
  "high-risk",
  "failed-execution",
  "unusual-approval",
  "agent-activity",
  "policy-change",
  "deployment-anomaly",
  "emergency-freeze",
] as const;
export type RuleId = (typeof RULES)[number];

export interface StoredEvent {
  seq: number;
  vault: string;
  source: string;
  name: string;
  args: Record<string, unknown>;
  proposalId: number | null;
  block: number;
  logIndex: number;
  tx: string;
  timestamp: number;
}

export interface AlertDraft {
  rule: RuleId;
  severity: Severity;
  vault: string;
  title: string;
  detail: string;
  block: number;
  tx: string;
  dedupeKey: string;
}

export interface RuleConfig {
  /** Native LITHO amount (wei) from which a transfer is "large". */
  largeNative: bigint;
  /** Per-token thresholds in base units (lower-case address → amount). */
  largeTokens: Record<string, bigint>;
  /** AI risk score (0–10000) from which a proposal is "high risk". */
  highRiskScore: number;
  /** More approvals than this by one signer within `approvalWindowSeconds` is unusual. */
  maxApprovalsPerWindow: number;
  approvalWindowSeconds: number;
  /** Configuration changes approved faster than this after proposing are flagged. */
  fastApprovalSeconds: number;
  /** More vault creations than this by one creator within `deploymentWindowSeconds` is unusual. */
  maxDeploymentsPerWindow: number;
  deploymentWindowSeconds: number;
}

export const DEFAULT_RULES: RuleConfig = {
  largeNative: 10_000n * 10n ** 18n,
  largeTokens: {},
  highRiskScore: 7_000,
  maxApprovalsPerWindow: 20,
  approvalWindowSeconds: 3_600,
  fastApprovalSeconds: 60,
  maxDeploymentsPerWindow: 10,
  deploymentWindowSeconds: 3_600,
};

const POLICY_EVENTS = new Set([
  "DefaultDelaySet",
  "SelfCallDelaySet",
  "AssetLimitSet",
  "TargetAllowlistEnabled",
  "TargetAllowedSet",
  "TargetDeniedSet",
  "AIConfigSet",
  "RecoveryConfigured",
  "HashApproved",
]);

const TRANSFER = "0xa9059cbb";
const TRANSFER_FROM = "0x23b872dd";
const APPROVE = "0x095ea7b3";

function word(data: string, i: number): bigint | null {
  const start = 10 + i * 64;
  return data.length >= start + 64 ? BigInt(`0x${data.slice(start, start + 64)}`) : null;
}

/** Addresses in alert text are litho1…, as in the apps. */
function short(a: unknown) {
  return shortAccount(String(a), 6);
}

function amount(v: bigint, decimals = 18) {
  return formatUnits(v, decimals);
}

/**
 * Evaluates the alert rules for one indexed event. Reads related data (calls, earlier events)
 * from the index. Returns zero or more alerts; each carries a dedupe key so reprocessing an event
 * never alerts twice.
 */
export function evaluate(event: StoredEvent, store: Store, cfg: RuleConfig): AlertDraft[] {
  const out: AlertDraft[] = [];
  const a = event.args;
  const base = { vault: event.vault, block: event.block, tx: event.tx };
  const add = (rule: RuleId, severity: Severity, title: string, detail: string, key = "") =>
    out.push({ ...base, rule, severity, title, detail, dedupeKey: `${rule}:${event.tx}:${event.logIndex}${key}` });

  switch (event.name) {
    // 1. Signer changes
    case "SignerAdded": {
      // The factory initializes a new vault in its creation transaction: its initial signers are not a change.
      const created = store.get<{ args: string }>("SELECT args FROM events WHERE vault = ? AND name = 'AccountCreated' AND tx = ?", event.vault, event.tx);
      const initial = ((created ? (JSON.parse(created.args) as { signers?: string[] }).signers : undefined) ?? []).map((s) => s.toLowerCase());
      if (initial.includes(String(a.signer).toLowerCase())) break;
      add("signer-change", "high", "Signer added", `${short(a.signer)} was added as a signer (type ${a.signerType}).`);
      break;
    }
    case "SignerRemoved":
      add("signer-change", "high", "Signer removed", `${short(a.signer)} is no longer a signer.`);
      break;
    case "SignerReplaced":
      add("signer-change", "high", "Signer replaced", `${short(a.oldSigner)} was replaced by ${short(a.newSigner)}.`);
      break;

    // 2. Threshold changes
    case "ThresholdChanged": {
      const previous = store.get<{ args: string }>(
        "SELECT args FROM events WHERE vault = ? AND name IN ('ThresholdChanged','AccountCreated') AND seq < ? ORDER BY seq DESC LIMIT 1",
        event.vault,
        event.seq,
      );
      const before = previous ? Number((JSON.parse(previous.args) as { threshold?: string }).threshold ?? 0) : 0;
      const now = Number(a.threshold);
      const lowered = before !== 0 && now < before;
      add("threshold-change", lowered ? "critical" : "high", lowered ? "Threshold lowered" : "Threshold changed", `Approvals required changed ${before ? `from ${before} ` : ""}to ${now}.`);
      break;
    }
    case "MinHumanApprovalsChanged":
      add("threshold-change", "high", "Human minimum changed", `At least ${a.minHumanApprovals} human approvals are now required.`);
      break;

    // 3. Recovery attempts
    case "RecoveryProposed":
      add("recovery", "critical", "Recovery started", `Guardian ${short(a.guardian)} asked to replace signer ${short(a.oldSigner)} with ${short(a.newSigner)}. If this is not expected, cancel the request before ${new Date(Number(a.executeAfter) * 1000).toISOString()}.`);
      break;
    case "RecoveryApproved":
      add("recovery", "high", "Recovery approved by a guardian", `Guardian ${short(a.guardian)} approved recovery request #${a.requestId}.`);
      break;
    case "RecoveryExecuted":
      add("recovery", "critical", "Recovery executed", `Signer ${short(a.oldSigner)} was replaced by ${short(a.newSigner)} through recovery.`);
      break;
    case "RecoveryCancelled":
      add("recovery", "info", "Recovery cancelled", `Recovery request #${a.requestId} was cancelled.`);
      break;

    // 12. Emergency freeze (LEP100-15 §74)
    case "FreezeVoted":
      add("emergency-freeze", "high", "Freeze vote", `Signer ${short(a.signer)} voted to freeze the vault (${a.votes} of ${a.required} votes).`);
      break;
    case "Frozen":
      add("emergency-freeze", "critical", "Vault frozen", `Outgoing transfers and contract calls are blocked until ${new Date(Number(a.until) * 1000).toISOString()}. Configuration changes still work. If this is not expected, check with the signers before lifting it.`);
      break;
    case "Unfrozen":
      add("emergency-freeze", "high", "Freeze lifted", "The emergency freeze was lifted by an approved proposal.");
      break;
    case "FreezeConfigured": {
      const c = a.config as { enabled?: boolean } | unknown[] | undefined;
      const enabled = Array.isArray(c) ? Boolean(c[0]) : Boolean(c?.enabled);
      add("policy-change", enabled ? "warning" : "high", enabled ? "Emergency freeze settings changed" : "Emergency freeze turned off", enabled ? "The vault's emergency freeze settings changed." : "The vault can no longer be frozen by its signers.");
      break;
    }

    // 4. Large transfers and 5. new contract interactions
    case "ProposalCreated":
    case "ProposalExecuted": {
      const calls = store.all<{ target: string; value: string; data: string }>("SELECT target, value, data FROM calls WHERE vault = ? AND proposal_id = ? ORDER BY idx", event.vault, event.proposalId ?? -1);
      let native = 0n;
      const tokens = new Map<string, bigint>();
      for (const c of calls) {
        if (c.target.toLowerCase() === event.vault.toLowerCase()) continue;
        native += BigInt(c.value);
        const sel = c.data.slice(0, 10).toLowerCase();
        const amt = sel === TRANSFER || sel === APPROVE ? word(c.data, 1) : sel === TRANSFER_FROM ? word(c.data, 2) : null;
        if (amt !== null) tokens.set(c.target.toLowerCase(), (tokens.get(c.target.toLowerCase()) ?? 0n) + amt);
      }
      const executed = event.name === "ProposalExecuted";
      const parts: string[] = [];
      if (native >= cfg.largeNative && native > 0n) parts.push(`${amount(native)} LITHO`);
      for (const [token, amt] of tokens) {
        const limit = cfg.largeTokens[token];
        if (limit !== undefined && amt >= limit) parts.push(`${amt} base units of ${short(token)}`);
      }
      if (parts.length) {
        add("large-transfer", executed ? "high" : "warning", executed ? "Large transfer executed" : "Large transfer proposed", `Proposal #${event.proposalId} ${executed ? "moved" : "would move"} ${parts.join(", ")}.`);
      }
      if (executed) {
        const earlier = new Set(
          store
            .all<{ target: string }>(
              "SELECT DISTINCT c.target FROM calls c JOIN proposals p ON p.vault = c.vault AND p.id = c.proposal_id WHERE c.vault = ? AND p.status = 'executed' AND p.id <> ? AND p.executed_block <= ?",
              event.vault,
              event.proposalId ?? -1,
              event.block,
            )
            .map((r) => r.target.toLowerCase()),
        );
        const fresh = [...new Set(calls.filter((c) => c.data !== "0x" && c.target.toLowerCase() !== event.vault.toLowerCase()).map((c) => c.target))].filter(
          (t) => !earlier.has(t.toLowerCase()),
        );
        if (fresh.length) add("new-contract", "warning", "New contract interaction", `Proposal #${event.proposalId} called ${fresh.map(short).join(", ")} for the first time.`, ":new");
      }
      break;
    }

    // 6. High-risk proposals
    case "AIAssessmentRecorded": {
      const risk = Number(a.riskScore);
      const block = Number(a.recommendation) === 2;
      if (risk >= cfg.highRiskScore || block) {
        add("high-risk", block ? "critical" : "high", "High-risk proposal", `AI assessment for proposal #${a.proposalId}: risk ${(risk / 100).toFixed(2)}%${block ? ", recommendation BLOCK" : ""}.`);
      }
      break;
    }

    // 7. Failed execution
    case "TransactionFailed": {
      const method = String(a.method);
      const isExecution = method === "execute" || method === "executeWithSignatures";
      add("failed-execution", isExecution ? "high" : "warning", isExecution ? "Execution failed" : "Vault transaction failed", `${short(a.sender)} called ${method}${event.proposalId !== null ? ` for proposal #${event.proposalId}` : ""} and it reverted.`);
      break;
    }

    // 8. Unusual approval activity
    case "ApprovalAdded": {
      const signer = String(a.signer);
      const recent = store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM events WHERE name = 'ApprovalAdded' AND json_extract(args, '$.signer') = ? AND timestamp > ? AND seq <= ?",
        signer,
        event.timestamp - cfg.approvalWindowSeconds,
        event.seq,
      )!.n;
      if (recent === cfg.maxApprovalsPerWindow + 1) {
        add("unusual-approval", "warning", "Unusual approval volume", `${short(signer)} approved ${recent} proposals within ${cfg.approvalWindowSeconds / 60} minutes.`, `:burst:${signer}`);
      }
      const proposal = store.get<{ created_block: number; proposer: string }>("SELECT created_block, proposer FROM proposals WHERE vault = ? AND id = ?", event.vault, event.proposalId ?? -1);
      const created = store.get<{ timestamp: number }>("SELECT timestamp FROM events WHERE vault = ? AND name = 'ProposalCreated' AND proposal_id = ?", event.vault, event.proposalId ?? -1);
      const touchesConfig = store.get("SELECT 1 FROM calls WHERE vault = ? AND proposal_id = ? AND lower(target) = lower(vault) LIMIT 1", event.vault, event.proposalId ?? -1);
      if (proposal && created && touchesConfig && proposal.proposer.toLowerCase() !== signer.toLowerCase() && event.timestamp - created.timestamp < cfg.fastApprovalSeconds) {
        add("unusual-approval", "warning", "Configuration change approved very quickly", `${short(signer)} approved configuration proposal #${event.proposalId} ${event.timestamp - created.timestamp}s after it was proposed.`, ":fast");
      }
      break;
    }

    // 9. Agent activity
    case "AgentActivity":
      add("agent-activity", "info", "Agent approval used", `Agent ${short(a.agent)} counted toward proposal #${a.proposalId}.`);
      break;
    case "AgentPermissionSet":
    case "AgentTargetSet":
    case "AgentSelectorSet":
    case "AgentAssetLimitSet":
      add("agent-activity", "warning", "Agent permissions changed", `${event.name} for agent ${short(a.agent)}.`);
      break;
    case "AgentRevoked":
      add("agent-activity", "high", "Agent revoked", `Agent ${short(a.agent)} was revoked.`);
      break;

    // 11. Factory and account deployment anomalies
    case "AccountCreated": {
      if (a.codeOk === false) {
        add("deployment-anomaly", "critical", "Vault code does not match the audited implementation", `Vault ${short(event.vault)} was created, but its code is not a clone of the factory's implementation.`);
      }
      const creator = String(a.creator);
      const recent = store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM events WHERE name = 'AccountCreated' AND json_extract(args, '$.creator') = ? AND timestamp > ? AND seq <= ?",
        creator,
        event.timestamp - cfg.deploymentWindowSeconds,
        event.seq,
      )!.n;
      if (recent === cfg.maxDeploymentsPerWindow + 1) {
        add("deployment-anomaly", "warning", "Unusual number of vault deployments", `${short(creator)} created ${recent} vaults within ${cfg.deploymentWindowSeconds / 60} minutes.`, `:burst:${creator}`);
      }
      const signers = (a.signers as unknown[] | undefined)?.length ?? 0;
      if (Number(a.threshold) === 1 && signers >= 3) {
        add("deployment-anomaly", "info", "Weak vault configuration", `Vault ${short(event.vault)} was created with ${signers} signers but a threshold of 1.`, ":weak");
      }
      break;
    }

    default:
      // 10. Policy changes
      if (POLICY_EVENTS.has(event.name)) {
        let severity: Severity = "high";
        let detail = `${event.name}: ${JSON.stringify(a)}`;
        if ((event.name === "DefaultDelaySet" || event.name === "SelfCallDelaySet") && String(a.delay) === "0") {
          severity = "critical";
          detail = `A timelock was removed (${event.name}).`;
        } else if (event.name === "TargetAllowlistEnabled" && a.enabled === false) {
          severity = "critical";
          detail = "The target allow list was turned off: proposals can call any contract again.";
        } else if (event.name === "AIConfigSet" && Number((a.config as { mode?: unknown })?.mode) === 0) {
          severity = "critical";
          detail = "The AI transaction guard was turned off.";
        } else if (event.name === "HashApproved" && a.approved === true) {
          severity = "critical";
          detail = `The vault signed hash ${String(a.hash)} (EIP-1271). Any contract checking the vault's signature will accept it.`;
        }
        add("policy-change", severity, "Policy changed", detail);
      }
      break;
  }
  return out;
}
