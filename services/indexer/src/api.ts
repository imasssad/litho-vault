import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Contract, getAddress, isAddress, type JsonRpcProvider } from "ethers";
import {
  LithoVaultAccountAbi,
  approvalSigners,
  emptyBundle,
  parseBundle,
  receiptHash,
  serializeBundle,
  sortSignatures,
  verifyBundle,
  type ProvenanceReceipt,
  type SignerType,
} from "@litho-vault/sdk";
import type { Store } from "./db";
import { MemoryState, type SharedState } from "./shared";

export interface ApiOptions {
  store: Store;
  provider: JsonRpcProvider;
  chainId: bigint;
  /** Origins allowed to call the API from browsers; empty = any origin (read-only data). */
  corsOrigins?: string[];
  /** Requests per minute per client address. */
  rateLimit?: number;
  maxBodyBytes?: number;
  /**
   * Number of reverse proxies in front of the API that append to X-Forwarded-For. 0 (default)
   * ignores the header, so clients cannot spoof their address; behind one TLS proxy use 1.
   */
  trustProxyHops?: number;
  /** Rate-limit buckets and the response cache; Redis in production, memory by default. */
  shared?: SharedState;
  /** Lifetime of cached read responses (they are also keyed by the last indexed block). */
  cacheSeconds?: number;
  log?: (message: string) => void;
  /** Extra fields for /health, such as whether the RPC is reachable. */
  health?: () => Record<string, unknown>;
}

/** The client address for rate limiting: the socket, or the Nth-from-right X-Forwarded-For hop. */
export function clientAddress(req: Pick<IncomingMessage, "headers" | "socket">, trustProxyHops = 0): string {
  const socket = req.socket.remoteAddress ?? "unknown";
  if (trustProxyHops <= 0) return socket;
  const header = req.headers["x-forwarded-for"];
  const hops = (Array.isArray(header) ? header.join(",") : header ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  return hops[hops.length - trustProxyHops] ?? hops[0] ?? socket;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ID = /^\d{1,18}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;

const toJson = (body: unknown) => JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}, raw?: string) {
  const json = raw ?? toJson(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    ...headers,
  });
  res.end(json);
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const type = req.headers["content-type"] ?? "";
  if (!type.startsWith("application/json")) throw new HttpError(415, "Content-Type must be application/json");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "Request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function param(value: string | undefined, pattern: RegExp, name: string): string {
  if (!value || !pattern.test(value)) throw new HttpError(400, `Invalid ${name}`);
  return value;
}

function limitParam(url: URL, max = 500, fallback = 100): number {
  const raw = url.searchParams.get("limit");
  if (raw === null) return fallback;
  if (!/^\d{1,4}$/.test(raw)) throw new HttpError(400, "Invalid limit");
  return Math.min(max, Math.max(1, Number(raw)));
}

/**
 * Read API over the index, plus two small write endpoints that only accept data the chain can
 * verify: off-chain approval signatures (checked against the vault's digest and signer set) and
 * AI provenance receipts (accepted only when an on-chain assessment commits to their hash).
 */
