import {
  AIBlock,
  ProposalState,
  formatDuration,
  type ProposalDetails,
} from "@litho-vault/sdk";

export interface Readiness {
  ready: boolean;
  /** Plain-language reasons the proposal cannot be executed yet (empty when ready). */
  reasons: string[];
  /** Seconds until the timelock ends (0 when it has ended). */
  timelockRemaining: bigint;
}

export function explainReadiness(details: ProposalDetails, now: bigint): Readiness {
  const reasons: string[] = [];
  const s = details.status;
  const p = details.proposal;
  const timelockRemaining = p.executableAt > now ? p.executableAt - now : 0n;
  switch (details.state) {
    case ProposalState.EXECUTED:
      return { ready: false, reasons: ["Already executed"], timelockRemaining: 0n };
    case ProposalState.CANCELLED:
      return { ready: false, reasons: ["Cancelled"], timelockRemaining: 0n };
    case ProposalState.STALE:
      return { ready: false, reasons: ["The vault's configuration changed after this was proposed; propose it again"], timelockRemaining: 0n };
    case ProposalState.EXPIRED:
      return { ready: false, reasons: ["Expired"], timelockRemaining: 0n };
    default:
      break;
  }
  const total = s.humanApprovals + s.agentApprovals;
  if (total < s.requiredApprovals) {
    const missing = s.requiredApprovals - total;
    reasons.push(`Needs ${missing} more approval${missing === 1n ? "" : "s"} (${total} of ${s.requiredApprovals})`);
  }
  if (s.humanApprovals < s.requiredHumanApprovals) {
    const missing = s.requiredHumanApprovals - s.humanApprovals;
    reasons.push(`Needs ${missing} more human approval${missing === 1n ? "" : "s"}`);
  }
  if (s.aiBlock === AIBlock.MISSING) reasons.push("Needs a valid AI assessment (or unanimous human approval if the vault allows override)");
  if (s.aiBlock === AIBlock.TOO_RISKY) reasons.push("The AI assessment's risk is above the vault's limit");
  if (timelockRemaining > 0n) reasons.push(`Timelock: executable in ${formatDuration(timelockRemaining)}`);
  return { ready: details.state === ProposalState.READY, reasons, timelockRemaining };
}
