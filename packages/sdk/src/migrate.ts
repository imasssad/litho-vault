import { Contract, formatEther, getAddress, hexlify, randomBytes, type Provider } from "ethers";
import { ERC1155_ABI, ERC20_ABI, ERC721_ABI, accountInterface } from "./abi";
import { displayAccount } from "./address";
import { ADMIN_SELECTORS, DELAYABLE_FUNCTIONS, adminCalls, callBuilders, type AdminFunction } from "./calls";
import { AIMode, MAX_CALLS, NATIVE_ASSET, SIGNER_TYPE_LABEL, SignerType } from "./constants";
import { PUBLISHED_DEPLOYMENTS, type PublishedDeployment } from "./generated/deployments";
import type { VaultFactory } from "./factory";
import { freezeCalls } from "./freeze";
import { formatDuration } from "./format";
import { vaultHistory } from "./history";
import { delayForCalls } from "./policy";
import type { Address, AssetLimit, Call, CreateVaultConfig, Hex, VaultSnapshot } from "./types";
import type { LithoVault } from "./vault";

/**
 * Moving a vault to a future contract version (additional scope #13).
 *
 * Vaults are immutable clones: a new version means a new factory and a new vault. Migration is
 * therefore done with ordinary proposals the signers review and approve, never with an admin key:
 *   1. prepare the old vault (only if its policies would block the move),
 *   2. create the new vault with the same signers, threshold and minimum human approvals,
 *   3. copy every setting to the new vault in one proposal there,
 *   4. move every asset in one proposal on the old vault,
 *   5. optionally retire the old vault.
 * `verifyMigration` then compares the two vaults setting by setting.
 */

export interface MigrationAssets {
  /** ERC-20 / LEP100 tokens: the whole balance moves. */
  tokens?: readonly string[];
  /** ERC-721 tokens the vault owns. */
  nfts?: readonly { token: string; tokenId: bigint }[];
  /** ERC-1155 token IDs: the whole balance moves. */
  multiTokens?: readonly { token: string; id: bigint }[];
}

export interface MigrationOptions {
  /** The new version's factory and the account that will create the new vault. */
  factory: VaultFactory;
  creator: string;
  salt?: Hex;
  assets?: MigrationAssets;
  /** First block to read policy events from (the old factory's deployment block). */
  fromBlock?: number;
}

export interface MigrationBalance {
  asset: Address;
  kind: "native" | "erc20" | "erc721" | "erc1155";
  amount: bigint;
  tokenId?: bigint;
}

export interface MigrationStep {
  title: string;
  /** The vault that proposes, approves and executes these calls. */
  vault: Address;
  calls: Call[];
  /** Timelock the step waits once approved, under the vault's current rules. */
  delay: bigint;
  optional?: boolean;
}

export interface MigrationPlan {
  source: Address;
  /** The new vault's address (CREATE2), known before it exists. */
  target: Address;
  chainId: bigint;
  /** Block the plan was read at: balances move as of then, so re-plan right before proposing. */
  block: number;
  create: CreateVaultConfig;
  /** Proposals in order: prepare (if needed), copy settings, move assets, retire (optional). */
  steps: MigrationStep[];
  balances: MigrationBalance[];
  /** Must be resolved before funds move. */
  blockers: string[];
  /** Things to check or do by hand. */
  notes: string[];
  /** The old vault's settings when planned: what the new vault must end up with. */
  settings: { snapshot: VaultSnapshot; lists: PolicyLists };
}

/** Policy entries kept in mappings: rebuilt from events, then confirmed against contract state. */
export interface PolicyLists {
  allowedTargets: Address[];
  deniedTargets: Address[];
  agentTargets: Record<Address, Address[]>;
  agentSelectors: Record<Address, Hex[]>;
  agentAssetLimits: Record<Address, { asset: Address; limit: AssetLimit }[]>;
}

const lower = (a: string) => a.toLowerCase();
const isZeroLimit = (l: AssetLimit) => l.maxPerTx === 0n && l.maxPerDay === 0n;

