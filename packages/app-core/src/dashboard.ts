import type { Provider } from "ethers";
import { LithoVault, ProposalState, SignerType, type ProposalDetails } from "@litho-vault/sdk";
import type { SavedVault } from "./persisted";

/** One vault on the dashboard. */
export interface VaultSummary {
  address: string;
  name: string;
  balance: bigint;
  threshold: bigint;
  humans: bigint;
  /** Open proposals (pending, queued or ready). */
  open: number;
  /** Open proposals ready to execute now. */
  ready: number;
  frozen: boolean;
  /** The connected account's role in this vault. */
  role: "signer" | "agent" | "guardian" | "watcher";
  /** Proposals still waiting for the connected account's approval. */
  waiting: { id: bigint; createdAt: bigint; approvals: bigint; required: bigint }[];
  /** Set when the vault could not be read (the rest of the dashboard still loads). */
  error: string | null;
}

export interface Dashboard {
  vaults: VaultSummary[];
  totalBalance: bigint;
  /** Every proposal across all vaults waiting for the connected account, newest first. */
  waiting: (VaultSummary["waiting"][number] & { vault: string; name: string })[];
}

/** Runs `fn` over `items` with at most `limit` in flight, keeping the input order. */
export async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function waitingFor(open: ProposalDetails[], me: string | null, role: VaultSummary["role"]): VaultSummary["waiting"] {
  if (!me || (role !== "signer" && role !== "agent")) return [];
  const lower = me.toLowerCase();
  return open
    .filter((d) => d.state === ProposalState.PENDING && !d.approvals.some((a) => a.approved && a.signer.toLowerCase() === lower))
    .map((d) => ({ id: d.proposal.id, createdAt: d.proposal.createdAt, approvals: d.status.humanApprovals + d.status.agentApprovals, required: d.status.requiredApprovals }));
}

/**
 * The `LithoVault` used for a given provider and address, reused across reads.
 *
 * A vault instance caches what cannot change without the configuration epoch changing: the three
 * guard addresses (two sequential round trips to discover, since the freeze guard is reachable
 * only through the AI guard) and the nineteen `selfCallDelay` answers. A fresh instance throws all
 * of that away, and this screen polls every 30 seconds - so it was paying the cold price, per
 * vault, forever. Keyed by provider so a changed chain or endpoint starts clean, and weakly so the
 * entries go when the provider does.
 */
const instances = new WeakMap<Provider, Map<string, LithoVault>>();

function vaultFor(provider: Provider, address: string): LithoVault {
  let byAddress = instances.get(provider);
  if (!byAddress) {
    byAddress = new Map();
    instances.set(provider, byAddress);
  }
  const key = address.toLowerCase();
  let vault = byAddress.get(key);
  if (!vault) {
    vault = new LithoVault(address, { provider });
    byAddress.set(key, vault);
  }
  return vault;
}

/** Reads one vault for the dashboard. Never throws: a failure is reported in `error`. */
export async function summarizeVault(provider: Provider, saved: SavedVault, me: string | null): Promise<VaultSummary> {
  const base: VaultSummary = { address: saved.address, name: saved.name, balance: 0n, threshold: 0n, humans: 0n, open: 0, ready: 0, frozen: false, role: "watcher", waiting: [], error: null };
  try {
    const vault = vaultFor(provider, saved.address);
    const [snapshot, open] = await Promise.all([vault.snapshot(), vault.openProposals({ maxScan: 100 })]);
    const mine = me ? snapshot.signers.find((s) => s.address.toLowerCase() === me.toLowerCase()) : undefined;
    const role: VaultSummary["role"] = !mine ? "watcher" : mine.type === SignerType.AGENT ? "agent" : mine.type === SignerType.RECOVERY ? "guardian" : "signer";
    return {
      ...base,
      balance: snapshot.balance,
      threshold: snapshot.threshold,
      humans: snapshot.counts.humans,
      open: open.length,
      ready: open.filter((d) => d.state === ProposalState.READY).length,
      frozen: snapshot.freeze.frozen,
      role,
      waiting: waitingFor(open, me, role),
    };
  } catch (e) {
    return { ...base, error: (e as Error).message?.slice(0, 160) || "Could not read this vault" };
  }
}

/** The dashboard across all saved vaults on one chain. */
export async function loadDashboard(provider: Provider, vaults: SavedVault[], me: string | null): Promise<Dashboard> {
  const summaries = await mapLimited(vaults, 4, (v) => summarizeVault(provider, v, me));
  return {
    vaults: summaries,
    totalBalance: summaries.reduce((sum, v) => sum + v.balance, 0n),
    waiting: summaries
      .flatMap((v) => v.waiting.map((w) => ({ ...w, vault: v.address, name: v.name })))
      .sort((a, b) => (a.createdAt === b.createdAt ? 0 : a.createdAt > b.createdAt ? -1 : 1)),
  };
}
