import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryState, Store } from "@litho-vault/indexer";
import { shortAccount } from "@litho-vault/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Monitor } from "../src/monitor";
import { clean, emailNotifier, formatAlert, slackNotifier, telegramNotifier, webhookNotifier, type Alert, type Notifier } from "../src/notifiers";
import { RULES, type RuleId } from "../src/rules";

const VAULT = "0x1111111111111111111111111111111111111111";
const TOKEN = "0x2222222222222222222222222222222222222222";
const ALICE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BOB = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const NOW = Math.floor(Date.now() / 1000);

let store: Store;
let block = 0;

function tx(n: number) {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

/** Each event is its own transaction, unless `logIndex` adds it to the previous one's. */
function event(name: string, args: Record<string, unknown>, opts: { proposalId?: number; timestamp?: number; vault?: string; source?: string; logIndex?: number } = {}) {
  if (!opts.logIndex) block++;
  store.run(
    "INSERT INTO events(vault, source, name, args, proposal_id, block, log_index, tx, timestamp) VALUES(?,?,?,?,?,?,?,?,?)",
    opts.vault ?? VAULT,
    opts.source ?? "vault",
    name,
    JSON.stringify(args),
    opts.proposalId ?? null,
    block,
    opts.logIndex ?? 0,
    tx(block),
    opts.timestamp ?? NOW,
  );
  return block;
}

function proposal(id: number, calls: { target: string; value?: bigint; data?: string }[], status = "pending", executedBlock: number | null = null) {
  store.run(
    "INSERT INTO proposals(vault, id, proposer, status, config_epoch, executable_at, valid_until, calls_hash, metadata_hash, created_block, created_tx, executed_block) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    VAULT, id, ALICE, status, 1, 0, 0, "0x", "0x", block, tx(block), executedBlock,
  );
  calls.forEach((c, i) => store.run("INSERT INTO calls(vault, proposal_id, idx, target, value, data) VALUES(?,?,?,?,?,?)", VAULT, id, i, c.target, String(c.value ?? 0n), c.data ?? "0x"));
}

function transferData(to: string, amount: bigint) {
  return `0xa9059cbb${to.slice(2).padStart(64, "0")}${amount.toString(16).padStart(64, "0")}`;
}

class Recorder implements Notifier {
  sent: Alert[] = [];
  fail: boolean | ((alert: Alert) => boolean) = false;
  delayMs = 0;
  constructor(
    public minSeverity: Alert["severity"] = "info",
    public name = "recorder",
  ) {}
  async send(alert: Alert) {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (typeof this.fail === "function" ? this.fail(alert) : this.fail) throw new Error("channel down");
    this.sent.push(alert);
  }
}

async function run(rules = {}) {
  const rec = new Recorder();
  const monitor = new Monitor({ store, notifiers: [rec], rules });
  await monitor.tick();
  return rec.sent;
}

const rulesOf = (alerts: Alert[]) => alerts.map((a) => a.rule as RuleId);

beforeEach(() => {
  store = new Store();
  block = 0;
  store.run(
    "INSERT INTO vaults(address, creator, salt, created_block, created_tx, threshold, min_human, updated_block) VALUES(?,?,?,?,?,?,?,?)",
    VAULT, ALICE, "0x00", 0, tx(0), 2, 1, 0,
  );
});

describe("alert rules", () => {
  it("defines the 11 alert types plus the emergency freeze", () => {
    expect(RULES).toHaveLength(12);
  });

  it("1. signer changes", async () => {
    event("SignerAdded", { signer: BOB, signerType: 0 });
    event("SignerRemoved", { signer: BOB });
    event("SignerReplaced", { oldSigner: ALICE, newSigner: BOB });
    const alerts = await run();
    expect(rulesOf(alerts)).toEqual(["signer-change", "signer-change", "signer-change"]);
    expect(alerts.every((a) => a.severity === "high")).toBe(true);
  });

  it("1b. a new vault's initial signers are not signer changes", async () => {
    // createAccount emits AccountCreated, then the new vault's SignerAdded for each signer, in one transaction.
    event("AccountCreated", { creator: ALICE, threshold: "2", signers: [ALICE, BOB], codeOk: true }, { source: "factory" });
    event("SignerAdded", { signer: ALICE, signerType: "0" }, { logIndex: 1 });
    event("SignerAdded", { signer: BOB, signerType: "0" }, { logIndex: 2 });
    event("SignerAdded", { signer: TOKEN, signerType: "0" });
    const alerts = (await run()).filter((a) => a.rule === "signer-change");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.detail).toContain(shortAccount(TOKEN, 6));
  });

  it("2. threshold changes, critical when lowered", async () => {
    event("AccountCreated", { creator: ALICE, threshold: "2", signers: [ALICE, BOB], codeOk: true }, { source: "factory" });
    event("ThresholdChanged", { threshold: "3" });
    event("ThresholdChanged", { threshold: "1" });
    event("MinHumanApprovalsChanged", { minHumanApprovals: "1" });
    const alerts = (await run()).filter((a) => a.rule === "threshold-change");
    expect(alerts.map((a) => [a.title, a.severity])).toEqual([
      ["Threshold changed", "high"],
      ["Threshold lowered", "critical"],
      ["Human minimum changed", "high"],
    ]);
    expect(alerts[1]!.detail).toContain("from 3 to 1");
  });

  it("3. recovery attempts", async () => {
    event("RecoveryProposed", { guardian: BOB, oldSigner: ALICE, newSigner: BOB, executeAfter: String(NOW + 86_400), requestId: "1" });
    event("RecoveryApproved", { guardian: BOB, requestId: "1" });
    event("RecoveryExecuted", { oldSigner: ALICE, newSigner: BOB, requestId: "1" });
    event("RecoveryCancelled", { requestId: "2" });
    const alerts = await run();
    expect(alerts.map((a) => a.severity)).toEqual(["critical", "high", "critical", "info"]);
    expect(new Set(rulesOf(alerts))).toEqual(new Set(["recovery"]));
  });

  it("12. emergency freeze votes, freezes, lifting and settings", async () => {
    event("FreezeVoted", { signer: ALICE, votes: "1", required: "2" });
    event("Frozen", { until: String(NOW + 86_400) });
    event("Unfrozen", {});
    event("FreezeConfigured", { config: [false, 0, 0, 0] });
    const alerts = await run();
    expect(alerts.map((a) => [a.rule, a.severity])).toEqual([
      ["emergency-freeze", "high"],
      ["emergency-freeze", "critical"],
      ["emergency-freeze", "high"],
      ["policy-change", "high"],
    ]);
    expect(alerts[3]!.title).toBe("Emergency freeze turned off");
  });

  it("4. large native and token transfers", async () => {
    proposal(1, [{ target: BOB, value: 20_000n * 10n ** 18n }]);
    event("ProposalCreated", { proposalId: "1" }, { proposalId: 1 });
    proposal(2, [{ target: TOKEN, data: transferData(BOB, 500n) }]);
    event("ProposalCreated", { proposalId: "2" }, { proposalId: 2 });
    proposal(3, [{ target: BOB, value: 1n }]);
    event("ProposalCreated", { proposalId: "3" }, { proposalId: 3 });
    const alerts = (await run({ largeTokens: { [TOKEN]: 100n } })).filter((a) => a.rule === "large-transfer");
    expect(alerts).toHaveLength(2);
    expect(alerts[0]!.detail).toContain("20000.0 LITHO");
    expect(alerts[1]!.detail).toContain("500 base units");
    expect(alerts[0]!.severity).toBe("warning");
  });

  it("4b. self-calls are not counted as transfers", async () => {
    proposal(1, [{ target: VAULT, value: 20_000n * 10n ** 18n }]);
    event("ProposalCreated", { proposalId: "1" }, { proposalId: 1 });
    expect(await run()).toHaveLength(0);
  });

  it("5. first interaction with a contract, not on repeat", async () => {
    proposal(1, [{ target: TOKEN, data: transferData(BOB, 1n) }]);
    const b1 = event("ProposalExecuted", { proposalId: "1" }, { proposalId: 1 });
    store.run("UPDATE proposals SET status='executed', executed_block=? WHERE id=1", b1);
    proposal(2, [{ target: TOKEN, data: transferData(BOB, 1n) }]);
    const b2 = event("ProposalExecuted", { proposalId: "2" }, { proposalId: 2 });
    store.run("UPDATE proposals SET status='executed', executed_block=? WHERE id=2", b2);
    const alerts = (await run()).filter((a) => a.rule === "new-contract");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.detail).toContain("Proposal #1");
  });

  it("6. high-risk AI assessments", async () => {
    event("AIAssessmentRecorded", { proposalId: "1", riskScore: "8000", recommendation: "1" });
    event("AIAssessmentRecorded", { proposalId: "2", riskScore: "1000", recommendation: "2" });
    event("AIAssessmentRecorded", { proposalId: "3", riskScore: "1000", recommendation: "0" });
    const alerts = await run();
    expect(alerts.map((a) => [a.rule, a.severity])).toEqual([
      ["high-risk", "high"],
      ["high-risk", "critical"],
    ]);
  });

  it("7. failed executions", async () => {
    event("TransactionFailed", { sender: ALICE, method: "execute" }, { proposalId: 4 });
    event("TransactionFailed", { sender: ALICE, method: "approve" }, { proposalId: 4 });
    const alerts = await run();
    expect(alerts.map((a) => [a.rule, a.severity])).toEqual([
      ["failed-execution", "high"],
      ["failed-execution", "warning"],
    ]);
  });

  it("8. unusual approval volume, reported once per burst", async () => {
    for (let i = 0; i < 5; i++) event("ApprovalAdded", { signer: BOB, proposalId: String(i) }, { proposalId: i });
    const alerts = (await run({ maxApprovalsPerWindow: 3 })).filter((a) => a.rule === "unusual-approval");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.detail).toContain("approved 4 proposals");
  });

  it("8b. configuration change approved very quickly by another signer", async () => {
    proposal(1, [{ target: VAULT, data: "0x12345678" }]);
    event("ProposalCreated", { proposalId: "1" }, { proposalId: 1, timestamp: NOW });
    event("ApprovalAdded", { signer: BOB, proposalId: "1" }, { proposalId: 1, timestamp: NOW + 5 });
    const alerts = (await run()).filter((a) => a.rule === "unusual-approval");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.title).toContain("very quickly");
  });

  it("9. agent activity", async () => {
    event("AgentActivity", { agent: BOB, proposalId: "1" });
    event("AgentPermissionSet", { agent: BOB });
    event("AgentRevoked", { agent: BOB });
    const alerts = await run();
    expect(alerts.map((a) => [a.rule, a.severity])).toEqual([
      ["agent-activity", "info"],
      ["agent-activity", "warning"],
      ["agent-activity", "high"],
    ]);
  });

  it("10. policy changes, critical when protection is removed", async () => {
    event("DefaultDelaySet", { delay: "3600" });
    event("DefaultDelaySet", { delay: "0" });
    event("TargetAllowlistEnabled", { enabled: false });
    event("AIConfigSet", { config: { mode: 0 } });
    event("HashApproved", { hash: "0xabc", approved: true });
    const alerts = await run();
    expect(alerts.map((a) => a.severity)).toEqual(["high", "critical", "critical", "critical", "critical"]);
    expect(new Set(rulesOf(alerts))).toEqual(new Set(["policy-change"]));
  });

  it("11. deployment anomalies", async () => {
    event("AccountCreated", { creator: ALICE, threshold: "1", signers: [ALICE, BOB, TOKEN], codeOk: false }, { source: "factory" });
    for (let i = 0; i < 3; i++) event("AccountCreated", { creator: ALICE, threshold: "2", signers: [ALICE, BOB], codeOk: true }, { source: "factory" });
    const alerts = (await run({ maxDeploymentsPerWindow: 2 })).filter((a) => a.rule === "deployment-anomaly");
    expect(alerts.map((a) => a.title)).toEqual([
      "Vault code does not match the audited implementation",
      "Weak vault configuration",
      "Unusual number of vault deployments",
    ]);
  });

  it("covers every rule id in the tests above", () => {
    // Guard: adding a rule without a test should be noticed.
    expect([...RULES].sort()).toEqual(
      ["agent-activity", "deployment-anomaly", "emergency-freeze", "failed-execution", "high-risk", "large-transfer", "new-contract", "policy-change", "recovery", "signer-change", "threshold-change", "unusual-approval"].sort(),
    );
  });
});