export async function readPolicyLists(vault: LithoVault, snapshot: VaultSnapshot, provider: Provider, fromBlock = 0): Promise<PolicyLists> {
  const events = await vaultHistory(provider, snapshot.address, snapshot, { fromBlock, toBlock: snapshot.blockNumber });
  const allowed = new Set<string>();
  const denied = new Set<string>();
  const agentTargets = new Map<string, Set<string>>();
  const agentSelectors = new Map<string, Set<string>>();
  const agentAssets = new Map<string, Set<string>>();
  const entry = <T>(m: Map<string, Set<T>>, k: string) => m.get(k) ?? m.set(k, new Set()).get(k)!;
  for (const e of events.filter((x) => x.source === "vault")) {
    const a = e.args;
    if (e.name === "TargetAllowedSet") allowed.add(getAddress(String(a.target)));
    if (e.name === "TargetDeniedSet") denied.add(getAddress(String(a.target)));
    if (e.name === "AgentTargetSet") entry(agentTargets, getAddress(String(a.agent))).add(getAddress(String(a.target)));
    if (e.name === "AgentSelectorSet") entry(agentSelectors, getAddress(String(a.agent))).add(String(a.selector).toLowerCase());
    if (e.name === "AgentAssetLimitSet") entry(agentAssets, getAddress(String(a.agent))).add(getAddress(String(a.asset)));
  }
  // Every address ever set is a candidate; the current contract state decides.
  const keep = async <T>(items: Iterable<T>, test: (item: T) => Promise<boolean>) => {
    const list = [...items];
    const flags = await Promise.all(list.map(test));
    return list.filter((_, i) => flags[i]);
  };
  const agents = snapshot.agents.map((x) => x.address);
  const lists: PolicyLists = {
    allowedTargets: (await keep(allowed, (t) => vault.targetAllowed(t))) as Address[],
    deniedTargets: (await keep(denied, (t) => vault.targetDenied(t))) as Address[],
    agentTargets: {},
    agentSelectors: {},
    agentAssetLimits: {},
  };
  for (const agent of agents) {
    lists.agentTargets[agent] = (await keep(agentTargets.get(agent) ?? [], (t) => vault.agentTargetAllowed(agent, t))) as Address[];
    lists.agentSelectors[agent] = (await keep(agentSelectors.get(agent) ?? [], (s) => vault.agentSelectorAllowed(agent, s))) as Hex[];
    const limits = await Promise.all([...(agentAssets.get(agent) ?? [])].map(async (asset) => ({ asset: asset as Address, limit: await vault.agentAssetLimit(agent, asset) })));
    lists.agentAssetLimits[agent] = limits.filter((l) => !isZeroLimit(l.limit));
  }
  return lists;
}

/** Calls, run by the new vault, that give it the old vault's settings (signers come from creation). */
export function settingsCalls(snapshot: VaultSnapshot, lists: PolicyLists, newVault: string, newFreezeGuard: string | null): Call[] {
  const admin = adminCalls(newVault);
  const calls: Call[] = [];
  // Calls to the freeze guard come first: an allow list switched on later in the batch cannot refuse them.
  if (snapshot.freeze.config.enabled && newFreezeGuard) calls.push(freezeCalls(newVault, newFreezeGuard).configure(snapshot.freeze.config));
  if (!isZeroLimit(snapshot.nativeLimit)) calls.push(admin.setAssetLimit(NATIVE_ASSET, snapshot.nativeLimit.maxPerTx, snapshot.nativeLimit.maxPerDay));
  for (const a of snapshot.limitedAssets) if (!isZeroLimit(a.limit)) calls.push(admin.setAssetLimit(a.asset, a.limit.maxPerTx, a.limit.maxPerDay));
  for (const t of lists.deniedTargets) calls.push(admin.setTargetDenied(t, true));
  for (const t of lists.allowedTargets) calls.push(admin.setTargetAllowed(t, true));
  if (snapshot.targetAllowlistEnabled) calls.push(admin.setTargetAllowlistEnabled(true));
  for (const agent of snapshot.agents) {
    calls.push(admin.setAgentPermission(agent.address, agent.permission));
    for (const t of lists.agentTargets[agent.address] ?? []) calls.push(admin.setAgentTarget(agent.address, t, true));
    for (const s of lists.agentSelectors[agent.address] ?? []) calls.push(admin.setAgentSelector(agent.address, s, true));
    for (const l of lists.agentAssetLimits[agent.address] ?? []) calls.push(admin.setAgentAssetLimit(agent.address, l.asset, l.limit.maxPerTx, l.limit.maxPerDay));
  }
  if (snapshot.aiConfig.mode !== AIMode.OFF) calls.push(admin.setAIConfig(snapshot.aiConfig));
  if (snapshot.recoveryConfig.enabled) calls.push(admin.configureRecovery(snapshot.recoveryConfig));
  // Timelocks last, so they apply to later proposals and not to this one.
  for (const fn of DELAYABLE_FUNCTIONS) {
    const d = snapshot.selfCallDelays[fn] ?? 0n;
    if (d > 0n) calls.push(admin.setSelfCallDelay(fn as AdminFunction, d));
  }
  if (snapshot.defaultDelay > 0n) calls.push(admin.setDefaultDelay(snapshot.defaultDelay));
  return calls;
}

