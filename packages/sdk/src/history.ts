import { getAddress, isAddress, zeroPadValue, type Interface, type Log, type Provider } from "ethers";
import { accountInterface, aiGuardInterface, freezeGuardInterface, recoveryGuardInterface } from "./abi";
import { formatAmount, shortAddress } from "./format";
import type { Address, Hex } from "./types";

export interface VaultEvent {
  /**
   * Where the event came from. A chain scan produces the first four, because those are the
   * contracts it reads logs from. The indexer produces two more that have no log of their own on
   * the vault: "factory", the AccountCreated that made it, and "tx", a transaction sent to the
   * vault that reverted - which emits nothing at all, and so is found by reading receipts.
   *
   * They were missing here, and a cast in useHistory let them through anyway: the History screen
   * showed a row reading "TransactionFailed" because describeEvent had nothing for a name it had
   * never been told about. Only builds with an indexer ever saw it.
   */
  source: "vault" | "ai-guard" | "recovery-guard" | "freeze-guard" | "factory" | "tx";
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

export interface GuardAddresses {
  aiGuard: Address;
  recoveryGuard: Address;
  /** Emergency freeze guard. Absent on pre-freeze deployments. */
  freezeGuard?: Address;
}

/**
 * Blocks per `eth_getLogs` request.
 *
 * Nodes cap the range they will scan in one request - Lithosphere's public endpoint refuses more
 * than 10,000 blocks - and within that cap the time a request takes grows with the width, at
 * roughly 0.36ms per block scanned plus about 450ms of fixed cost. So a wider window is cheaper
 * per block, and 10,000 is both the cap and the best value per round trip.
 */
export const LOG_WINDOW = 10_000;

/**
 * How many blocks a screen scans before it stops and reports that there is more.
 *
 * Scanning is paid per block looked at, not per event found: a 10,000-block window on the endpoint
 * above costs about four seconds whether it holds thirteen events or none. The range from the
 * factory's deployment to the head was already 776,000 blocks after eleven days, which is minutes
 * of scanning per screen and grows every day - so an unbounded scan is not a slow screen, it is a
 * screen that never finishes, and that is what this was doing.
 *
 * The indexer is what answers a full history quickly (`useHistory` asks it first). This budget is
 * what the chain fallback spends before handing the decision back to the person, who can ask for
 * more.
 */
export const HISTORY_BUDGET = LOG_WINDOW;

/** One page of a vault's history, newest first. */
export interface HistoryPage {
  events: VaultEvent[];
  /** The oldest block looked at. */
  scannedFrom: number;
  /** The newest block looked at. */
  scannedTo: number;
  /**
   * Blocks older than `scannedFrom` were not looked at, so there may be more. False means this is
   * the whole history: the scan either reached the vault's own `AccountInitialized` or reached the
   * floor it was given.
   */
  more: boolean;
}

/** The vault's first event. Seeing it means there is nothing older to find. */
const FIRST_EVENT = "AccountInitialized";

/**
 * The logs of one block range, as two requests rather than four.
 *
 * The vault's own events carry no account topic and the guards' do, so they cannot share a filter
 * - but the three guards can: their events all index the account in topic 1, and a log says which
 * address emitted it, so one request over all three guard addresses answers what three did. At
 * four seconds a request against a public endpoint, that is half the wait per window.
 *
 * The two are awaited together, so ethers sends them as one batch and this is one round trip. It
 * stays at two deliberately: a batch of four of these measured 10 seconds, and the gateway in
 * front of the endpoint gives up at 30.
 */
async function windowLogs(
  provider: Provider,
  vault: Address,
  guards: GuardAddresses,
  fromBlock: number,
  toBlock: number,
): Promise<{ own: Log[]; guard: Log[] }> {
  const account = zeroPadValue(getAddress(vault), 32);
  const guardAddresses = [guards.aiGuard, guards.recoveryGuard, ...(guards.freezeGuard ? [guards.freezeGuard] : [])];
  const [own, guard] = await Promise.all([
    provider.getLogs({ address: vault, fromBlock, toBlock }),
    provider.getLogs({ address: guardAddresses, topics: [null, account], fromBlock, toBlock }),
  ]);
  return { own, guard };
}

/** Which interface reads a guard log, by the address that emitted it. */
function guardReaders(guards: GuardAddresses): Map<string, [VaultEvent["source"], Interface]> {
  const readers = new Map<string, [VaultEvent["source"], Interface]>();
  readers.set(guards.aiGuard.toLowerCase(), ["ai-guard", aiGuardInterface]);
  readers.set(guards.recoveryGuard.toLowerCase(), ["recovery-guard", recoveryGuardInterface]);
  if (guards.freezeGuard) readers.set(guards.freezeGuard.toLowerCase(), ["freeze-guard", freezeGuardInterface]);
  return readers;
}

function decode(source: VaultEvent["source"], iface: Interface, log: Log, into: VaultEvent[]) {
  try {
    const parsed = toArgs(iface, log);
    if (!parsed) return;
    const id = parsed.args.proposalId ?? parsed.args.requestId;
    into.push({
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
}

const newestFirst = (a: VaultEvent, b: VaultEvent) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex;

/**
 * A vault's history from the chain, newest first, scanning backwards from `toBlock` and stopping
 * at whichever comes first: the vault's own creation event, `fromBlock`, or `maxBlocks` scanned.
 *
 * Backwards, because the newest events are what a screen shows first, and because stopping early
 * is only worth anything if what you already have is the part that was asked for. `more` says
 * plainly whether blocks were left unscanned, so a screen can say so rather than present a
 * partial history as the whole one.
 */
export async function vaultHistoryPage(
  provider: Provider,
  vault: Address,
  guards: GuardAddresses,
  options: { toBlock: number; fromBlock?: number; maxBlocks?: number; chunk?: number },
): Promise<HistoryPage> {
  const floor = Math.max(0, options.fromBlock ?? 0);
  const chunk = Math.max(1, options.chunk ?? LOG_WINDOW);
  const budget = Math.max(1, options.maxBlocks ?? Number.MAX_SAFE_INTEGER);
  const readers = guardReaders(guards);
  const events: VaultEvent[] = [];
  let scanned = 0;
  let cursor = options.toBlock;
  let complete = false;
  while (cursor >= floor && scanned < budget) {
    const width = Math.min(chunk, budget - scanned, cursor - floor + 1);
    const from = cursor - width + 1;
    const before = events.length;
    const { own, guard } = await windowLogs(provider, vault, guards, from, cursor);
    for (const log of own) decode("vault", accountInterface, log, events);
    for (const log of guard) {
      const reader = readers.get(log.address.toLowerCase());
      if (reader) decode(reader[0], reader[1], log, events);
    }
    scanned += width;
    cursor = from - 1;
    // A vault cannot have emitted anything before it was initialized, so this is the end of the
    // history rather than merely the end of the budget. Only this window's events are checked, so
    // a long history does not re-scan everything found so far once per window.
    if (events.slice(before).some((e) => e.name === FIRST_EVENT)) {
      complete = true;
      break;
    }
  }
  return {
    events: events.sort(newestFirst),
    scannedFrom: Math.max(floor, cursor + 1),
    scannedTo: options.toBlock,
    more: !complete && cursor >= floor,
  };
}

/**
 * Every event of a vault between `fromBlock` and `toBlock`, newest first.
 *
 * Exhaustive, and priced accordingly: use it where completeness is the point and the range is
 * known to be small (`readPolicyLists` rebuilds the allow and deny lists from it, where a missed
 * event is a wrong answer and not merely a short list). Screens use `vaultHistoryPage`.
 */
export async function vaultHistory(
  provider: Provider,
  vault: Address,
  guards: GuardAddresses,
  options: { fromBlock: number; toBlock?: number; chunk?: number },
): Promise<VaultEvent[]> {
  const toBlock = options.toBlock ?? (await provider.getBlockNumber());
  const page = await vaultHistoryPage(provider, vault, guards, {
    toBlock,
    fromBlock: options.fromBlock,
    chunk: options.chunk ?? LOG_WINDOW,
  });
  return page.events;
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

/**
 * The method of a transaction that failed: a function name when the ABI matched it, and otherwise
 * the raw 4-byte selector the indexer fell back to (or "0x", for a plain transfer with no data).
 * A selector tells a reader nothing, so it is not worth putting on screen.
 */
function failedCall(value: unknown): string {
  const text = String(value ?? "").trim();
  return !text || /^0x[0-9a-fA-F]*$/.test(text) ? "A transaction" : `${text}()`;
}

const DESCRIPTIONS: Record<string, (a: Record<string, unknown>, ad: (v: unknown) => string) => string> = {
  AccountInitialized: (a) => `Vault created with threshold ${a.threshold}`,
  // The factory's own event, which only the indexer reports. It pairs with AccountInitialized
  // above: that one carries the threshold the vault started with, this one carries who made it.
  AccountCreated: (a, ad) => `Vault created by ${ad(a.creator)}`,
  // No log exists for this one: a reverted transaction emits nothing, so the indexer finds it by
  // reading receipts. Worth showing, because to someone watching a vault a transaction that
  // failed and one that was never sent look identical.
  TransactionFailed: (a, ad) => `${failedCall(a.method)} from ${ad(a.sender)} failed`,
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
  // `new Date(NaN).toISOString()` throws rather than returning anything, and describeEvent runs
  // inside the render of every history row - so one malformed `until` from an indexer would take
  // down the whole History screen instead of spoiling one line of it.
  Frozen: (a) => {
    const seconds = Number(a.until);
    if (!Number.isFinite(seconds) || seconds <= 0) return "Vault frozen";
    return `Vault frozen until ${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  },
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
  // TransactionFailed sits here because the methods it reports are overwhelmingly execute,
  // approve, revoke and cancel, and because "my transaction did not go through" is a question
  // people take to the proposals filter. Outside a group it would appear only under "All".
  proposals: ["ProposalCreated", "ApprovalAdded", "ApprovalRevoked", "ProposalExecuted", "ProposalCancelled", "HashApproved", "TransactionFailed"],
  signers: ["AccountInitialized", "AccountCreated", "SignerAdded", "SignerRemoved", "SignerReplaced", "ThresholdChanged", "MinHumanApprovalsChanged"],
  policy: ["DefaultDelaySet", "SelfCallDelaySet", "AssetLimitSet", "TargetAllowlistEnabled", "TargetAllowedSet", "TargetDeniedSet", "ConfigurationChanged"],
  recovery: ["RecoveryConfigured", "RecoveryProposed", "RecoveryApproved", "RecoveryCancelled", "RecoveryExecuted", "FreezeConfigured", "FreezeVoted", "Frozen", "Unfrozen"],
  agents: ["AgentPermissionSet", "AgentTargetSet", "AgentSelectorSet", "AgentAssetLimitSet", "AgentRevoked", "AgentActivity", "AIConfigSet", "AIAssessmentRecorded"],
} as const satisfies Record<string, readonly string[]>;
