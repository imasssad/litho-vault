import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer as netServer, type AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryState, RedisState, Store, connectShared, createApi, type SharedState } from "../src";

// A real Redis for the Redis-backed cases (skipped when redis-server is not installed).
const hasRedis = spawnSync("redis-server", ["--version"]).status === 0;
let redis: ChildProcess | undefined;
let redisUrl = "";

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = netServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

async function startRedis() {
  const port = await freePort();
  redis = spawn("redis-server", ["--port", String(port), "--save", "", "--appendonly", "no", "--requirepass", "test-secret"], { stdio: "ignore" });
  redisUrl = `redis://:test-secret@127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      const s = await RedisState.connect(redisUrl);
      await s.close();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("redis-server did not start");
}

beforeAll(async () => {
  if (hasRedis) await startRedis();
});
afterAll(() => {
  redis?.kill("SIGTERM");
});

const backends: [string, () => Promise<SharedState>][] = [["memory", async () => new MemoryState()]];
if (hasRedis) backends.push(["redis", () => RedisState.connect(redisUrl, `t${Date.now()}:`)]);

describe.each(backends)("shared state (%s)", (_name, make) => {
  it("token bucket: allows the capacity, then refuses, per key", async () => {
    const s = await make();
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await s.take("a", 1, 3));
    expect(results).toEqual([true, true, true, false]);
    expect(await s.take("b", 1, 3)).toBe(true);
    expect(await s.take("c", 5, 3)).toBe(false);
    await s.close();
  });

  it("values expire", async () => {
    const s = await make();
    await s.set("k", "v", 1);
    expect(await s.get("k")).toBe("v");
    expect(await s.get("missing")).toBeNull();
    await new Promise((r) => setTimeout(r, 1_100));
    expect(await s.get("k")).toBeNull();
    await s.close();
  });

  it("lock: one owner at a time, renewable, taken over after expiry", async () => {
    const s = await make();
    expect(await s.lock("leader", "a", 300)).toBe(true);
    expect(await s.lock("leader", "b", 300)).toBe(false);
    expect(await s.lock("leader", "a", 300)).toBe(true); // renewal
    await new Promise((r) => setTimeout(r, 350));
    expect(await s.lock("leader", "b", 300)).toBe(true);
    expect(await s.lock("leader", "a", 300)).toBe(false);
    expect(await s.ping()).toBe(true);
    await s.close();
  });
});

describe("connectShared", () => {
  it("uses memory without a URL and refuses other schemes", async () => {
    expect((await connectShared(undefined)).kind).toBe("memory");
    await expect(connectShared("http://127.0.0.1:6379")).rejects.toThrow(/REDIS_URL/);
  });
});

describe.each(backends)("API with shared state (%s)", (name, make) => {
  const VAULT = "0x1111111111111111111111111111111111111111";
  let store: Store;
  let server: Server;
  let base: string;
  let shared: SharedState;

  beforeAll(async () => {
    store = new Store();
    store.run(
      "INSERT INTO vaults(address, creator, salt, created_block, created_tx, threshold, min_human, updated_block) VALUES(?,?,?,?,?,?,?,?)",
      VAULT,
      VAULT,
      "0x00",
      1,
      "0x00",
      2,
      1,
      1,
    );
    store.setMeta("lastBlock", "10");
    shared = await make();
    // The provider is not used by the read routes exercised here.
    server = createApi({ store, provider: null as never, chainId: 31337n, shared, rateLimit: 1000 });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await shared.close().catch(() => undefined);
  });

  it("caches read responses per indexed block", async () => {
    const first = await fetch(`${base}/v1/vaults/${VAULT}`);
    expect(first.headers.get("x-cache")).toBe("miss");
    const second = await fetch(`${base}/v1/vaults/${VAULT}`);
    expect(second.headers.get("x-cache")).toBe("hit");
    expect(await second.json()).toEqual(await first.json());
    // A newly indexed block makes the cached copy stale: the next read is fresh.
    store.run("UPDATE vaults SET threshold = 3 WHERE address = ?", VAULT);
    store.setMeta("lastBlock", "11");
    const third = await fetch(`${base}/v1/vaults/${VAULT}`);
    expect(third.headers.get("x-cache")).toBe("miss");
    expect(((await third.json()) as { vault: { threshold: number } }).vault.threshold).toBe(3);
  });

  it("never caches health or errors", async () => {
    const health = await fetch(`${base}/health`);
    expect(health.headers.get("x-cache")).toBeNull();
    expect(await health.json()).toMatchObject({ ok: true, cache: name, cacheReachable: true });
    const missing = await fetch(`${base}/v1/vaults/0x2222222222222222222222222222222222222222`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-cache")).toBeNull();
  });
});

describe.runIf(hasRedis)("Redis outage", () => {
  it("the API keeps serving (rate limit and cache fail open) and reports it in /health", async () => {
    const port = await freePort();
    const child = spawn("redis-server", ["--port", String(port), "--save", "", "--appendonly", "no"], { stdio: "ignore" });
    let shared: SharedState | undefined;
    for (let i = 0; i < 50 && !shared; i++) {
      shared = await RedisState.connect(`redis://127.0.0.1:${port}`).catch(async () => {
        await new Promise((r) => setTimeout(r, 100));
        return undefined;
      });
    }
    const store = new Store();
    store.setMeta("lastBlock", "1");
    const logs: string[] = [];
    const server = createApi({ store, provider: null as never, chainId: 31337n, shared: shared!, log: (m) => logs.push(m) });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect((await fetch(`${base}/health`)).status).toBe(200);

    child.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 300));
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, cache: "redis", cacheReachable: false });
    expect(logs.some((l) => l.includes("shared store unavailable"))).toBe(true);

    await new Promise<void>((r) => server.close(() => r()));
    await shared!.close().catch(() => undefined);
  });
});
