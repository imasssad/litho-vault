import { createClient } from "redis";

/**
 * State shared between API and monitor instances: rate-limit buckets, cached API responses and
 * leader locks. Backed by Redis when REDIS_URL is set, otherwise by process memory (single
 * instance, e.g. development and tests).
 */
export interface SharedState {
  readonly kind: "memory" | "redis";
  /** Token bucket: take `cost` tokens from `key` (capacity refilled per minute). False when empty. */
  take(key: string, cost: number, capacityPerMinute: number): Promise<boolean>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Acquire or renew a lock held by `owner`. False when another owner holds it. */
  lock(key: string, owner: string, ttlMs: number): Promise<boolean>;
  /** Liveness of the backing store (always true in memory). */
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

// ------------------------------------------------------------------------------------------------
// Memory
// ------------------------------------------------------------------------------------------------

export class MemoryState implements SharedState {
  readonly kind = "memory";
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly values = new Map<string, { value: string; until: number }>();
  private readonly locks = new Map<string, { owner: string; until: number }>();

  constructor(private readonly maxEntries = 50_000) {}

  async take(key: string, cost: number, capacityPerMinute: number): Promise<boolean> {
    const now = Date.now();
    const b = this.buckets.get(key) ?? { tokens: capacityPerMinute, at: now };
    b.tokens = Math.min(capacityPerMinute, b.tokens + ((now - b.at) / 60_000) * capacityPerMinute);
    b.at = now;
    // Re-insert so iteration order is least-recently-used first.
    this.buckets.delete(key);
    const ok = b.tokens >= cost;
    if (ok) b.tokens -= cost;
    this.buckets.set(key, b);
    this.evict(this.buckets);
    return ok;
  }

  async get(key: string): Promise<string | null> {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.until < Date.now()) {
      this.values.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.values.delete(key);
    this.values.set(key, { value, until: Date.now() + ttlSeconds * 1000 });
    this.evict(this.values);
  }

  async lock(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const held = this.locks.get(key);
    if (held && held.owner !== owner && held.until > now) return false;
    this.locks.set(key, { owner, until: now + ttlMs });
    return true;
  }

  async ping() {
    return true;
  }

  async close() {}

  private evict(map: Map<string, unknown>) {
    if (map.size <= this.maxEntries) return;
    let n = 0;
    for (const key of map.keys()) {
      if (n++ >= Math.ceil(this.maxEntries / 5)) break;
      map.delete(key);
    }
  }
}

// ------------------------------------------------------------------------------------------------
// Redis
// ------------------------------------------------------------------------------------------------

// Atomic token bucket. KEYS[1] bucket; ARGV: cost, capacity per minute, now (ms).
const TAKE = `
local b = redis.call('HMGET', KEYS[1], 't', 'a')
local cap = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local tokens = tonumber(b[1]) or cap
local at = tonumber(b[2]) or now
tokens = math.min(cap, tokens + (math.max(0, now - at) / 60000) * cap)
local ok = 0
if tokens >= tonumber(ARGV[1]) then tokens = tokens - tonumber(ARGV[1]); ok = 1 end
redis.call('HSET', KEYS[1], 't', tostring(tokens), 'a', tostring(now))
redis.call('PEXPIRE', KEYS[1], 120000)
return ok`;

// Acquire the lock, or extend it when the caller already holds it. KEYS[1] lock; ARGV: owner, ttl ms.
const LOCK = `
local holder = redis.call('GET', KEYS[1])
if holder == false then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
elseif holder == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0`;

function makeClient(url: string) {
  return createClient({
    url,
    socket: {
      connectTimeout: 5_000,
      // Back off up to 5 s between reconnection attempts; never give up while running.
      reconnectStrategy: (retries: number) => Math.min(250 * 2 ** retries, 5_000),
    },
  });
}

type Client = ReturnType<typeof makeClient>;

export class RedisState implements SharedState {
  readonly kind = "redis";

  private constructor(
    private readonly client: Client,
    private readonly prefix: string,
  ) {}

  /** Connects (and fails fast when Redis is unreachable at start-up). */
  static async connect(url: string, prefix = "litho-vault:", log: (m: string) => void = () => {}): Promise<RedisState> {
    const client = makeClient(url);
    let lastError = "";
    client.on("error", (error: Error) => {
      if (error.message !== lastError) log(`redis: ${error.message}`);
      lastError = error.message;
    });
    client.on("ready", () => {
      if (lastError) log("redis: reconnected");
      lastError = "";
    });
    await client.connect();
    return new RedisState(client, prefix);
  }

  private k(key: string) {
    return `${this.prefix}${key}`;
  }

  async take(key: string, cost: number, capacityPerMinute: number): Promise<boolean> {
    const result = await this.client.eval(TAKE, { keys: [this.k(`rl:${key}`)], arguments: [String(cost), String(capacityPerMinute), String(Date.now())] });
    return Number(result) === 1;
  }

  async get(key: string): Promise<string | null> {
    const value = await this.client.get(this.k(key));
    return value === null ? null : String(value);
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.client.set(this.k(key), value, { expiration: { type: "EX", value: Math.max(1, Math.round(ttlSeconds)) } });
  }

  async lock(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const result = await this.client.eval(LOCK, { keys: [this.k(`lock:${key}`)], arguments: [owner, String(Math.round(ttlMs))] });
    return Number(result) === 1;
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.client.ping()) === "PONG";
    } catch {
      return false;
    }
  }

  async close() {
    await this.client.close();
  }
}

/** Redis when a URL is given, otherwise process memory. */
export async function connectShared(url: string | undefined, prefix?: string, log?: (m: string) => void): Promise<SharedState> {
  if (!url) return new MemoryState();
  if (!/^rediss?:\/\//.test(url)) throw new Error("REDIS_URL must start with redis:// or rediss://");
  return RedisState.connect(url, prefix, log);
}