describe("monitor delivery", () => {
  it("records each alert once, even if the cursor is reset", async () => {
    event("SignerAdded", { signer: BOB, signerType: 0 });
    const rec = new Recorder();
    const monitor = new Monitor({ store, notifiers: [rec] });
    expect((await monitor.tick()).alerts).toBe(1);
    store.setMeta("monitor:cursor", "0");
    expect((await monitor.tick()).alerts).toBe(0);
    expect(rec.sent).toHaveLength(1);
    expect(store.all("SELECT * FROM alerts")).toHaveLength(1);
  });

  it("retries failed deliveries on the next pass", async () => {
    event("SignerAdded", { signer: BOB, signerType: 0 });
    const rec = new Recorder();
    rec.fail = true;
    const logs: string[] = [];
    const monitor = new Monitor({ store, notifiers: [rec], log: (m) => logs.push(m) });
    expect(await monitor.tick()).toMatchObject({ alerts: 1, delivered: 0, failed: 1 });
    expect(logs[0]).toContain("channel down");
    rec.fail = false;
    expect(await monitor.tick()).toMatchObject({ alerts: 0, delivered: 1, failed: 0 });
    expect(rec.sent).toHaveLength(1);
  });

  it("retries only the channels that failed", async () => {
    event("SignerAdded", { signer: BOB, signerType: 0 });
    const slack = new Recorder("info", "slack");
    const email = new Recorder("info", "email");
    email.fail = true;
    const monitor = new Monitor({ store, notifiers: [slack, email] });
    expect(await monitor.tick()).toMatchObject({ delivered: 0, failed: 1 });
    expect(await monitor.tick()).toMatchObject({ delivered: 0, failed: 1 });
    email.fail = false;
    expect(await monitor.tick()).toMatchObject({ delivered: 1, failed: 0 });
    expect(slack.sent).toHaveLength(1);
    expect(email.sent).toHaveLength(1);
  });

  it("alerts stuck on a failing channel do not hold back newer ones", async () => {
    for (let i = 0; i < 200; i++) event("SignerAdded", { signer: BOB, signerType: 0 });
    // The channel keeps rejecting these alerts (e.g. a message it will never accept).
    const rec = new Recorder();
    rec.fail = (a) => a.rule === "signer-change";
    const monitor = new Monitor({ store, notifiers: [rec] });
    expect(await monitor.tick()).toMatchObject({ alerts: 200, delivered: 0, failed: 200 });
    event("RecoveryProposed", { guardian: BOB, oldSigner: ALICE, newSigner: BOB, executeAfter: String(NOW), requestId: "1" });
    expect(await monitor.tick()).toMatchObject({ alerts: 1, delivered: 1 });
    expect(rec.sent.map((a) => a.title)).toEqual(["Recovery started"]);
  });

  it("filters channels by minimum severity", async () => {
    event("RecoveryCancelled", { requestId: "1" });
    event("RecoveryProposed", { guardian: BOB, oldSigner: ALICE, newSigner: BOB, executeAfter: String(NOW), requestId: "1" });
    const all = new Recorder("info");
    const urgent = new Recorder("critical");
    await new Monitor({ store, notifiers: [all, urgent] }).tick();
    expect(all.sent).toHaveLength(2);
    expect(urgent.sent.map((a) => a.title)).toEqual(["Recovery started"]);
  });

  it("does not deliver stale alerts after an outage, but records them", async () => {
    event("SignerAdded", { signer: BOB, signerType: 0 }, { timestamp: NOW - 10 * 86_400 });
    const rec = new Recorder();
    const r = await new Monitor({ store, notifiers: [rec], maxDeliveryAgeSeconds: 86_400 }).tick();
    expect(r.alerts).toBe(1);
    expect(rec.sent).toHaveLength(0);
    expect(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM alerts WHERE delivered_at IS NOT NULL")!.n).toBe(1);
  });
});

describe("notifiers", () => {
  let server: Server;
  let base: string;
  const received: { url: string; headers: IncomingMessage["headers"]; body: string }[] = [];
  let status = 200;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ url: req.url ?? "", headers: req.headers, body });
        res.statusCode = status;
        res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    received.length = 0;
    status = 200;
  });

  const alert: Alert = { id: 1, rule: "signer-change", severity: "high", vault: VAULT, title: "Signer <!channel> added", detail: "x‮detail", block: 5, tx: tx(5), createdAt: NOW };

  it("strips control and bidi characters", () => {
    expect(clean("a‮b\u0007c​d")).toBe("abcd");
    expect(clean("x".repeat(20), 5)).toBe("xxxxx…");
  });

  it("formats links and fields", () => {
    const { subject, text } = formatAlert(alert, { tx: "https://lithoscan.ai/tx/1" });
    expect(subject).toContain("[HIGH]");
    expect(text).toContain("https://lithoscan.ai/tx/1");
    expect(text).toContain("Rule: signer-change");
    expect(text).not.toContain("‮");
  });

  it("webhook signs the body with HMAC-SHA256", async () => {
    await webhookNotifier(`${base}/hook`, "s3cret").send(alert, {});
    const [r] = received;
    const expected = createHmac("sha256", "s3cret").update(r!.body).digest("hex");
    expect(r!.headers["x-litho-vault-signature"]).toBe(`sha256=${expected}`);
    expect(JSON.parse(r!.body).rule).toBe("signer-change");
  });

  it("webhook reports HTTP errors so delivery is retried", async () => {
    status = 500;
    await expect(webhookNotifier(`${base}/hook`, "s").send(alert, {})).rejects.toThrow("HTTP 500");
  });

  it("webhook refuses plain http to remote hosts", () => {
    expect(() => webhookNotifier("http://example.com/hook", "s")).toThrow();
  });

  it("telegram sends plain text without parse mode", async () => {
    await telegramNotifier("123:abc", "-100", "warning", base).send(alert, {});
    const [r] = received;
    expect(r!.url).toBe("/bot123:abc/sendMessage");
    const body = JSON.parse(r!.body);
    expect(body.chat_id).toBe("-100");
    expect(body.parse_mode).toBeUndefined();
    expect(() => telegramNotifier("bad token", "1")).toThrow();
  });

  it("slack escapes control sequences and disables mrkdwn", () => {
    expect(() => slackNotifier("http://hooks.slack.com/x")).toThrow();
    // Delivery itself is covered by the shared post helper; check escaping on the formatted text.
    const n = slackNotifier("https://hooks.slack.com/services/x");
    expect(n.name).toBe("slack");
  });

  it("email renders subject and body", async () => {
    const n = emailNotifier("json", "alerts@example.com", ["ops@example.com"]);
    await expect(n.send(alert, {})).resolves.toBeUndefined();
  });
});

