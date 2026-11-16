import { Contract, JsonRpcProvider, getAddress } from "ethers";
import { createApi } from "./api";
import { Store } from "./db";
import { Indexer, redactUrls } from "./indexer";
import { connectShared } from "./shared";

function env(name: string, fallback?: string): string {
  const v = process.env[name]?.trim() || fallback;
  if (v === undefined) throw new Error(`Missing ${name}`);
  return v;
}

function address(name: string): string {
  const v = env(name);
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`Invalid address in ${name}`);
  return v;
}

/**
 * One or more addresses, comma-separated. FACTORY takes a list because a chain carries more than
 * one factory while a migration is under way: the contracts have no upgrade path, so vaults stay
 * with the factory that created them and following only the newest would drop the rest.
 */
function addresses(name: string): string[] {
  const list = env(name)
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (list.length === 0) throw new Error(`${name} is empty`);
  for (const v of list) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`Invalid address in ${name}: ${v}`);
  }
  return list;
}

/** The system contracts are deployed when FACTORY, AI_GUARD and RECOVERY_GUARD are all set. */
function contractsConfigured(): boolean {
  const set = ["FACTORY", "AI_GUARD", "RECOVERY_GUARD"].filter((k) => process.env[k]?.trim());
  if (set.length > 0 && set.length < 3) throw new Error("Set FACTORY, AI_GUARD and RECOVERY_GUARD together (or none, before the contracts are deployed)");
  return set.length === 3;
}

const log = (m: string) => console.log(new Date().toISOString(), m);

/**
 * Waits until the RPC answers, retrying with backoff: a node outage must not take the API down (it
 * still serves what is already indexed). An RPC on the wrong chain is a configuration error and stops.
 */
async function waitForChain(provider: JsonRpcProvider, expected: bigint, isStopping: () => boolean) {
  for (let attempt = 1, delay = 2_000; !isStopping(); attempt++, delay = Math.min(delay * 2, 60_000)) {
    let chainId: bigint;
    try {
      chainId = BigInt(await provider.send("eth_chainId", []));
    } catch (error) {
      log(`RPC unreachable (attempt ${attempt}), retrying in ${delay / 1000}s: ${redactUrls((error as Error).message).slice(0, 300)}`);
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    if (chainId !== expected) throw new Error(`RPC is on chain ${chainId}, expected ${expected}`);
    if (attempt > 1) log("RPC reachable again");
    return;
  }
}

async function main() {
  const chainId = BigInt(env("CHAIN_ID", "9005"));
  // The chain is given, not detected: detection fails (and would stop startup) while the RPC is down.
  const provider = new JsonRpcProvider(env("RPC_URL", "https://rpc-mainnet.litho.ai"), Number(chainId), { staticNetwork: true, cacheTimeout: -1 });
  const store = new Store(env("DB_PATH", "./data/index.sqlite"));
  const deployed = contractsConfigured();
  const status: { rpc: "connecting" | "ok" | "unreachable"; lastSyncError: string | null } = { rpc: "connecting", lastSyncError: null };
  const port = Number(env("PORT", "8080"));
  const shared = await connectShared(process.env.REDIS_URL?.trim() || undefined, env("REDIS_PREFIX", "litho-vault:"), log);
  log(`Shared state: ${shared.kind}`);
  const api = createApi({
    shared,
    cacheSeconds: Number(env("API_CACHE_SECONDS", "15")),
    log,
    store,
    provider,
    chainId,
    corsOrigins: env("CORS_ORIGINS", "").split(",").map((s) => s.trim()).filter(Boolean),
    rateLimit: Number(env("RATE_LIMIT_PER_MINUTE", "300")),
    trustProxyHops: Number(env("TRUST_PROXY_HOPS", "0")),
    health: () => ({ rpc: status.rpc, lastSyncError: status.lastSyncError, contracts: deployed ? "deployed" : "not deployed" }),
  });
  api.listen(port, env("HOST", "0.0.0.0"), () => console.log(`Indexer API on :${port} (chain ${chainId})`));

  let stopping = false;
  const stop = () => {
    stopping = true;
    api.close();
    void shared.close();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  await waitForChain(provider, chainId, () => stopping);
  if (stopping) return store.close();
  status.rpc = "ok";
  if (!deployed) {
    // Before the system contracts are deployed there is nothing to index: the API stays up and
    // /health says so. Restart with the addresses once they are published.
    log("No contract addresses configured (not deployed yet): serving the API, indexing nothing");
    await new Promise<void>((resolve) => process.once("SIGTERM", resolve).once("SIGINT", resolve));
    return store.close();
  }
  const aiGuard = address("AI_GUARD");
  // The emergency freeze guard is wired into the AI guard; older deployments have none.
  const freezeGuard = await new Contract(aiGuard, ["function freezeGuard() view returns (address)"], provider)
    .getFunction("freezeGuard")
    .staticCall()
    .then((a: string) => getAddress(a))
    .catch(() => undefined);
  const indexer = new Indexer({
    provider,
    store,
    factory: addresses("FACTORY"),
    aiGuard,
    recoveryGuard: address("RECOVERY_GUARD"),
    freezeGuard,
    startBlock: Number(env("START_BLOCK", "0")),
    confirmations: Number(env("CONFIRMATIONS", "3")),
    batchSize: Number(env("BATCH_SIZE", "2000")),
    log,
  });

  const interval = Number(env("POLL_INTERVAL_MS", "4000"));
  const reconcileEvery = Number(env("RECONCILE_EVERY", "150"));
  let passes = 0;
  while (!stopping) {
    try {
      const r = await indexer.syncOnce();
      status.rpc = "ok";
      status.lastSyncError = null;
      if (r.events) console.log(`Indexed blocks ${r.from}–${r.to}: ${r.events} events`);
      if (++passes % reconcileEvery === 0) {
        for (const { address: vault } of store.all<{ address: string }>("SELECT address FROM vaults")) {
          const diffs = await indexer.reconcile(vault);
          if (diffs.length) {
            store.run(
              "INSERT OR IGNORE INTO alerts(rule, severity, vault, title, detail, dedupe_key, created_at) VALUES(?,?,?,?,?,?,?)",
              "index-drift",
              "warning",
              vault,
              "Index differed from contract state",
              diffs.join("; "),
              `drift:${vault}:${store.getMeta("lastBlock")}`,
              Math.floor(Date.now() / 1000),
            );
          }
        }
      }
    } catch (error) {
      const message = redactUrls((error as Error).message);
      status.rpc = "unreachable";
      status.lastSyncError = message.slice(0, 300);
      console.error(new Date().toISOString(), "sync failed:", message);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  store.close();
}

main().catch((error) => {
  console.error(redactUrls(String((error as Error)?.stack ?? error)));
  process.exit(1);
});
