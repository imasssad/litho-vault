import { Contract, getAddress, type JsonRpcProvider, type Log } from "ethers";
import {
  LithoVaultAccountAbi,
  VAULT_PROXY_RUNTIME,
  accountInterface,
  aiGuardInterface,
  factoryInterface,
  freezeGuardInterface,
  recoveryGuardInterface,
  LITHIC_ACTIVE_BLOCK,
  LITHIC_GATEWAY,
  LITHO_NATIVE_LAB_TOPIC,
  parseGatewayLog,
} from "@litho-vault/sdk";
import type { Store } from "./db";

export interface IndexerOptions {
  provider: JsonRpcProvider;
  store: Store;
  /**
   * The factory to follow, or every factory on this chain. A chain carries more than one once a
   * version has been released: the contracts have no upgrade path, so a new version is a new
   * factory and existing vaults stay with the one that made them. Following only the newest would
   * silently drop every vault created before it.
   */
  factory: string | string[];
  aiGuard: string;
  recoveryGuard: string;
  /** Emergency freeze guard (read from the AI guard by main.ts). Optional for older deployments. */
  freezeGuard?: string;
  /** Block the factory was deployed at. */
  startBlock: number;
  /** Blocks behind the head that are treated as final (reorg safety). */
  confirmations?: number;
  batchSize?: number;
  /** Near the head, scan blocks for reverted transactions sent to vaults (failed executions). */
  failedTxWindow?: number;
  log?: (message: string) => void;
}

export interface SyncResult {
  from: number;
  to: number;
  events: number;
  reorgAt: number | null;
}

const MAX_ADDRESSES_PER_QUERY = 500;
const REORG_CHECK_DEPTH = 32;

/** Error text from ethers can include the RPC URL, and with it an API key: keep only scheme and host. */
export function redactUrls(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#@"'<>]*@)?([^\s/?#"'<>]+)[^\s"'<>]*/gi, (url, scheme: string, host: string) =>
    url === `${scheme}${host}` ? url : `${scheme}${host}/[redacted]`,
  );
}