async function readBalances(provider: Provider, vault: Address, native: bigint, assets: MigrationAssets): Promise<{ balances: MigrationBalance[]; notes: string[] }> {
  const balances: MigrationBalance[] = [];
  const notes: string[] = [];
  if (native > 0n) balances.push({ asset: NATIVE_ASSET as Address, kind: "native", amount: native });
  for (const t of assets.tokens ?? []) {
    const token = getAddress(t) as Address;
    const amount = BigInt(await new Contract(token, ERC20_ABI, provider).getFunction("balanceOf").staticCall(vault));
    if (amount > 0n) balances.push({ asset: token, kind: "erc20", amount });
    else notes.push(`Token ${token}: the vault holds none.`);
  }
  for (const n of assets.nfts ?? []) {
    const token = getAddress(n.token) as Address;
    const owner = await new Contract(token, ERC721_ABI, provider).getFunction("ownerOf").staticCall(n.tokenId).catch(() => null);
    if (owner && lower(String(owner)) === lower(vault)) balances.push({ asset: token, kind: "erc721", amount: 1n, tokenId: n.tokenId });
    else notes.push(`NFT ${token} #${n.tokenId}: not owned by the vault.`);
  }
  for (const m of assets.multiTokens ?? []) {
    const token = getAddress(m.token) as Address;
    const amount = BigInt(await new Contract(token, ERC1155_ABI, provider).getFunction("balanceOf").staticCall(vault, m.id));
    if (amount > 0n) balances.push({ asset: token, kind: "erc1155", amount, tokenId: m.id });
    else notes.push(`Multi-token ${token} #${m.id}: the vault holds none.`);
  }
  return { balances, notes };
}

function transferCalls(source: Address, target: Address, balances: MigrationBalance[]): Call[] {
  return balances.map((b) => {
    switch (b.kind) {
      case "native":
        return callBuilders.native(target, b.amount);
      case "erc20":
        return callBuilders.tokenTransfer(b.asset, target, b.amount);
      case "erc721":
        return callBuilders.nftTransfer(b.asset, source, target, b.tokenId!);
      case "erc1155":
        return callBuilders.multiTokenTransfer(b.asset, source, target, b.tokenId!, b.amount);
    }
  });
}

/** The new version's freeze guard, read through its implementation and AI guard (null if it has none). */
async function freezeGuardOf(factory: VaultFactory, provider: Provider): Promise<Address | null> {
  try {
    const impl = await factory.implementation();
    const ai = await new Contract(impl, ["function aiGuard() view returns (address)"], provider).getFunction("aiGuard").staticCall();
    return getAddress(await new Contract(ai, ["function freezeGuard() view returns (address)"], provider).getFunction("freezeGuard").staticCall()) as Address;
  } catch {
    return null;
  }
}

/** The implementation an EIP-1167 clone delegates to, or null for other code. */
export function cloneImplementation(code: string): Address | null {
  const m = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i.exec(code);
  return m ? (getAddress(`0x${m[1]}`) as Address) : null;
}

/** keccak256("eip1967.proxy.implementation") - 1: where LithoVaultProxy keeps its implementation. */
export const ERC1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/**
 * The implementation an ERC-1967 proxy currently delegates to, read from its storage.
 *
 * Read from the slot rather than by calling `implementation()`, so it answers for a vault whose
 * implementation is broken, mid-upgrade, or not one of ours at all -- the cases where being told
 * the truth matters most. Returns null when the slot is empty, which means the address is not a
 * proxy of this kind and nothing should be claimed about it.
 */
