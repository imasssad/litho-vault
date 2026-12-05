import { AbiCoder, Interface, formatUnits } from "ethers";
import { accountInterface, aiGuardInterface, factoryInterface, freezeGuardInterface, recoveryGuardInterface } from "./abi";
import { formatTimestamp } from "./format";

const coder = AbiCoder.defaultAbiCoder();

export interface DecodedError {
  name: string;
  args: unknown[];
  message: string;
}

/** Plain-language explanations of the contracts' custom errors. */
/**
 * The vault refused the sending account for that action: not a signer, an agent without that
 * right, or someone other than a proposal's own proposer cancelling it. Stated neutrally because
 * it describes whoever sent the call — it is also how an approval signature collected from a
 * guardian or an unauthorized agent is explained, where the reader is not that account. The app
 * turns it into advice when it is the user's own transaction that was refused (useTransaction).
 */
export const NOT_AUTHORIZED = "This account is not allowed to do that on this vault";

const MESSAGES: Record<string, (args: unknown[]) => string> = {
  AlreadyInitialized: () => "This vault is already initialized",
  OnlySelf: () => "This setting can only be changed by a proposal the vault approves and executes",
  Reentrancy: () => "The vault refused a nested call while another action was running",
  NotAuthorized: () => NOT_AUTHORIZED,
  InvalidSigner: ([a]) => `Invalid signer ${String(a)}`,
  DuplicateSigner: ([a]) => `${String(a)} is already a signer`,
  TooManySigners: () => "A vault can have at most 50 signers",
  InvalidThreshold: () =>
    "Invalid threshold: it must be at least 1, at most the number of human signers, and not below the human minimum",
  InvalidCalls: () => "Invalid call list (empty, more than 64 calls, or a call to a forbidden target)",
  InvalidValidity: () => "The expiry is earlier than the earliest execution time",
  ProposalNotFound: () => "Proposal not found",
  NotPending: () => "The proposal was already executed or cancelled",
  StaleProposal: () => "The vault's configuration changed after this proposal was created, so it can no longer be used",
  ProposalExpired: () => "The proposal has expired",
  TimelockActive: ([t]) => `The timelock is still running until ${formatTimestamp(t as bigint)}`,
  AlreadyApproved: () => "Already approved",
  NotApproved: () => "You have not approved this proposal",
  NotReady: () => "Not enough approvals yet",
  CallFailed: ([i, reason]) => `Call #${Number(i) + 1} failed${nested(reason)}`,
  AIAssessmentRequired: () => "A valid AI assessment is required before execution",
  AIRiskTooHigh: () => "The AI assessment's risk is above the vault's limit",
  InvalidRecoveryConfig: () => "Invalid recovery settings",
  InvalidSignature: ([a]) => `Invalid signature from ${String(a)}`,
  UnsortedSignatures: () => "Signatures must be sorted by signer address without duplicates",
  InvalidDelay: () => "Delays cannot exceed 30 days",
  InvalidTarget: ([a]) => `Invalid target ${String(a)}`,
  TargetDenied: ([a]) => `${String(a)} is on the vault's deny list`,
  TargetNotAllowed: ([a]) => `${String(a)} is not on the vault's allow list`,
  TxLimitExceeded: ([asset, amount, limit]) =>
    `Amount ${fmt(amount, asset)} of ${assetName(asset)} exceeds the per-transaction limit of ${fmt(limit, asset)}`,
  TooManyLimitedAssets: () => "At most 16 tokens can have limits",
  BudgetExceeded: ([asset, spent, limit]) =>
    `Daily budget for ${assetName(asset)} exceeded (already spent ${fmt(spent, asset)} of ${fmt(limit, asset)} today)`,
  UndeclaredOutflow: ([asset, declared, actual]) =>
    `${assetName(asset)} left the vault beyond what the calls declare (${fmt(actual, asset)} vs ${fmt(declared, asset)})`,
  NotAgent: ([a]) => `${String(a)} is not an agent signer`,
  AgentNotAuthorized: ([a]) => `Agent ${String(a)} is not authorized for this`,
  AgentCannotCallSelf: () => "Agents cannot change the vault's configuration",
  AgentTargetNotAllowed: ([a, t]) => `Agent ${String(a)} may not call ${String(t)}`,
  AgentSelectorNotAllowed: ([a, s]) => `Agent ${String(a)} may not call function ${String(s)}`,
  AgentLimitExceeded: ([a, asset, amount, limit]) =>
    `Agent ${String(a)} limit for ${assetName(asset)} exceeded (${fmt(amount, asset)} > ${fmt(limit, asset)})`,
  AIDisabled: () => "AI assessments are turned off for this vault",
  InvalidAIConfig: () => "Invalid AI settings",
  ProposalNotOpen: () => "The proposal is not open",
  InvalidAssessment: () => "Invalid AI assessment",
  AssessmentExpired: () => "The AI assessment has expired",
  StaleAssessment: () => "A newer AI assessment is already recorded",
  InvalidAttesterSignature: () => "The AI assessment is not signed by the vault's attester",
  RecoveryDisabled: () => "Recovery is not enabled for this vault",
  AccountFrozen: () => "The vault is frozen: only configuration changes can run until the freeze ends or is lifted",
  FreezeDisabled: () => "The emergency freeze is not enabled for this vault",
  InvalidFreezeConfig: () => "Invalid freeze settings (1 hour to 7 days; cooldown at most 30 days)",
  AlreadyFrozen: () => "The vault is already frozen",
  FreezeCooldown: () => "You helped freeze this vault recently; you can vote again after the cooldown",
  NotHumanSigner: () => "Only the vault's human signers can vote to freeze it",
  AlreadyVoted: () => "You already voted to freeze this vault (a vote counts for 24 hours)",
  NotGuardian: () => "Only recovery guardians can do this",
  InvalidRecoveryTarget: ([a]) => `${String(a)} cannot be recovered or used as a replacement`,
  RecoveryNotFound: () => "Recovery request not found",
  RecoveryNotOpen: () => "The recovery request is closed, expired or stale",
  RecoveryNotReady: () => "The recovery request is not ready (delay or guardian approvals)",
  InvalidImplementation: () => "Invalid implementation",
  FailedDeployment: () => "Account deployment failed (the address may already be used)",
  ERC1167FailedCreateClone: () => "Account deployment failed (the address may already be used)",
};

