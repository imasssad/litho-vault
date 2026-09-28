import { Store, connectShared } from "@litho-vault/indexer";
import { Monitor } from "./monitor";
import { emailNotifier, slackNotifier, telegramNotifier, webhookNotifier, type Notifier } from "./notifiers";
import type { Severity } from "./rules";

const env = (name: string) => process.env[name]?.trim() || undefined;
const severity = (name: string, fallback: Severity): Severity => {
  const v = env(name);
  if (!v) return fallback;
  if (!["info", "warning", "high", "critical"].includes(v)) throw new Error(`Invalid ${name}`);
  return v as Severity;
};

function notifiers(): Notifier[] {
  const out: Notifier[] = [];
  const slack = env("SLACK_WEBHOOK_URL");
  if (slack) out.push(slackNotifier(slack, severity("SLACK_MIN_SEVERITY", "warning")));
  const tgToken = env("TELEGRAM_BOT_TOKEN");
  const tgChat = env("TELEGRAM_CHAT_ID");
  if (tgToken && tgChat) out.push(telegramNotifier(tgToken, tgChat, severity("TELEGRAM_MIN_SEVERITY", "warning")));
  const smtp = env("SMTP_URL");
  const to = env("ALERT_EMAIL_TO");
  if (smtp && to) out.push(emailNotifier(smtp, env("ALERT_EMAIL_FROM") ?? "alerts@localhost", to.split(",").map((s) => s.trim()), severity("EMAIL_MIN_SEVERITY", "high")));
  const hook = env("WEBHOOK_URL");
  const secret = env("WEBHOOK_SECRET");
  if (hook && secret) out.push(webhookNotifier(hook, secret, severity("WEBHOOK_MIN_SEVERITY", "info")));
  return out;
}

function parseTokens(value: string | undefined): Record<string, bigint> {
  const out: Record<string, bigint> = {};
  for (const entry of (value ?? "").split(",").filter(Boolean)) {
    const [address, amount] = entry.split(":");
    if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address) || !amount || !/^\d+$/.test(amount)) throw new Error(`Invalid LARGE_TOKEN_THRESHOLDS entry ${entry}`);
    out[address.toLowerCase()] = BigInt(amount);
  }
  return out;
}

async function main() {
  const store = new Store(env("DB_PATH") ?? "./data/index.sqlite");
  const list = notifiers();
  if (!list.length) console.warn("No alert channel configured; alerts are only recorded in the database and the API");
  const log = (m: string) => console.log(new Date().toISOString(), m);
  const shared = await connectShared(env("REDIS_URL"), env("REDIS_PREFIX") ?? "litho-vault:", log);
  const monitor = new Monitor({
    store,
    shared,
    notifiers: list,
    explorerUrl: env("EXPLORER_URL") ?? "https://lithoscan.ai",
    maxDeliveryAgeSeconds: Number(env("MAX_DELIVERY_AGE_SECONDS") ?? 86_400),
    rules: {
      largeNative: BigInt(env("LARGE_NATIVE_WEI") ?? (10_000n * 10n ** 18n).toString()),
      largeTokens: parseTokens(env("LARGE_TOKEN_THRESHOLDS")),
      highRiskScore: Number(env("HIGH_RISK_SCORE") ?? 7000),
    },
    log,
  });
  const interval = Number(env("POLL_INTERVAL_MS") ?? 5000);
  let stopping = false;
  process.on("SIGTERM", () => (stopping = true));
  process.on("SIGINT", () => (stopping = true));
  console.log(`Monitor running with channels: ${list.map((n) => n.name).join(", ") || "none"}`);
  while (!stopping) {
    try {
      const r = await monitor.tick();
      if (r.alerts || r.failed) console.log(`Processed ${r.events} events: ${r.alerts} new alerts, ${r.delivered} delivered, ${r.failed} failed`);
    } catch (error) {
      console.error(new Date().toISOString(), "monitor pass failed:", (error as Error).message);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  store.close();
  await shared.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