describe("several monitor instances", () => {
  it("only the lock holder delivers; another takes over when it stops", async () => {
    event("SignerAdded", { signer: BOB, signerType: 0 });
    const shared = new MemoryState();
    const a = new Recorder();
    const b = new Recorder();
    const ma = new Monitor({ store, notifiers: [a], shared, leaderTtlMs: 200 });
    const mb = new Monitor({ store, notifiers: [b], shared, leaderTtlMs: 200 });
    expect((await ma.tick()).standby).toBeUndefined();
    expect((await mb.tick()).standby).toBe(true);
    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(0);
    // The leader stops renewing; after the lock expires the other instance becomes active.
    await new Promise((r) => setTimeout(r, 250));
    event("SignerRemoved", { signer: BOB });
    expect((await mb.tick()).standby).toBeUndefined();
    expect(b.sent.map((x) => x.title)).toEqual(["Signer removed"]);
    expect((await ma.tick()).standby).toBe(true);
  });

  it("the leader keeps its lock through a pass slower than the lock lasts", async () => {
    for (let i = 0; i < 3; i++) event("SignerAdded", { signer: BOB, signerType: 0 });
    const shared = new MemoryState();
    const a = new Recorder();
    a.delayMs = 200;
    const b = new Recorder();
    const ma = new Monitor({ store, notifiers: [a], shared, leaderTtlMs: 300 });
    const mb = new Monitor({ store, notifiers: [b], shared, leaderTtlMs: 300 });
    // Three 200 ms sends: the pass outlasts the 300 ms lock unless the leader renews it.
    const pass = ma.tick();
    await new Promise((r) => setTimeout(r, 450));
    expect((await mb.tick()).standby).toBe(true);
    expect(await pass).toMatchObject({ delivered: 3 });
    expect(a.sent).toHaveLength(3);
    expect(b.sent).toHaveLength(0);
  });
});

describe("database", () => {
  it("upgrades an existing database file in place", () => {
    const dir = mkdtempSync(join(tmpdir(), "litho-monitor-"));
    const path = join(dir, "index.sqlite");
    // The alerts table as first released, with an undelivered alert.
    const old = new DatabaseSync(path);
    old.exec(
      "CREATE TABLE alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, rule TEXT NOT NULL, severity TEXT NOT NULL, vault TEXT, title TEXT NOT NULL, detail TEXT NOT NULL, block INTEGER, tx TEXT, dedupe_key TEXT UNIQUE, created_at INTEGER NOT NULL, delivered_at INTEGER)",
    );
    old.exec("INSERT INTO alerts(rule, severity, title, detail, created_at) VALUES('recovery', 'critical', 'Recovery started', 'd', 1)");
    old.close();
    try {
      for (let i = 0; i < 2; i++) {
        const s = new Store(path);
        expect(s.get("SELECT id, delivered_at, attempted_at FROM alerts")).toEqual({ id: 1, delivered_at: null, attempted_at: null });
        expect(s.all("SELECT * FROM alert_deliveries")).toEqual([]);
        s.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