const interfaces: Interface[] = [accountInterface, aiGuardInterface, recoveryGuardInterface, freezeGuardInterface, factoryInterface];

function isNative(asset: unknown) {
  return String(asset) === "0x0000000000000000000000000000000000000000";
}

/** LITHO amounts in LITHO; token amounts in base units, since the token's decimals are not known here. */
function fmt(v: unknown, asset: unknown) {
  try {
    const amount = BigInt(v as bigint);
    return isNative(asset) ? formatUnits(amount, 18) : `${amount} base units`;
  } catch {
    return String(v);
  }
}

function assetName(asset: unknown) {
  return isNative(asset) ? "LITHO" : `token ${String(asset)}`;
}

function nested(reason: unknown) {
  if (typeof reason !== "string" || reason === "0x") return "";
  const inner = decodeError(reason);
  return inner ? `: ${inner.message}` : "";
}

/** Decodes revert data from the vault, its guards, Error(string) or Panic(uint256). */
export function decodeError(data: string | null | undefined): DecodedError | null {
  if (!data || data === "0x" || data.length < 10) return null;
  const selector = data.slice(0, 10).toLowerCase();
  if (selector === "0x08c379a0") {
    try {
      const [reason] = coder.decode(["string"], `0x${data.slice(10)}`);
      return { name: "Error", args: [reason], message: String(reason) };
    } catch {
      return null;
    }
  }
  if (selector === "0x4e487b71") {
    try {
      const [code] = coder.decode(["uint256"], `0x${data.slice(10)}`);
      return { name: "Panic", args: [code], message: `Panic 0x${BigInt(code).toString(16)} (arithmetic or assertion failure)` };
    } catch {
      return null;
    }
  }
  for (const iface of interfaces) {
    try {
      const parsed = iface.parseError(data);
      if (parsed) {
        const args = [...parsed.args];
        const describe = MESSAGES[parsed.name];
        return { name: parsed.name, args, message: describe ? describe(args) : parsed.name };
      }
    } catch {
      // try the next interface
    }
  }
  return { name: "Unknown", args: [], message: `Reverted with unknown error ${selector}` };
}

/**
 * The wallet's own error inside an ethers error. ethers reports any wallet error it does not
 * recognise as "could not coalesce error" and keeps the wallet's code and message in `error`.
 */
function walletErrorOf(error: unknown): { code?: unknown; message?: unknown; data?: unknown } | null {
  const e = error as { code?: unknown; error?: unknown; info?: { error?: unknown } };
  const inner = (e?.code === "UNKNOWN_ERROR" ? e.error : undefined) ?? e?.info?.error;
  return inner && typeof inner === "object" ? (inner as { code?: unknown; message?: unknown; data?: unknown }) : null;
}

/** Extracts revert data from an ethers error, if any. */
export function revertDataOf(error: unknown): string | null {
  const e = error as { data?: unknown; message?: unknown; info?: { error?: { data?: unknown } }; error?: { data?: unknown } };
  const candidates = [e?.data, e?.info?.error?.data, e?.error?.data];
  for (const c of candidates) {
    if (typeof c === "string" && c.startsWith("0x")) return c;
    if (c && typeof c === "object" && typeof (c as { data?: unknown }).data === "string") return (c as { data: string }).data;
  }
  // A wallet that estimated or sent the transaction itself may pass on only ethers' message,
  // which quotes the revert data: … (action="estimateGas", data="0x…", …).
  for (const text of [walletErrorOf(error)?.message, e?.message]) {
    const quoted = typeof text === "string" ? /data="(0x[0-9a-fA-F]{8,})"/.exec(text) : null;
    if (quoted) return quoted[1]!;
  }
  return null;
}

/** A message for users from any error thrown by a wallet, the RPC or the contracts. */
/**
 * Whether a failed read is the chain's ANSWER, or a failure to reach the chain at all.
 *
 * A revert, or a return the ABI cannot decode (which is what an address with no code gives back),
 * is an answer: the node ran the call and this is the result. A timeout, a refused or dropped
 * connection, a rate limit or a gateway error is not an answer about anything.
 *
 * The difference matters because a predicate that returns `false` for the second kind states a
 * fact about the chain that nobody established — and the app then prints that invented fact to a
 * user as if it had been checked.
 */
export function isChainAnswer(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === "CALL_EXCEPTION" || code === "BAD_DATA";
}

export function describeError(error: unknown): string {
  const decoded = decodeError(revertDataOf(error));
  if (decoded) return decoded.message;
  const e = error as { code?: unknown; shortMessage?: string; message?: string; info?: { error?: { code?: number } } };
  const wallet = walletErrorOf(error);
  if (e?.code === "ACTION_REJECTED" || e?.code === 4001 || e?.info?.error?.code === 4001 || wallet?.code === 4001) return "Request rejected in the wallet";
  if (e?.code === "UNKNOWN_ERROR" && typeof wallet?.message === "string" && wallet.message.trim()) return wallet.message.trim().slice(0, 300);
  return e?.shortMessage ?? e?.message ?? String(error);
}