export function createApi(opts: ApiOptions): Server {
  const { store, provider } = opts;
  const rateLimit = opts.rateLimit ?? 300;
  const maxBody = opts.maxBodyBytes ?? 64 * 1024;
  const shared = opts.shared ?? new MemoryState();
  const cacheSeconds = opts.cacheSeconds ?? 15;
  const log = opts.log ?? (() => {});
  // If the shared store is unreachable, serve cached reads rather than refuse everyone (fail
  // open), and say so — but rate limiting falls back to a local, per-process token bucket instead
  // of unconditionally allowing every request, so an outage cannot be used to bypass quotas.
  let storeDown = false;
  const guarded = async <T>(what: string, fn: () => Promise<T>, fallback: () => Promise<T> | T): Promise<T> => {
    try {
      const value = await fn();
      if (storeDown) log(`shared store recovered (${what})`);
      storeDown = false;
      return value;
    } catch (error) {
      if (!storeDown) log(`shared store unavailable (${what}): ${(error as Error).message}`);
      storeDown = true;
      return fallback();
    }
  };
  const localLimiter = new MemoryState();
  const allow = (ip: string, cost = 1) =>
    guarded("rate limit", () => shared.take(`ip:${ip}`, cost, rateLimit), () => localLimiter.take(`ip:${ip}`, cost, rateLimit));

  const cors = (req: IncomingMessage): Record<string, string> => {
    const origin = req.headers.origin;
    if (!origin) return {};
    if (!opts.corsOrigins?.length) return { "access-control-allow-origin": "*" };
    return opts.corsOrigins.includes(origin) ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
  };

  const vaultRow = (address: string) => {
    const v = store.get("SELECT * FROM vaults WHERE address = ?", getAddress(address));
    if (!v) throw new HttpError(404, "Vault not indexed");
    return v;
  };

  type Route = {
    method: string;
    pattern: RegExp;
    /** Read-only data that changes only when a block is indexed: safe to cache per block. */
    cache?: boolean;
    handler: (m: RegExpMatchArray, url: URL, req: IncomingMessage) => Promise<unknown> | unknown;
  };
  const routes: Route[] = [
    {
      method: "GET",
      pattern: /^\/health$/,
      handler: async () => ({
        ok: true,
        lastBlock: Number(store.getMeta("lastBlock") ?? -1),
        chainId: opts.chainId.toString(),
        cache: shared.kind,
        cacheReachable: await shared.ping(),
        ...opts.health?.(),
      }),
    },
    {
      method: "GET",
      pattern: /^\/v1\/vaults\/([^/]+)$/,
      cache: true,
      handler: (m) => {
        const address = param(m[1], ADDRESS, "address");
        const vault = vaultRow(address);
        const signers = store.all("SELECT signer, type, since_block FROM signers WHERE vault = ? ORDER BY signer", getAddress(address));
        const policy = store.all<{ key: string; value: string; block: number }>("SELECT key, value, block FROM policy WHERE vault = ? ORDER BY key", getAddress(address));
        return { vault, signers, policy: policy.map((p) => ({ ...p, value: JSON.parse(p.value) })) };
      },
    },
    {
      // Native LithoVM (Lithic) token movements, kept apart from /events because they are not
      // vault contract events: nothing is emitted on the token or the vault, only one JSON log on
      // the LithoVM gateway. Amounts are decimal strings; a u256 does not fit a JSON number.
      method: "GET",
      pattern: /^\/v1\/vaults\/([^/]+)\/lithic$/,
      cache: true,
      handler: (m, url) => {
        const address = getAddress(param(m[1], ADDRESS, "address"));
        const rows = store.all<{ token: string; sender: string; recipient: string; amount: string; direction: string; block: number; log_index: number; event_index: number; tx: string; timestamp: number }>(
          "SELECT * FROM lithic_transfers WHERE vault = ? ORDER BY block DESC, log_index DESC, event_index DESC LIMIT ?",
          address,
          limitParam(url),
        );
        return {
          transfers: rows.map((r) => ({
            token: r.token,
            from: r.sender,
            to: r.recipient,
            amount: r.amount,
            direction: r.direction,
            blockNumber: r.block,
            logIndex: r.log_index,
            eventIndex: r.event_index,
            transactionHash: r.tx,
            timestamp: r.timestamp,
          })),
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/v1\/vaults\/([^/]+)\/events$/,
      cache: true,
      handler: (m, url) => {
        const address = getAddress(param(m[1], ADDRESS, "address"));
        const before = url.searchParams.get("before");
        if (before !== null && !ID.test(before)) throw new HttpError(400, "Invalid cursor");
        // The cursor is the last event's seq, but seq follows insertion, not chain order (reverted
        // transactions are stored after their range's logs): continue after that event's position.
        const at = before === null ? undefined : store.get<{ block: number; log_index: number }>("SELECT block, log_index FROM events WHERE vault = ? AND seq = ?", address, Number(before));
        if (before !== null && !at) throw new HttpError(410, "Cursor no longer exists (chain reorganization); reload the history");
        const rows = store.all<{ seq: number; source: string; name: string; args: string; proposal_id: number | null; block: number; log_index: number; tx: string; timestamp: number }>(
          `SELECT * FROM events WHERE vault = ? ${at ? "AND (block, log_index) < (?, ?)" : ""} ORDER BY block DESC, log_index DESC LIMIT ?`,
          ...(at ? [address, at.block, at.log_index, limitParam(url)] : [address, limitParam(url)]),
        );
        return {
          events: rows.map((r) => ({
            source: r.source,
            name: r.name,
            args: JSON.parse(r.args),
            proposalId: r.proposal_id === null ? null : String(r.proposal_id),
            blockNumber: r.block,
            logIndex: r.log_index,
            transactionHash: r.tx,
            timestamp: r.timestamp,
            cursor: r.seq,
          })),
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/v1\/vaults\/([^/]+)\/proposals$/,
      cache: true,
      handler: (m, url) => {
        const address = getAddress(param(m[1], ADDRESS, "address"));
        const status = url.searchParams.get("status");
        if (status !== null && !["pending", "executed", "cancelled", "stale"].includes(status)) throw new HttpError(400, "Invalid status");
        const proposals = store.all(
          `SELECT * FROM proposals WHERE vault = ? ${status ? "AND status = ?" : ""} ORDER BY id DESC LIMIT ?`,
          ...(status ? [address, status, limitParam(url)] : [address, limitParam(url)]),
        );
        return { proposals };
      },
    },
    {
      method: "GET",
      pattern: /^\/v1\/vaults\/([^/]+)\/proposals\/(\d+)$/,
      cache: true,
      handler: (m) => {
        const address = getAddress(param(m[1], ADDRESS, "address"));
        const id = Number(param(m[2], ID, "proposal id"));
        const proposal = store.get("SELECT * FROM proposals WHERE vault = ? AND id = ?", address, id);
        if (!proposal) throw new HttpError(404, "Proposal not indexed");
        return {
          proposal,
          calls: store.all("SELECT idx, target, value, data FROM calls WHERE vault = ? AND proposal_id = ? ORDER BY idx", address, id),
          approvals: store.all("SELECT signer, approved, block, tx FROM approvals WHERE vault = ? AND proposal_id = ?", address, id),
          assessment: store.get("SELECT risk, recommendation, receipt_hash, expires_at, block, tx FROM ai_assessments WHERE vault = ? AND proposal_id = ?", address, id) ?? null,
          note: "Index data for display. Approvals and readiness are authoritative only when read from the vault contract.",
        };
      },
    },
    {
      method: "GET",
      pattern: /^\/v1\/vaults\/([^/]+)\/recovery$/,
      cache: true,
      handler: (m) => ({ requests: store.all("SELECT * FROM recovery_requests WHERE vault = ? ORDER BY id DESC", getAddress(param(m[1], ADDRESS, "address"))) }),
    },
    {
      method: "GET",
      pattern: /^\/v1\/vaults\/([^/]+)\/agents$/,
      cache: true,
      handler: (m, url) => ({
        activity: store.all("SELECT agent, kind, proposal_id, detail, block, tx FROM agent_activity WHERE vault = ? ORDER BY block DESC LIMIT ?", getAddress(param(m[1], ADDRESS, "address")), limitParam(url)).map((r) => ({
          ...r,
          detail: JSON.parse(String(r.detail)),
        })),
      }),
    },
    {
      method: "GET",
      pattern: /^\/v1\/vaults\/([^/]+)\/alerts$/,
      handler: (m, url) => ({ alerts: store.all("SELECT id, rule, severity, title, detail, block, tx, created_at FROM alerts WHERE vault = ? ORDER BY id DESC LIMIT ?", getAddress(param(m[1], ADDRESS, "address")), limitParam(url)) }),
    },
    {
      method: "GET",
      pattern: /^\/v1\/signers\/([^/]+)\/vaults$/,
      cache: true,
      handler: (m) => ({
        vaults: store
          .all<{ address: string; created_block: number; type: number }>(
            "SELECT v.address, v.created_block, s.type FROM signers s JOIN vaults v ON v.address = s.vault WHERE s.signer = ? ORDER BY v.created_block DESC",
            getAddress(param(m[1], ADDRESS, "address")),
          )
          .map((r) => ({ address: r.address, createdBlock: r.created_block, signerType: r.type })),
      }),
    },
    {
      method: "GET",
      pattern: /^\/v1\/vaults\/([^/]+)\/proposals\/(\d+)\/signatures$/,
      handler: async (m) => {
        const address = getAddress(param(m[1], ADDRESS, "address"));
        const id = BigInt(param(m[2], ID, "proposal id"));
        const vault = new Contract(address, LithoVaultAccountAbi as never, provider);
        const [digest, p] = await Promise.all([vault.getFunction("approvalDigest").staticCall(id), vault.getFunction("proposal").staticCall(id)]);
        const rows = store.all<{ signer: string; signature: string }>("SELECT signer, signature FROM signatures WHERE vault = ? AND proposal_id = ? AND digest = ?", address, Number(id), String(digest).toLowerCase());
        const bundle = { ...emptyBundle({ chainId: opts.chainId, vault: address, proposalId: id, configEpoch: BigInt(p.configEpoch), digest }), signatures: sortSignatures(rows) };
        return JSON.parse(serializeBundle(bundle));
      },
    },
    {
      method: "POST",
      pattern: /^\/v1\/signatures$/,
      handler: async (_m, _url, req) => {
        const bundle = parseBundle(await readBody(req, maxBody));
        if (BigInt(bundle.chainId) !== opts.chainId) throw new HttpError(400, "Wrong chain");
        vaultRow(bundle.vault);
        const vault = new Contract(bundle.vault, LithoVaultAccountAbi as never, provider);
        const id = BigInt(bundle.proposalId);
        const [digest, p, [signers, types]] = await Promise.all([
          vault.getFunction("approvalDigest").staticCall(id),
          vault.getFunction("proposal").staticCall(id),
          vault.getFunction("getSigners").staticCall(),
        ]);
        if (Number(p.status) !== 1) throw new HttpError(409, "Proposal is not pending");
        const current = approvalSigners((signers as string[]).map((address, i) => ({ address, type: Number(types[i]) as SignerType })));
        const identity = { chainId: opts.chainId, vault: bundle.vault, proposalId: id, configEpoch: BigInt(p.configEpoch), digest };
        const check = await verifyBundle(provider, bundle, identity, current);
        const now = Math.floor(Date.now() / 1000);
        store.transaction(() => {
          for (const s of check.valid) {
            store.run(
              "INSERT INTO signatures(vault, proposal_id, signer, signature, digest, config_epoch, received_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(vault, proposal_id, signer) DO UPDATE SET signature = excluded.signature, digest = excluded.digest, config_epoch = excluded.config_epoch, received_at = excluded.received_at",
              bundle.vault,
              Number(id),
              s.signer,
              s.signature,
              String(digest).toLowerCase(),
              Number(p.configEpoch),
              now,
            );
          }
        });
        return { accepted: check.valid.map((s) => s.signer), rejected: check.invalid };
      },
    },
    {
      method: "GET",
      pattern: /^\/v1\/ai\/receipts\/([^/]+)$/,
      handler: (m) => {
        const row = store.get<{ body: string }>("SELECT body FROM receipts WHERE receipt_hash = ?", param(m[1], HASH, "receipt hash").toLowerCase());
        if (!row) throw new HttpError(404, "Receipt not found");
        return JSON.parse(row.body);
      },
    },
    {
      method: "POST",
      pattern: /^\/v1\/ai\/receipts$/,
      handler: async (_m, _url, req) => {
        let receipt: ProvenanceReceipt;
        try {
          receipt = JSON.parse(await readBody(req, maxBody)) as ProvenanceReceipt;
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, "Invalid JSON");
        }
        if (receipt?.kind !== "litho-vault-ai-receipt" || typeof receipt.account !== "string" || !isAddress(receipt.account)) throw new HttpError(400, "Not a provenance receipt");
        const hash = receiptHash(receipt).toLowerCase();
        // Only receipts an on-chain assessment commits to are stored (no free storage for spam).
        const committed = store.get("SELECT 1 FROM ai_assessments WHERE lower(receipt_hash) = ?", hash);
        if (!committed) throw new HttpError(404, "No on-chain assessment commits to this receipt");
        store.run("INSERT OR IGNORE INTO receipts(receipt_hash, body, received_at) VALUES(?,?,?)", hash, JSON.stringify(receipt), Math.floor(Date.now() / 1000));
        return { receiptHash: hash };
      },
    },
  ];

  return createServer(async (req, res) => {
    const headers = cors(req);
    try {
      const ip = clientAddress(req, opts.trustProxyHops);
      if (req.method === "OPTIONS") {
        res.writeHead(204, { ...headers, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" });
        return res.end();
      }
      if (!(await allow(ip, req.method === "POST" ? 5 : 1))) throw new HttpError(429, "Too many requests");
      const url = new URL(req.url ?? "/", "http://localhost");
      for (const route of routes) {
        if (route.method !== req.method) continue;
        const m = url.pathname.match(route.pattern);
        if (!m) continue;
        if (!route.cache) return send(res, 200, await route.handler(m, url, req), headers);
        // Keyed by the last indexed block: a new block makes every older entry unreachable.
        const key = `api:${opts.chainId}:${store.getMeta("lastBlock") ?? -1}:${url.pathname}${url.search}`;
        const hit = await guarded("cache read", () => shared.get(key), () => null);
        if (hit !== null) return send(res, 200, null, { ...headers, "x-cache": "hit" }, hit);
        const json = toJson(await route.handler(m, url, req));
        await guarded("cache write", () => shared.set(key, json, cacheSeconds), () => undefined);
        return send(res, 200, null, { ...headers, "x-cache": "miss" }, json);
      }
      throw new HttpError(404, "Not found");
    } catch (error) {
      if (error instanceof HttpError) return send(res, error.status, { error: error.message }, headers);
      const message = (error as Error).message ?? "";
      // Validation errors from the SDK parsers are client errors; anything else stays generic.
      if (/approvals file|Invalid|signature/i.test(message)) return send(res, 400, { error: message.slice(0, 200) }, headers);
      return send(res, 500, { error: "Internal error" }, headers);
    }
  });
}
