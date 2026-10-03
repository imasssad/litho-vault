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

async function main() {
  const provider = new JsonRpcProvider(env("RPC_URL", "https://rpc-mainnet.litho.ai"), undefined, { staticNetwork: true, cacheTimeout: -1 });
  const { chainId } = await provider.getNetwork();
  const expected = BigInt(env("CHAIN_ID", "9005"));
  if (chainId !== expected) throw new Error(`RPC is on chain ${chainId}, expected ${expected}`);
  const store = new Store(env("DB_PATH", "./data/index.sqlite"));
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
    factory: address("FACTORY"),
    aiGuard,
    recoveryGuard: address("RECOVERY_GUARD"),
    freezeGuard,
    startBlock: Number(env("START_BLOCK", "0")),
    confirmations: Number(env("CONFIRMATIONS", "3")),
    batchSize: Number(env("BATCH_SIZE", "2000")),
    log: (m) => console.log(new Date().toISOString(), m),
  });
  const port = Number(env("PORT", "8080"));
  const log = (m: string) => console.log(new Date().toISOString(), m);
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
  });
  api.listen(port, env("HOST", "0.0.0.0"), () => console.log(`Indexer API on :${port} (chain ${chainId})`));

  const interval = Number(env("POLL_INTERVAL_MS", "4000"));
  const reconcileEvery = Number(env("RECONCILE_EVERY", "150"));
  let passes = 0;
  let stopping = false;
  const stop = () => {
    stopping = true;
    api.close();
    void shared.close();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  while (!stopping) {
    try {
      const r = await indexer.syncOnce();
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
      console.error(new Date().toISOString(), "sync failed:", redactUrls((error as Error).message));
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  store.close();
}

main().catch((error) => {
  console.error(redactUrls(String((error as Error)?.stack ?? error)));
  process.exit(1);
});