export async function proxyImplementation(vault: string, provider: Provider): Promise<Address | null> {
  const raw = await provider.getStorage(getAddress(vault), ERC1967_IMPLEMENTATION_SLOT);
  const hex = `0x${raw.slice(-40)}`;
  if (/^0x0{40}$/i.test(hex)) return null;
  return getAddress(hex) as Address;
}

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export async function planMigration(source: LithoVault, provider: Provider, options: MigrationOptions): Promise<MigrationPlan> {
  const snapshot = await source.snapshot();
  const create: CreateVaultConfig = {
    signers: snapshot.signers,
    threshold: snapshot.threshold,
    minHumanApprovals: snapshot.minHumanApprovals,
    salt: options.salt ?? (hexlify(randomBytes(32)) as Hex),
  };
  const target = await options.factory.predictAddress(options.creator, create);
  const [lists, newFreezeGuard, read] = await Promise.all([
    readPolicyLists(source, snapshot, provider, options.fromBlock),
    freezeGuardOf(options.factory, provider),
    readBalances(provider, snapshot.address, snapshot.balance, options.assets ?? {}),
  ]);
  const { balances } = read;
  const blockers: string[] = [];
  const notes: string[] = [...read.notes];
  const steps: MigrationStep[] = [];
  const old = adminCalls(snapshot.address);

  if (snapshot.freeze.frozen) blockers.push("The old vault is frozen: nothing can leave it until the freeze ends or is lifted.");
  if (lower(target) === lower(snapshot.address)) blockers.push("The new vault would have the old vault's address: use another salt or factory.");
  if ((await provider.getCode(target)) !== "0x") blockers.push(`A contract already exists at ${displayAccount(target)}: use another salt.`);
  if (snapshot.freeze.config.enabled && !newFreezeGuard) notes.push("The new version has no emergency freeze guard: the freeze settings are not copied.");
  if (lower(await options.factory.implementation()) === lower(cloneImplementation(await provider.getCode(snapshot.address)) ?? "")) {
    notes.push("The new factory uses the same implementation as the old vault: this copies the vault, it does not upgrade it.");
  }

  // 1. Prepare: the move must pass the old vault's own policies.
  const prepare: Call[] = [];
  const moveTargets = new Set(transferCalls(snapshot.address, target, balances).map((c) => getAddress(c.target)));
  for (const t of moveTargets) {
    if (lists.deniedTargets.some((d) => lower(d) === lower(t))) prepare.push(old.setTargetDenied(t, false));
    if (snapshot.targetAllowlistEnabled && !lists.allowedTargets.some((a) => lower(a) === lower(t))) prepare.push(old.setTargetAllowed(t, true));
  }
  const limitOf = (asset: string) => (asset === NATIVE_ASSET ? { limit: snapshot.nativeLimit, spent: snapshot.nativeSpentToday } : (() => {
    const l = snapshot.limitedAssets.find((x) => lower(x.asset) === lower(asset));
    return l ? { limit: l.limit, spent: l.spentToday } : null;
  })());
  for (const b of balances.filter((x) => x.kind === "native" || x.kind === "erc20")) {
    const l = limitOf(b.asset);
    if (!l) continue;
    const overTx = l.limit.maxPerTx !== 0n && b.amount > l.limit.maxPerTx;
    const overDay = l.limit.maxPerDay !== 0n && b.amount + l.spent > l.limit.maxPerDay;
    if (overTx || overDay) prepare.push(old.setAssetLimit(b.asset, 0n, 0n));
  }
  if (prepare.length) {
    steps.push({ title: "Prepare the old vault: let the move pass its limits and target lists", vault: snapshot.address, calls: prepare, delay: delayForCalls(snapshot, prepare) });
    notes.push("The prepare step lifts limits or adds the new vault to the allow list in a separate proposal: a change inside the move itself would not count (limits are measured before a batch runs).");
  }

  // 3. Copy the settings (2, creating the vault, is not a proposal: see `create`).
  const settings = settingsCalls(snapshot, lists, target, newFreezeGuard);
  for (const [i, part] of chunk(settings, MAX_CALLS).entries()) {
    steps.push({ title: `Copy the settings to the new vault${settings.length > MAX_CALLS ? ` (part ${i + 1})` : ""}`, vault: target, calls: part, delay: 0n });
  }
  if (settings.length > MAX_CALLS && snapshot.defaultDelay > 0n) notes.push("The settings take more than one proposal: the timelocks set in the last part apply only after it.");

  // 4. Move the assets.
  const moves = transferCalls(snapshot.address, target, balances);
  for (const [i, part] of chunk(moves, MAX_CALLS).entries()) {
    steps.push({ title: `Move the assets to the new vault${moves.length > MAX_CALLS ? ` (part ${i + 1})` : ""}`, vault: snapshot.address, calls: part, delay: delayForCalls(snapshot, part) });
  }
  if (!moves.length) notes.push("The old vault holds nothing to move (only the tokens listed were checked).");

  // 5. Retire: nothing can leave the old vault afterwards, and agents lose their access.
  const retire: Call[] = [...snapshot.agents.filter((a) => a.permission.enabled).map((a) => old.revokeAgent(a.address))];
  for (const t of lists.allowedTargets) retire.push(old.setTargetAllowed(t, false));
  if (!snapshot.targetAllowlistEnabled) retire.push(old.setTargetAllowlistEnabled(true));
  if (snapshot.recoveryConfig.enabled) retire.push(old.configureRecovery({ ...snapshot.recoveryConfig, enabled: false }));
  steps.push({ title: "Retire the old vault: no calls to other contracts, agents revoked, recovery off", vault: snapshot.address, calls: retire, delay: delayForCalls(snapshot, retire), optional: true });

  const open = await source.openProposals().catch(() => []);
  if (open.length) notes.push(`Open proposals on the old vault (${open.map((p) => `#${p.proposal.id}`).join(", ")}): execute or cancel them before retiring it.`);
  if (snapshot.aiConfig.mode === AIMode.REQUIRED_REVIEW || snapshot.aiConfig.mode === AIMode.POLICY_GUARD) {
    notes.push("The old vault requires an AI assessment: the move proposal needs one before it can run.");
  }
  if (snapshot.signers.some((s) => s.type === SignerType.CONTRACT)) notes.push("Contract signers (nested vaults) approve through their own proposals on both vaults.");
  notes.push("Hashes the old vault approved for EIP-1271 signatures stay valid for the old vault: withdraw any that should no longer stand.");
  notes.push("Tokens not listed are not moved. List every token, NFT and multi-token the vault holds.");
  const delays = steps.filter((s) => s.delay > 0n);
  if (delays.length) notes.push(`Timelocks: ${delays.map((s) => `${s.title.split(":")[0]} waits ${formatDuration(s.delay)}`).join("; ")}.`);

  return { source: snapshot.address, target, chainId: snapshot.chainId, block: snapshot.blockNumber, create, steps, balances, blockers, notes, settings: { snapshot, lists } };
}

/** Differences between the old vault's settings and the new vault's (empty when the copy is complete). */
export function compareSettings(a: VaultSnapshot, b: VaultSnapshot, la?: PolicyLists, lb?: PolicyLists): string[] {
  const diffs: string[] = [];
  const same = (x: unknown, y: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : typeof v === "string" ? v.toLowerCase() : v)) ===
    JSON.stringify(y, (_, v) => (typeof v === "bigint" ? v.toString() : typeof v === "string" ? v.toLowerCase() : v));
  const sortBy = <T>(list: T[], key: (t: T) => string) => [...list].sort((p, q) => key(p).localeCompare(key(q)));
  const check = (what: string, x: unknown, y: unknown) => {
    if (!same(x, y)) diffs.push(what);
  };
  check("Signers", sortBy(a.signers, (s) => lower(s.address)), sortBy(b.signers, (s) => lower(s.address)));
  check("Threshold", a.threshold, b.threshold);
  check("Minimum human approvals", a.minHumanApprovals, b.minHumanApprovals);
  check("Default timelock", a.defaultDelay, b.defaultDelay);
  for (const fn of DELAYABLE_FUNCTIONS) check(`Timelock for ${fn}`, a.selfCallDelays[fn] ?? 0n, b.selfCallDelays[fn] ?? 0n);
  check("LITHO limits", a.nativeLimit, b.nativeLimit);
  check(
    "Token limits",
    sortBy(a.limitedAssets.map((x) => ({ asset: x.asset, limit: x.limit })), (x) => lower(x.asset)),
    sortBy(b.limitedAssets.map((x) => ({ asset: x.asset, limit: x.limit })), (x) => lower(x.asset)),
  );
  check("Allow list switched on", a.targetAllowlistEnabled, b.targetAllowlistEnabled);
  check("AI settings", a.aiConfig, b.aiConfig);
  check("Recovery settings", a.recoveryConfig, b.recoveryConfig);
  check("Emergency freeze settings", a.freeze.config, b.freeze.config);
  check("Agents", sortBy(a.agents, (x) => lower(x.address)), sortBy(b.agents, (x) => lower(x.address)));
  if (la && lb) {
    const norm = (list: string[]) => list.map(lower).sort();
    check("Allow list", norm(la.allowedTargets), norm(lb.allowedTargets));
    check("Deny list", norm(la.deniedTargets), norm(lb.deniedTargets));
    for (const agent of a.agents.map((x) => x.address)) {
      check(`Agent ${agent} targets`, norm(la.agentTargets[agent] ?? []), norm(lb.agentTargets[agent] ?? []));
      check(`Agent ${agent} functions`, norm(la.agentSelectors[agent] ?? []), norm(lb.agentSelectors[agent] ?? []));
      check(`Agent ${agent} limits`, sortBy(la.agentAssetLimits[agent] ?? [], (x) => lower(x.asset)), sortBy(lb.agentAssetLimits[agent] ?? [], (x) => lower(x.asset)));
    }
  }
  return diffs;
}