/** EIP-1167 runtime code of a clone of `implementation`. */
export function cloneRuntime(implementation: string): string {
  return `0x363d3d373d3d3d363d73${implementation.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;
}

/**
 * Whether `code` is a vault this factory could have created.
 *
 * Two shapes exist on chain and the check has to accept both:
 *
 *   clone  -- EIP-1167, the implementation inside the bytecode, so the code itself names the
 *             version and must match this factory's implementation exactly.
 *   proxy  -- ERC-1967, the implementation in STORAGE. Every proxy therefore has identical runtime
 *             code, and matching it is the whole of the code check. The implementation a proxy
 *             currently runs is mutable by design -- its signers can change it by proposal -- so it
 *             is tracked as state, not folded into a verdict about the code.
 *
 * Before this, any vault from a proxy factory was recorded as code_ok = 0, i.e. flagged as not
 * being one of ours at all.
 */
export function vaultCodeOk(code: string, implementation: string): boolean {
  const lower = code.toLowerCase();
  if (lower === cloneRuntime(implementation)) return true;
  return withoutMetadata(lower) === withoutMetadata(VAULT_PROXY_RUNTIME);
}

/**
 * A contract's runtime code without Solidity's appended CBOR metadata.
 *
 * The metadata ends in the IPFS hash of the source, so editing a COMMENT in LithoVaultProxy.sol
 * changes it. Comparing whole bytecode would therefore mark every vault on the chain as
 * unverified the next time someone touches a doc comment, and a monitoring service that cries wolf
 * is worse than one that says nothing. The last two bytes give the metadata's own length, which is
 * how the compiler intends it to be skipped.
 *
 * Clones are compared whole, because their 45 bytes carry no metadata at all.
 */
export function withoutMetadata(code: string): string {
  const hex = code.toLowerCase().replace(/^0x/, "");
  if (hex.length < 4) return hex;
  const declared = Number.parseInt(hex.slice(-4), 16) * 2;
  if (!Number.isFinite(declared) || declared <= 0 || declared + 4 > hex.length) return hex;
  return hex.slice(0, hex.length - declared - 4);
}

function jsonArgs(parsed: { fragment: { inputs: readonly { name: string }[] }; args: readonly unknown[] }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const convert = (v: unknown): unknown => {
    if (typeof v === "bigint") return v.toString();
    // ethers Results are arrays too; named structs must keep their field names.
    if (v && typeof v === "object" && "toArray" in v) {
      const r = v as { toArray(): unknown[]; toObject?(): Record<string, unknown> };
      try {
        const obj = r.toObject?.();
        if (obj && Object.keys(obj).length) return Object.fromEntries(Object.entries(obj).map(([k, x]) => [k, convert(x)]));
      } catch {
        // positional result
      }
      return r.toArray().map(convert);
    }
    if (Array.isArray(v)) return v.map(convert);
    return v;
  };
  parsed.fragment.inputs.forEach((input, i) => {
    out[input.name || `arg${i}`] = convert(parsed.args[i]);
  });
  return out;
}

/**
 * Follows the chain and fills the index: vaults (from the factory), their events and the shared
 * guards' events for them. It indexes only blocks at least `confirmations` deep, re-checks recent
 * block hashes on every pass, and rolls back to the fork point when they changed.
 */
export class Indexer {
  private readonly confirmations: number;
  private readonly batchSize: number;
  private readonly failedTxWindow: number;
  private readonly timestamps = new Map<number, number>();
  private readonly lithicBlocks = new Map<string, number>();
  /** Each followed factory's implementation, read once and kept: they never change. */
  private readonly implementations = new Map<string, string>();

  /** The factories this indexer follows, checksummed. */
  private get factories(): string[] {
    const configured = this.opts.factory;
    return (Array.isArray(configured) ? configured : [configured]).map((f) => getAddress(f));
  }

  private async implementationOf(factory: string): Promise<string> {
    const known = this.implementations.get(factory);
    if (known) return known;
    const read = new Contract(factory, ["function implementation() view returns (address)"], this.opts.provider);
    const implementation = getAddress(await read.getFunction("implementation").staticCall());
    this.implementations.set(factory, implementation);
    return implementation;
  }

  constructor(private readonly opts: IndexerOptions) {
    this.confirmations = opts.confirmations ?? 3;
    this.batchSize = opts.batchSize ?? 2_000;
    this.failedTxWindow = opts.failedTxWindow ?? 64;
  }

  private log(message: string) {
    this.opts.log?.(message);
  }

  get lastBlock(): number {
    const v = this.opts.store.getMeta("lastBlock");
    return v === null ? this.opts.startBlock - 1 : Number(v);
  }

  /** Index everything that is final now. */
  async syncOnce(): Promise<SyncResult> {
    const head = await this.opts.provider.getBlockNumber();
    const reorgAt = await this.checkReorg();
    const safe = head - this.confirmations;
    const from = this.lastBlock + 1;
    let events = 0;
    for (let start = from; start <= safe; start += this.batchSize) {
      const end = Math.min(safe, start + this.batchSize - 1);
      events += await this.indexRange(start, end, head);
    }
    return { from, to: Math.max(safe, this.lastBlock), events, reorgAt };
  }

  /**
   * Compares stored hashes of recent blocks with the chain; rolls back from just after the newest
   * one that still matches (hashes are stored only for range ends, so the fork can be anywhere
   * after it), then rebuilds the affected vaults' state from the events that remain.
   */
  async checkReorg(): Promise<number | null> {
    const store = this.opts.store;
    const recent = store.all<{ number: number; hash: string }>("SELECT number, hash FROM blocks ORDER BY number DESC LIMIT ?", REORG_CHECK_DEPTH);
    let forkAt: number | null = null;
    for (const b of recent) {
      const block = await this.opts.provider.getBlock(b.number);
      if (!block || block.hash !== b.hash) forkAt = b.number;
      else {
        if (forkAt !== null) forkAt = b.number + 1;
        break;
      }
    }
    if (forkAt !== null) {
      this.log(`Reorg detected at block ${forkAt}; rolling back`);
      const from = forkAt;
      const affected = store.all<{ vault: string }>("SELECT vault FROM events WHERE block >= ? UNION SELECT vault FROM signers WHERE since_block >= ?", from, from);
      store.transaction(() => {
        store.rollbackFrom(from);
        for (const { vault } of affected) this.rebuild(vault);
      });
      this.timestamps.clear();
    }
    return forkAt;
  }

  /**
   * Recomputes a vault's derived rows by replaying its stored events. Rows that events update in
   * place (approvals, policy, AI assessments, recovery counts, proposal status, configuration,
   * signers) cannot be rolled back by block number: that would drop their state from before the
   * fork and keep changes made in orphaned blocks.
   */
  private rebuild(vault: string) {
    const { store } = this.opts;
    const created = store.get<{ args: string; block: number }>("SELECT args, block FROM events WHERE vault = ? AND name = 'AccountCreated'", vault);
    if (!created) return;
    const init = JSON.parse(created.args) as { signers: string[]; signerTypes: string[]; threshold: string; minHumanApprovals: string };
    store.transaction(() => {
      store.run("UPDATE vaults SET threshold = ?, min_human = ?, config_epoch = 1, proposal_count = 0, updated_block = ? WHERE address = ?", Number(init.threshold), Number(init.minHumanApprovals), created.block, vault);
      store.run(
        "UPDATE proposals SET status = 'pending', executed_tx = NULL, executed_by = NULL, executed_block = NULL, cancelled_tx = NULL, cancelled_by = NULL, cancelled_block = NULL WHERE vault = ?",
        vault,
      );
      for (const table of ["signers", "approvals", "policy", "recovery_requests", "ai_assessments", "agent_activity"]) store.run(`DELETE FROM ${table} WHERE vault = ?`, vault);
      init.signers.forEach((s, i) => {
        store.run("INSERT OR IGNORE INTO signers(vault, signer, type, since_block) VALUES(?,?,?,?)", vault, getAddress(s), Number(init.signerTypes[i]), created.block);
      });
      for (const e of store.all<{ name: string; args: string; block: number; tx: string }>("SELECT name, args, block, tx FROM events WHERE vault = ? ORDER BY block, log_index", vault)) {
        this.apply(vault, e.name, JSON.parse(e.args), e.block, e.tx);
      }
    });
  }

  /**
   * The block a gateway log is really in.
   *
   * Mainnet returns gateway logs with `blockNumber` 0 (checked 2026-12-09: tx 0x5302a2ea… sits in
   * block 15,234,679 by its receipt, and its log says 0 through both eth_getLogs and
   * eth_getTransactionReceipt). Anything ordering or keying on the log's own number is therefore
   * wrong for every Lithic row, so the receipt is the source. If the receipt cannot be read the
   * log is skipped rather than written at block 0, because a wrong block is worse than a row that
   * the next pass over this range will write correctly.
   */
  private async lithicBlock(log: Log): Promise<number> {
    if (log.blockNumber > 0) return log.blockNumber;
    const cached = this.lithicBlocks.get(log.transactionHash);
    if (cached !== undefined) return cached;
    const receipt = await this.opts.provider.getTransactionReceipt(log.transactionHash);
    const block = receipt?.blockNumber ?? 0;
    this.lithicBlocks.set(log.transactionHash, block);
    if (this.lithicBlocks.size > 10_000) this.lithicBlocks.clear();
    return block;
  }

  private async timestamp(block: number): Promise<number> {
    const cached = this.timestamps.get(block);
    if (cached !== undefined) return cached;
    const b = await this.opts.provider.getBlock(block);
    const ts = b?.timestamp ?? 0;
    this.timestamps.set(block, ts);
    if (this.timestamps.size > 10_000) this.timestamps.clear();
    return ts;
  }

  private vaultAddresses(): string[] {
    return this.opts.store.all<{ address: string }>("SELECT address FROM vaults").map((r) => r.address);
  }

  private async logsFor(addresses: string[], from: number, to: number): Promise<Log[]> {
    const out: Log[] = [];
    for (let i = 0; i < addresses.length; i += MAX_ADDRESSES_PER_QUERY) {
      out.push(...(await this.opts.provider.getLogs({ address: addresses.slice(i, i + MAX_ADDRESSES_PER_QUERY), fromBlock: from, toBlock: to })));
    }
    return out;
  }

  async indexRange(from: number, to: number, head: number): Promise<number> {
    const { provider, store } = this.opts;
    // 1. New vaults first, so their own events in the same range are picked up.
    const factoryLogs = await provider.getLogs({ address: this.factories, fromBlock: from, toBlock: to });
    for (const log of factoryLogs) await this.onFactoryLog(log);
    // 2. Vault events and guard events.
    const vaults = new Set(this.vaultAddresses().map((a) => a.toLowerCase()));
    const vaultLogs = vaults.size ? await this.logsFor([...vaults], from, to) : [];
    const guardLogs = await provider.getLogs({ address: this.guardAddresses(), fromBlock: from, toBlock: to });
    const logs = [...vaultLogs, ...guardLogs].sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
    let count = factoryLogs.length;
    for (const log of logs) {
      if (await this.onLog(log, vaults)) count++;
    }
    // 3. Native LithoVM (Lithic) token movements touching a vault.
    count += await this.indexLithic(from, to, vaults);
    // 4. Reverted transactions to vaults, near the head only (a full scan of history is too costly).
    if (to >= head - this.failedTxWindow - this.confirmations) {
      await this.scanFailedExecutions(Math.max(from, head - this.failedTxWindow - this.confirmations), to, vaults);
    }
    const last = await provider.getBlock(to);
    store.transaction(() => {
      if (last) store.run("INSERT OR REPLACE INTO blocks(number, hash) VALUES(?, ?)", to, last.hash!);
      store.run("DELETE FROM blocks WHERE number < ?", to - 4 * REORG_CHECK_DEPTH);
      store.setMeta("lastBlock", String(to));
    });
    return count;
  }

  /**
   * Records Lithic token movements in and out of the vaults we index.
   *
   * A Lithic token is a native LithoVM contract, so there is no ERC-20 `Transfer` log on the
   * token's own address to watch — nothing is emitted there at all. Everything arrives as one
   * `LithoNativeLab` log on the gateway whose data is raw UTF-8 JSON, and neither the contract
   * nor the event name is a topic, so the only possible filter is "the gateway, that one topic",
   * and the JSON is then read here. Failures emit no log, so this sees successes only.
   */
  private async indexLithic(from: number, to: number, vaults: Set<string>): Promise<number> {
    if (!vaults.size || to < LITHIC_ACTIVE_BLOCK) return 0; // nothing exists before the gateway went live
    const logs = await this.opts.provider.getLogs({
      address: LITHIC_GATEWAY,
      topics: [LITHO_NATIVE_LAB_TOPIC],
      fromBlock: Math.max(from, LITHIC_ACTIVE_BLOCK),
      toBlock: to,
    });
    let count = 0;
    for (const log of logs) {
      const contents = parseGatewayLog(log);
      if (!contents) continue;
      // NOT log.blockNumber: LithoVM returns gateway logs with blockNumber 0 and logIndex 0, even
      // when the filter that matched them was bounded to the real block. The transaction's own
      // receipt carries it, so ask for that instead; one call per gateway log, and gateway logs
      // are rare. A block of 0 here would also mean timestamp(0), the genesis time.
      const block = await this.lithicBlock(log);
      if (!block) continue; // the receipt could not be read: the next pass over this range writes it
      const ts = await this.timestamp(block);
      // The index of the event inside its log is part of the key, so one log holding several
      // transfers records all of them rather than silently keeping the first.
      for (const [eventIndex, event] of contents.events.entries()) {
        if (event.name !== "Transfer" || event.values.length < 3) continue;
        const [sender, recipient, amount] = event.values;
        if (sender?.type !== "address" || recipient?.type !== "address" || amount?.type !== "u256") continue;
        const senderAddress = String(sender.value);
        const recipientAddress = String(recipient.value);
        for (const [vault, direction] of [
          [senderAddress, "out"],
          [recipientAddress, "in"],
        ] as const) {
          if (!vaults.has(vault.toLowerCase())) continue;
          const written = this.opts.store.run(
            "INSERT OR IGNORE INTO lithic_transfers(vault, token, sender, recipient, amount, direction, block, log_index, event_index, tx, timestamp) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            vault,
            event.contract,
            senderAddress,
            recipientAddress,
            (amount.value as bigint).toString(),
            direction,
            block,
            log.index,
            eventIndex,
            log.transactionHash,
            ts,
          );
          if (written.changes) count++;
        }
      }
    }
    return count;
  }

  private insertEvent(vault: string, source: string, name: string, args: Record<string, unknown>, proposalId: bigint | null, log: Log, ts: number) {
    return this.opts.store.run(
      "INSERT OR IGNORE INTO events(vault, source, name, args, proposal_id, block, log_index, tx, timestamp) VALUES(?,?,?,?,?,?,?,?,?)",
      vault,
      source,
      name,
      JSON.stringify(args),
      proposalId === null ? null : Number(proposalId),
      log.blockNumber,
      log.index,
      log.transactionHash,
      ts,
    );
  }

  private async onFactoryLog(log: Log) {
    let parsed;
    try {
      parsed = factoryInterface.parseLog(log);
    } catch {
      return;
    }
    if (parsed?.name !== "AccountCreated") return;
    const { store, provider } = this.opts;
    const account = getAddress(parsed.args.account);
    // Each factory clones its own implementation, so the code check has to use the implementation
    // of the factory that emitted this log, not of whichever factory happens to be newest.
    const implementation = await this.implementationOf(getAddress(log.address));
    const code = await provider.getCode(account, log.blockNumber);
    const codeOk = vaultCodeOk(code, implementation) ? 1 : 0;
    const ts = await this.timestamp(log.blockNumber);
    const args = jsonArgs(parsed);
    store.transaction(() => {
      // Already stored when a range is read again: re-adding the initial signers would undo later removals.
      if (Number(this.insertEvent(account, "factory", "AccountCreated", { ...args, codeOk: codeOk === 1 }, null, log, ts).changes) === 0) return;
      store.run(
        "INSERT OR IGNORE INTO vaults(address, creator, salt, created_block, created_tx, code_ok, threshold, min_human, config_epoch, proposal_count, updated_block) VALUES(?,?,?,?,?,?,?,?,1,0,?)",
        account,
        getAddress(parsed.args.creator),
        parsed.args.salt,
        log.blockNumber,
        log.transactionHash,
        codeOk,
        Number(parsed.args.threshold),
        Number(parsed.args.minHumanApprovals),
        log.blockNumber,
      );
      (parsed.args.signers as string[]).forEach((s, i) => {
        store.run("INSERT OR IGNORE INTO signers(vault, signer, type, since_block) VALUES(?,?,?,?)", account, getAddress(s), Number(parsed.args.signerTypes[i]), log.blockNumber);
      });
    });
  }

  private guardAddresses(): string[] {
    return [this.opts.aiGuard, this.opts.recoveryGuard, ...(this.opts.freezeGuard ? [this.opts.freezeGuard] : [])];
  }

  /** Interface and event source for a log address (the vault itself or one of the shared guards). */
  private sourceOf(address: string) {
    if (address === this.opts.aiGuard.toLowerCase()) return { iface: aiGuardInterface, source: "ai-guard", isGuard: true };
    if (address === this.opts.recoveryGuard.toLowerCase()) return { iface: recoveryGuardInterface, source: "recovery-guard", isGuard: true };
    if (this.opts.freezeGuard && address === this.opts.freezeGuard.toLowerCase()) return { iface: freezeGuardInterface, source: "freeze-guard", isGuard: true };
    return { iface: accountInterface, source: "vault", isGuard: false };
  }

  private async onLog(log: Log, vaults: Set<string>): Promise<boolean> {
    const address = log.address.toLowerCase();
    const { iface, source, isGuard } = this.sourceOf(address);
    let parsed;
    try {
      parsed = iface.parseLog(log);
    } catch {
      return false;
    }
    if (!parsed) return false;
    const vault = getAddress(isGuard ? parsed.args.account : log.address);
    if (!vaults.has(vault.toLowerCase())) return false;
    const args = jsonArgs(parsed);
    const ts = await this.timestamp(log.blockNumber);
    const id = (args.proposalId ?? args.requestId) as string | undefined;
    // Calls are not in the event; read them from the vault at that block (they never change).
    let calls: { target: string; value: bigint; data: string }[] = [];
    if (parsed.name === "ProposalCreated") {
      const c = new Contract(vault, LithoVaultAccountAbi as never, this.opts.provider);
      calls = await c.getFunction("proposalCalls").staticCall(parsed.args.proposalId, { blockTag: log.blockNumber });
    }
    this.opts.store.transaction(() => {
      // Already stored when a range is read again (a retry after an error): its effects are in place.
      if (Number(this.insertEvent(vault, source, parsed.name, args, id !== undefined ? BigInt(id) : null, log, ts).changes) === 0) return;
      this.apply(vault, parsed.name, args, log.blockNumber, log.transactionHash, calls);
    });
    return true;
  }

  /**
   * Updates the derived rows for one event, from its JSON args as stored in `events` (also used to
   * rebuild a vault after a reorganization; calls are then already stored).
   */
  private apply(vault: string, name: string, args: Record<string, any>, block: number, tx: string, calls: { target: string; value: bigint; data: string }[] = []) {
    const { store } = this.opts;
    store.transaction(() => {
      const a = args;
      const setPolicy = (key: string, value: unknown) =>
        store.run("INSERT INTO policy(vault, key, value, block, tx) VALUES(?,?,?,?,?) ON CONFLICT(vault, key) DO UPDATE SET value = excluded.value, block = excluded.block, tx = excluded.tx", vault, key, JSON.stringify(value), block, tx);
      const agentActivity = (agent: string, kind: string, proposal: bigint | string | null, detail: unknown) =>
        store.run("INSERT INTO agent_activity(vault, agent, kind, proposal_id, detail, block, tx) VALUES(?,?,?,?,?,?,?)", vault, getAddress(agent), kind, proposal === null ? null : Number(proposal), JSON.stringify(detail), block, tx);
      switch (name) {
        case "ProposalCreated":
          store.run(
            "INSERT OR IGNORE INTO proposals(vault, id, proposer, status, config_epoch, executable_at, valid_until, calls_hash, metadata_hash, created_block, created_tx) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            vault,
            Number(a.proposalId),
            getAddress(a.proposer),
            "pending",
            Number(a.configEpoch),
            Number(a.executableAt),
            Number(a.validUntil),
            a.callsHash,
            a.metadataHash,
            block,
            tx,
          );
          calls.forEach((c, i) => {
            store.run("INSERT OR IGNORE INTO calls(vault, proposal_id, idx, target, value, data) VALUES(?,?,?,?,?,?)", vault, Number(a.proposalId), i, getAddress(c.target), c.value.toString(), c.data);
          });
          store.run("UPDATE vaults SET proposal_count = MAX(proposal_count, ?), updated_block = ? WHERE address = ?", Number(a.proposalId), block, vault);
          break;
        case "ApprovalAdded":
        case "ApprovalRevoked":
          store.run(
            "INSERT INTO approvals(vault, proposal_id, signer, approved, block, tx) VALUES(?,?,?,?,?,?) ON CONFLICT(vault, proposal_id, signer) DO UPDATE SET approved = excluded.approved, block = excluded.block, tx = excluded.tx",
            vault,
            Number(a.proposalId),
            getAddress(a.signer),
            name === "ApprovalAdded" ? 1 : 0,
            block,
            tx,
          );
          break;
        case "ProposalExecuted":
          store.run("UPDATE proposals SET status = 'executed', executed_tx = ?, executed_by = ?, executed_block = ? WHERE vault = ? AND id = ?", tx, getAddress(a.executor), block, vault, Number(a.proposalId));
          break;
        case "ProposalCancelled":
          store.run("UPDATE proposals SET status = 'cancelled', cancelled_tx = ?, cancelled_by = ?, cancelled_block = ? WHERE vault = ? AND id = ?", tx, getAddress(a.cancelledBy), block, vault, Number(a.proposalId));
          break;
        case "SignerAdded":
          store.run("INSERT OR REPLACE INTO signers(vault, signer, type, since_block) VALUES(?,?,?,?)", vault, getAddress(a.signer), Number(a.signerType), block);
          break;
        case "SignerRemoved":
          store.run("DELETE FROM signers WHERE vault = ? AND signer = ?", vault, getAddress(a.signer));
          break;
        case "SignerReplaced":
          store.run("DELETE FROM signers WHERE vault = ? AND signer = ?", vault, getAddress(a.oldSigner));
          store.run("INSERT OR REPLACE INTO signers(vault, signer, type, since_block) VALUES(?,?,?,?)", vault, getAddress(a.newSigner), Number(a.signerType), block);
          break;
        case "ThresholdChanged":
          store.run("UPDATE vaults SET threshold = ?, updated_block = ? WHERE address = ?", Number(a.threshold), block, vault);
          break;
        case "MinHumanApprovalsChanged":
          store.run("UPDATE vaults SET min_human = ?, updated_block = ? WHERE address = ?", Number(a.minHumanApprovals), block, vault);
          break;
        case "ConfigurationChanged":
          store.run("UPDATE vaults SET config_epoch = ?, updated_block = ? WHERE address = ?", Number(a.newEpoch), block, vault);
          store.run("UPDATE proposals SET status = 'stale' WHERE vault = ? AND status = 'pending' AND config_epoch < ?", vault, Number(a.newEpoch));
          store.run("UPDATE recovery_requests SET status = 'stale' WHERE vault = ? AND status = 'pending'", vault);
          break;
        case "DefaultDelaySet":
          setPolicy("defaultDelay", String(a.delay));
          break;
        case "SelfCallDelaySet":
          setPolicy(`selfCallDelay:${a.selector}`, String(a.delay));
          break;
        case "AssetLimitSet":
          setPolicy(`assetLimit:${getAddress(a.asset)}`, { maxPerTx: String(a.maxPerTx), maxPerDay: String(a.maxPerDay) });
          break;
        case "TargetAllowlistEnabled":
          setPolicy("targetAllowlist", Boolean(a.enabled));
          break;
        case "TargetAllowedSet":
          setPolicy(`allowed:${getAddress(a.target)}`, Boolean(a.allowed));
          break;
        case "TargetDeniedSet":
          setPolicy(`denied:${getAddress(a.target)}`, Boolean(a.denied));
          break;
        case "HashApproved":
          setPolicy(`hash:${a.hash}`, Boolean(a.approved));
          break;
        case "AgentPermissionSet":
          setPolicy(`agent:${getAddress(a.agent)}`, args.permission);
          agentActivity(a.agent, "permission", null, args.permission);
          break;
        case "AgentTargetSet":
          agentActivity(a.agent, "target", null, { target: getAddress(a.target), allowed: a.allowed });
          break;
        case "AgentSelectorSet":
          agentActivity(a.agent, "selector", null, { selector: a.selector, allowed: a.allowed });
          break;
        case "AgentAssetLimitSet":
          agentActivity(a.agent, "limit", null, { asset: getAddress(a.asset), maxPerTx: String(a.maxPerTx), maxPerDay: String(a.maxPerDay) });
          break;
        case "AgentRevoked":
          agentActivity(a.agent, "revoked", null, {});
          break;
        case "AgentActivity":
          agentActivity(a.agent, "counted", a.proposalId, {});
          break;
        case "AIConfigSet":
          setPolicy("ai", args.config);
          break;
        case "AIAssessmentRecorded":
          store.run(
            "INSERT OR REPLACE INTO ai_assessments(vault, proposal_id, risk, recommendation, receipt_hash, expires_at, block, tx) VALUES(?,?,?,?,?,?,?,?)",
            vault,
            Number(a.proposalId),
            Number(a.riskScore),
            Number(a.recommendation),
            a.receiptHash,
            Number(a.expiresAt),
            block,
            tx,
          );
          break;
        case "RecoveryConfigured":
          setPolicy("recovery", args.config);
          break;
        case "FreezeConfigured":
          setPolicy("freeze", args.config);
          break;
        case "Frozen":
          setPolicy("frozenUntil", args.until);
          break;
        case "Unfrozen":
          setPolicy("frozenUntil", "0");
          break;
        case "RecoveryProposed":
          store.run(
            "INSERT OR IGNORE INTO recovery_requests(vault, id, old_signer, new_signer, proposer, execute_after, expires_at, status, approvals, block) VALUES(?,?,?,?,?,?,?,?,0,?)",
            vault,
            Number(a.requestId),
            getAddress(a.oldSigner),
            getAddress(a.newSigner),
            getAddress(a.guardian),
            Number(a.executeAfter),
            Number(a.expiresAt),
            "pending",
            block,
          );
          break;
        case "RecoveryApproved":
          store.run("UPDATE recovery_requests SET approvals = approvals + 1 WHERE vault = ? AND id = ?", vault, Number(a.requestId));
          break;
        case "RecoveryCancelled":
          store.run("UPDATE recovery_requests SET status = 'cancelled' WHERE vault = ? AND id = ?", vault, Number(a.requestId));
          break;
        case "RecoveryExecuted":
          store.run("UPDATE recovery_requests SET status = 'executed' WHERE vault = ? AND id = ?", vault, Number(a.requestId));
          break;
        default:
          break;
      }
    });
  }

  /** Finds reverted transactions sent to vaults (failed executions, approvals, proposals). */
  private async scanFailedExecutions(from: number, to: number, vaults: Set<string>) {
    const { provider, store } = this.opts;
    for (let n = from; n <= to; n++) {
      const block = await provider.getBlock(n, true);
      if (!block) continue;
      for (const tx of block.prefetchedTransactions) {
        if (!tx.to || !vaults.has(tx.to.toLowerCase())) continue;
        const receipt = await provider.getTransactionReceipt(tx.hash);
        if (!receipt || receipt.status !== 0) continue;
        let method = tx.data.slice(0, 10);
        let proposalId: number | null = null;
        try {
          const parsed = accountInterface.parseTransaction({ data: tx.data, value: tx.value });
          if (parsed) {
            method = parsed.name;
            if (["execute", "executeWithSignatures", "approve", "approveWithSignatures", "revoke", "cancel"].includes(parsed.name)) proposalId = Number(parsed.args[0]);
          }
        } catch {
          // unknown method
        }
        const vault = getAddress(tx.to);
        const inserted = store.run(
          "INSERT OR IGNORE INTO failed_executions(vault, tx, sender, method, proposal_id, block, timestamp) VALUES(?,?,?,?,?,?,?)",
          vault,
          tx.hash,
          getAddress(tx.from),
          method,
          proposalId,
          n,
          block.timestamp,
        );
        if (Number(inserted.changes) > 0) {
          store.run(
            "INSERT OR IGNORE INTO events(vault, source, name, args, proposal_id, block, log_index, tx, timestamp) VALUES(?,?,?,?,?,?,?,?,?)",
            vault,
            "tx",
            "TransactionFailed",
            JSON.stringify({ method, sender: getAddress(tx.from) }),
            proposalId,
            n,
            -1 - (tx.index ?? 0),
            tx.hash,
            block.timestamp,
          );
        }
      }
    }
  }

  /**
   * Re-reads a vault's configuration from the contract and corrects the index where it drifted.
   * Returns the differences found (the monitor alerts on them).
   */
  async reconcile(vault: string): Promise<string[]> {
    const { store, provider } = this.opts;
    const c = new Contract(vault, LithoVaultAccountAbi as never, provider);
    // At the last indexed block: the index lags the head by `confirmations`, which is not drift.
    const at = { blockTag: this.lastBlock };
    const [threshold, minHuman, epoch, count, [signers, types]] = await Promise.all([
      c.getFunction("threshold").staticCall(at),
      c.getFunction("minHumanApprovals").staticCall(at),
      c.getFunction("configEpoch").staticCall(at),
      c.getFunction("proposalCount").staticCall(at),
      c.getFunction("getSigners").staticCall(at),
    ]);
    const row = store.get<{ threshold: number; min_human: number; config_epoch: number; proposal_count: number; created_block: number }>(
      "SELECT threshold, min_human, config_epoch, proposal_count, created_block FROM vaults WHERE address = ?",
      vault,
    );
    if (!row) return [];
    const diffs: string[] = [];
    if (row.threshold !== Number(threshold)) diffs.push(`threshold ${row.threshold} → ${threshold}`);
    if (row.min_human !== Number(minHuman)) diffs.push(`minHuman ${row.min_human} → ${minHuman}`);
    if (row.config_epoch !== Number(epoch)) diffs.push(`epoch ${row.config_epoch} → ${epoch}`);
    // An overcount is self-correcting once the chain catches up; an undercount means this vault's
    // proposal/calls rows are actually missing (a gap in the event ingest) and must be backfilled,
    // not just have its counter raised, or a client reading those rows would still see too few.
    if (row.proposal_count !== Number(count)) diffs.push(`proposalCount ${row.proposal_count} → ${count}`);
    const indexed = store.all<{ signer: string; type: number }>("SELECT signer, type FROM signers WHERE vault = ? ORDER BY signer", vault);
    const actual = (signers as string[]).map((s, i) => ({ signer: getAddress(s), type: Number(types[i]) })).sort((a, b) => (a.signer < b.signer ? -1 : 1));
    if (JSON.stringify(indexed) !== JSON.stringify(actual)) diffs.push("signer set differs");
    if (diffs.length) {
      if (row.proposal_count < Number(count)) await this.backfillProposals(vault, row.created_block);
      store.transaction(() => {
        store.run("UPDATE vaults SET threshold = ?, min_human = ?, config_epoch = ?, proposal_count = ? WHERE address = ?", Number(threshold), Number(minHuman), Number(epoch), Number(count), vault);
        store.run("DELETE FROM signers WHERE vault = ?", vault);
        for (const s of actual) store.run("INSERT INTO signers(vault, signer, type, since_block) VALUES(?,?,?,?)", vault, s.signer, s.type, this.lastBlock);
      });
      this.log(`Reconciled ${vault}: ${diffs.join(", ")}`);
    }
    return diffs;
  }

  /**
   * Re-reads every `ProposalCreated` log for `vault` since its creation and replays it through the
   * normal per-log handling, so a gap in the original ingest (an undercounted `proposal_count`) is
   * filled in with the actual missing proposal and call rows, not just a corrected number.
   */
  private async backfillProposals(vault: string, createdBlock: number) {
    const topic = accountInterface.getEvent("ProposalCreated")!.topicHash;
    const logs = await this.opts.provider.getLogs({ address: vault, topics: [topic], fromBlock: createdBlock, toBlock: this.lastBlock });
    const vaults = new Set([vault.toLowerCase()]);
    for (const log of logs) await this.onLog(log, vaults);
  }
}