/**
 * After the move: the new vault has the settings the old vault had when the plan was made (the
 * prepare and retire steps change the old vault on purpose), and nothing the plan moves is left.
 */
export async function verifyMigration(source: LithoVault, target: LithoVault, provider: Provider, plan: MigrationPlan) {
  if ((await provider.getCode(target.address)) === "0x") throw new Error(`The new vault ${displayAccount(target.address)} has not been created yet`);
  const [a, b] = await Promise.all([source.snapshot(), target.snapshot()]);
  const lb = await readPolicyLists(target, b, provider, plan.block);
  const differences = compareSettings(plan.settings.snapshot, b, plan.settings.lists, lb);
  const assets: MigrationAssets = {
    tokens: plan.balances.filter((x) => x.kind === "erc20").map((x) => x.asset),
    nfts: plan.balances.filter((x) => x.kind === "erc721").map((x) => ({ token: x.asset, tokenId: x.tokenId! })),
    multiTokens: plan.balances.filter((x) => x.kind === "erc1155").map((x) => ({ token: x.asset, id: x.tokenId! })),
  };
  const left = (await readBalances(provider, a.address, a.balance, assets)).balances;
  return { differences, left, complete: differences.length === 0 && left.length === 0 };
}

/** A readable checklist of the plan, for the signers. */
export function describeMigration(plan: MigrationPlan): string {
  const lines = [
    `# Vault migration ${plan.source} -> ${plan.target}`,
    "",
    `Chain ${plan.chainId}, read at block ${plan.block}. Re-plan right before proposing: balances and settings may change.`,
    "",
  ];
  if (plan.blockers.length) lines.push("## Blockers", ...plan.blockers.map((b) => `- ${b}`), "");
  lines.push(
    "## 1. Create the new vault",
    `- Signers: ${plan.create.signers.map((s) => `${displayAccount(s.address)} (${SIGNER_TYPE_LABEL[s.type]})`).join(", ")}`,
    `- Threshold ${plan.create.threshold}, minimum human approvals ${plan.create.minHumanApprovals}, salt ${plan.create.salt}`,
    `- Expected address: ${plan.target}`,
    "",
  );
  let n = 2;
  for (const step of plan.steps) {
    lines.push(`## ${n++}. ${step.title}${step.optional ? " (optional)" : ""}`, `- Proposed on ${step.vault}; ${step.calls.length} call(s)${step.delay > 0n ? `; waits ${formatDuration(step.delay)} after approval` : ""}`, "");
  }
  if (plan.balances.length) {
    lines.push(
      "## Assets moved",
      ...plan.balances.map((b) => (b.kind === "native" ? `- ${formatEther(b.amount)} LITHO` : `- ${b.asset}${b.tokenId !== undefined ? ` #${b.tokenId}` : ""}: ${b.amount} (token units)`)),
      "",
    );
  }
  if (plan.notes.length) lines.push("## Notes", ...plan.notes.map((x) => `- ${x}`), "");
  return lines.join("\n");
}

/**
 * Whether the vault at this address runs an older implementation than new vaults are created with.
 *
 * The question a dashboard has to answer before it offers anyone an upgrade, and it is answered
 * from the chain: a clone's implementation is in its own bytecode, so this reads the account's
 * code rather than trusting a record of what it was created from. A vault created by a factory
 * nobody published, or by a version this build has never heard of, still answers correctly.
 *
 * `available` is true ONLY when both implementations are known and they differ. Anything this
 * cannot read -- an address that is not a minimal clone, a chain with no published deployment --
 * reports `available: false` with the reason, because telling a signer their vault is out of date
 * when it might not be is how people get talked into moving funds they did not need to move.
 */
/**
 * How a vault holds its implementation, which decides whether an update can keep its address.
 *
 * - `proxy`: an ERC-1967 proxy. The implementation is a storage slot its own signers can rewrite,
 *   so taking a new version is a proposal and THE ADDRESS DOES NOT CHANGE.
 * - `clone`: an EIP-1167 clone from a factory before the proxy. The implementation is in immutable
 *   bytecode, so no transaction from anyone can change it. Taking a new version means a new vault
 *   at a new address and moving the assets.
 * - `unknown`: the code is neither, so nothing is claimed about it.
 */
export type VaultProxyKind = "proxy" | "clone" | "unknown";

/**
 * The guards a vault enforces its policies through, read from the vault and from the implementation
 * it would move to.
 *
 * This exists because of a hazard that is NOT visible in the upgrade proposal itself. The per-vault
 * AI, recovery and freeze settings live in the GUARD contracts, keyed by account, and the guards
 * are `immutable` in the implementation. So an upgrade to an implementation wired to different
 * guards points the vault at contracts that have never heard of it, and every one of those settings
 * reads back as its zero value: the AI gate OFF and THE EMERGENCY FREEZE DISABLED. Nothing on chain
 * announces it; the proposal says only "take a new contract version".
 *
 * Proven in packages/contracts/test/17.upgrade-guard-state.test.ts.
 */
export interface GuardChange {
  from: { aiGuard: Address; recoveryGuard: Address; spendOracle: Address; signatureOracle: Address };
  to: { aiGuard: Address; recoveryGuard: Address; spendOracle: Address; signatureOracle: Address };
  /** Which of the four differ. Empty means the upgrade is safe for policy state. */
  changed: ("aiGuard" | "recoveryGuard" | "spendOracle" | "signatureOracle")[];
}

export interface UpgradeStatus {
  /** Which shape this vault is, and therefore whether an update can keep its address. */
  kind: VaultProxyKind;
  /**
   * Whether taking the new version keeps this vault's address. True for a proxy, false for a
   * legacy clone. The UI must not offer a migration to a proxy vault, or an in-place upgrade to a
   * clone: one is needless and the other is impossible.
   */
  inPlace: boolean;
  /** The implementation this vault runs, or null when the code is neither shape. */
  current: Address | null;
  /** The implementation new vaults on this chain are created with, or null when none is published. */
  latest: Address | null;
  /** The deployment new vaults come from, when this chain has one. */
  deployment: PublishedDeployment | null;
  available: boolean;
  /** Why not, when `available` is false and it is not simply "already current". */
  reason: "current" | "not-a-clone" | "no-published-deployment" | "upgrade-available";
  /**
   * Set when an upgrade is available AND it would move the vault onto different guards, which
   * silently drops its AI, recovery and freeze settings. `null` when nothing is available, when
   * the guards are the same, or when they could not be read.
   *
   * A caller that offers an upgrade MUST surface this. Taking it without re-applying the settings
   * in the same proposal leaves the vault running with its protections off.
   */
  guardChange: GuardChange | null;
}

export async function upgradeStatus(vault: string, chainId: number, provider: Provider): Promise<UpgradeStatus> {
  const deployment = PUBLISHED_DEPLOYMENTS[chainId] ?? null;
  const address = getAddress(vault);
  const latest = deployment?.implementation ?? null;

  // Both shapes are read, because both exist on chain and they need opposite advice. The clone
  // check is free -- it is in the code already fetched -- so it goes first.
  const code = await provider.getCode(address);
  let kind: VaultProxyKind = "unknown";
  let current = cloneImplementation(code);
  if (current) {
    kind = "clone";
  } else if (code !== "0x") {
    current = await proxyImplementation(address, provider);
    if (current) kind = "proxy";
  }

  const inPlace = kind === "proxy";
  if (!current) {
    return { kind, inPlace: false, current: null, latest, deployment, available: false, reason: "not-a-clone", guardChange: null };
  }
  if (!latest) {
    return { kind, inPlace, current, latest: null, deployment: null, available: false, reason: "no-published-deployment", guardChange: null };
  }
  const available = current.toLowerCase() !== latest.toLowerCase();
  const guardChange = available ? await readGuardChange(address, latest, provider) : null;
  return { kind, inPlace, current, latest, deployment, available, reason: available ? "upgrade-available" : "current", guardChange };
}

const GUARD_ABI = [
  "function aiGuard() view returns (address)",
  "function recoveryGuard() view returns (address)",
  "function spendOracle() view returns (address)",
  // The EIP-712 approval checker. Not a per-vault settings store like the guards, but an upgrade
  // to an implementation wired to a different one changes which signatures the vault accepts, and
  // nothing in the proposal says so (Autha LVT-R2): it belongs in the same comparison.
  "function signatureOracle() view returns (address)",
];

/**
 * Compares the guards the vault uses now with the ones the target implementation is wired to.
 *
 * Needs no contract change: all three are already public getters. Reading them off the VAULT gives
 * the live values (the vault delegates to its current implementation), and reading them off the
 * target implementation address gives what it would use.
 *
 * Returns null rather than throwing if either side cannot be read: a failure here must not stop a
 * caller describing the upgrade, and "unknown" is reported as no detected change with the caller
 * free to treat an absent answer cautiously.
 */
export async function readGuardChange(vault: string, implementation: string, provider: Provider): Promise<GuardChange | null> {
  const read = async (target: string) => {
    const c = new Contract(getAddress(target), GUARD_ABI, provider);
    const [aiGuard, recoveryGuard, spendOracle, signatureOracle] = await Promise.all([
      c.getFunction("aiGuard").staticCall(),
      c.getFunction("recoveryGuard").staticCall(),
      c.getFunction("spendOracle").staticCall(),
      c.getFunction("signatureOracle").staticCall(),
    ]);
    return {
      aiGuard: getAddress(aiGuard) as Address,
      recoveryGuard: getAddress(recoveryGuard) as Address,
      spendOracle: getAddress(spendOracle) as Address,
      signatureOracle: getAddress(signatureOracle) as Address,
    };
  };
  try {
    const [from, to] = await Promise.all([read(vault), read(implementation)]);
    const changed = (["aiGuard", "recoveryGuard", "spendOracle", "signatureOracle"] as const).filter(
      (k) => from[k].toLowerCase() !== to[k].toLowerCase(),
    );
    return { from, to, changed: [...changed] };
  } catch {
    return null;
  }
}

/** One `upgradeTo` found in a proposal's calls, checked against the chain (Autha LVT-07). */
export interface PendingUpgradeCheck {
  /** Index of the `upgradeTo` call in the proposal. */
  callIndex: number;
  /**
   * The decoded new implementation, or null when the call's calldata is not canonical — in which
   * case NOTHING below is vouched for and the review must treat the call as danger.
   */
  implementation: Address | null;
  /**
   * Whether the calldata re-encodes byte-identically from its decoded arguments. The contract
   * decodes the leading words and ignores trailing bytes, so a padded call behaves exactly like
   * its canonical form on chain while any reader that looks elsewhere in the bytes — this
   * check's first version took the LAST 20 bytes — is spoofed into vouching for an address the
   * chain will not use (Autha LVT-10, harness LVT-H10). Decoding with the ABI and demanding the
   * canonical length is what makes the answer about the call the chain will actually make.
   */
  canonical: boolean;
  /**
   * The registry this vault enforces, or null when it has opted out (the zero address) — in which
   * case nothing on chain vouches for the new code. If the SAME proposal also carries a
   * `setImplementationRegistry`, this is the registry as that call would leave it, because the
   * calls run in order and that is the registry the upgrade will actually be checked against.
   */
  registry: Address | null;
  /** False when a same-batch registry change was not canonical, so which registry will check this upgrade is unknown. */
  registryKnown: boolean;
  /**
   * True when the registry this upgrade will be checked against was installed BY THIS PROPOSAL
   * and is not the reference registry — the chain's release registry where the SDK knows one,
   * else the registry the vault had before the batch. Anyone can deploy a registry that
   * publishes anything (Autha LVT-12, harness LVT-H11: a mimic implementation echoing the
   * vault's own guard getters), so a "published" answer from such a registry is not evidence,
   * and nothing below is reported for the entry.
   */
  foreignRegistry: boolean;
  /** Whether that registry has published the implementation; null when there is no registry to ask, the read failed, or the call is not canonical. */
  published: boolean | null;
  /** Guard and signature-oracle comparison, or null when it could not be read or the call is not canonical. */
  guardChange: GuardChange | null;
}

/**
 * The single address argument of `fn`, decoded with the ABI — and only when the calldata is the
 * canonical encoding of that one argument, byte for byte. Anything else returns null.
 */
function canonicalAddressArg(fn: "upgradeTo" | "setImplementationRegistry", data: string): Address | null {
  try {
    const [raw] = accountInterface.decodeFunctionData(fn, data);
    const addr = getAddress(raw as string) as Address;
    if (accountInterface.encodeFunctionData(fn, [addr]).toLowerCase() !== data.toLowerCase()) return null;
    return addr;
  } catch {
    return null;
  }
}

const UPGRADE_CHECK_ABI = [
  "function implementationRegistry() view returns (address)",
  "function isPublishedImplementation(address) view returns (bool)",
];

/**
 * Checks every `upgradeTo` in a batch against the chain: is the new implementation published in
 * the registry the vault will be using when the call runs, and does it keep the vault's guards and
 * signature oracle? `buildReview` turns the answers into warnings when they are passed in
 * (`ReviewInput.upgradeChecks`); `reviewDraft` and `reviewProposal` pass them automatically.
 *
 * Returns [] for a batch with no upgrade. A read failure yields nulls rather than a throw: the
 * review must still render, and a null is shown as "could not be verified", never as safe.
 */
export async function checkPendingUpgrades(vault: string, calls: readonly Call[], provider: Provider): Promise<PendingUpgradeCheck[]> {
  const vaultAddress = getAddress(vault);
  const upgradeSelector = ADMIN_SELECTORS.upgradeTo.toLowerCase();
  const registrySelector = ADMIN_SELECTORS.setImplementationRegistry.toLowerCase();
  const isSelf = (c: Call) => c.target.toLowerCase() === vaultAddress.toLowerCase();
  if (!calls.some((c) => isSelf(c) && c.data.toLowerCase().startsWith(upgradeSelector))) return [];

  const vaultContract = new Contract(vaultAddress, UPGRADE_CHECK_ABI, provider);
  const currentRegistry: Address | null = await vaultContract
    .getFunction("implementationRegistry")
    .staticCall()
    .then((r: string) => (BigInt(r) === 0n ? null : (getAddress(r) as Address)))
    .catch(() => null);

  // The only registry whose "published" answer is evidence (Autha LVT-12): the chain's release
  // registry where the SDK knows one, else the registry the vault had BEFORE this batch. A
  // registry the proposal itself installs is whatever its deployer wanted it to say.
  const releaseRegistry =
    PUBLISHED_DEPLOYMENTS[Number((await provider.getNetwork().then((n) => n.chainId).catch(() => 0n)))]?.registry ?? null;
  const referenceRegistry = releaseRegistry ?? currentRegistry;

  const out: PendingUpgradeCheck[] = [];
  // Walk in order, tracking what a same-batch setImplementationRegistry does BEFORE the upgrade
  // runs: [setImplementationRegistry(0), upgradeTo(evil)] is the exact shape of Autha's LVT-H8,
  // and a check against the registry the vault had when the proposal was made would call it safe.
  let registry = currentRegistry;
  let registryKnown = true;
  let foreignRegistry = false;
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i]!;
    if (!isSelf(c)) continue;
    const data = c.data.toLowerCase();
    if (data.startsWith(registrySelector)) {
      const next = canonicalAddressArg("setImplementationRegistry", data);
      if (next === null) {
        // A padded registry change: the chain will decode SOME registry from it, but this
        // review will not guess which. Everything after it is unverifiable.
        registryKnown = false;
      } else {
        registry = BigInt(next) === 0n ? null : next;
        registryKnown = true;
        // Installing the reference registry is an ordinary, reviewable change. Installing any
        // OTHER registry in the same breath as an upgrade is the LVT-H11 move: the proposal
        // brings its own vouching authority along.
        foreignRegistry =
          registry !== null && (referenceRegistry === null || registry.toLowerCase() !== referenceRegistry.toLowerCase());
      }
      continue;
    }
    if (!data.startsWith(upgradeSelector)) continue;
    const implementation = canonicalAddressArg("upgradeTo", data);
    if (implementation === null) {
      out.push({ callIndex: i, implementation: null, canonical: false, registry, registryKnown, foreignRegistry, published: null, guardChange: null });
      continue;
    }
    if (foreignRegistry) {
      // No published claim and no guard comparison: the mimic in Autha's LVT-H11 answered the
      // guard getters with the vault's own guards, so even "guards kept" would be its words.
      out.push({ callIndex: i, implementation, canonical: true, registry, registryKnown, foreignRegistry: true, published: null, guardChange: null });
      continue;
    }
    const published =
      registry && registryKnown
        ? await new Contract(registry, UPGRADE_CHECK_ABI, provider)
            .getFunction("isPublishedImplementation")
            .staticCall(implementation)
            .then((b: boolean) => b)
            .catch(() => null)
        : null;
    const guardChange = await readGuardChange(vaultAddress, implementation, provider);
    out.push({ callIndex: i, implementation, canonical: true, registry, registryKnown, foreignRegistry: false, published, guardChange });
  }
  return out;
}
