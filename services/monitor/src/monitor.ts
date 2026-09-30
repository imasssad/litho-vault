import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { SharedState, Store } from "@litho-vault/indexer";
import { shouldSend, type Alert, type Notifier } from "./notifiers";
import { DEFAULT_RULES, evaluate, type RuleConfig, type Severity, type StoredEvent } from "./rules";

export interface MonitorOptions {
  store: Store;
  notifiers: Notifier[];
  rules?: Partial<RuleConfig>;
  explorerUrl?: string;
  /** Alerts older than this are not delivered (e.g. after a long outage), only recorded. */
  maxDeliveryAgeSeconds?: number;
  log?: (message: string) => void;
  /**
   * With Redis, instances share a leader lock so only one evaluates and delivers alerts; the
   * others stand by and take over when the leader stops renewing.
   */
  shared?: SharedState;
  /** How long the leader lock lasts without renewal (default 30 s). */
  leaderTtlMs?: number;
}

const CURSOR = "monitor:cursor";

/**
 * Evaluates new indexed events against the alert rules, records alerts once (deduplicated) and
 * delivers them to every channel whose minimum severity they reach. Failed deliveries are retried
 * on the next pass, on the failed channels only.
 */
export class Monitor {
  private readonly rules: RuleConfig;
  /** Deliveries are recorded per channel name (with its position when two channels share one). */
  private readonly channels: { notifier: Notifier; key: string }[];

  private readonly instanceId = `${hostname()}:${process.pid}:${randomUUID()}`;
  private leading: boolean | null = null;

  constructor(private readonly opts: MonitorOptions) {
    this.rules = { ...DEFAULT_RULES, ...opts.rules };
    this.channels = opts.notifiers.map((notifier, i, all) => ({ notifier, key: all.filter((n) => n.name === notifier.name).length > 1 ? `${notifier.name}#${i}` : notifier.name }));
  }

  /** Whether this instance should work now (always, without a shared store). */
  private async isLeader(): Promise<boolean> {
    const { shared, log } = this.opts;
    if (!shared) return true;
    let leading: boolean;
    try {
      leading = await shared.lock("monitor:leader", this.instanceId, this.opts.leaderTtlMs ?? 30_000);
    } catch (error) {
      // Better a duplicate alert than a missed one: keep delivering if the lock cannot be checked.
      log?.(`leader lock unavailable, continuing: ${(error as Error).message}`);
      leading = true;
    }
    if (leading !== this.leading) log?.(leading ? "this instance is the active monitor" : "another monitor is active; standing by");
    this.leading = leading;
    return leading;
  }

  /** Processes up to `batch` new events and delivers pending alerts (only on the leader). */
  async tick(batch = 500): Promise<{ events: number; alerts: number; delivered: number; failed: number; standby?: boolean }> {
    if (!(await this.isLeader())) return { events: 0, alerts: 0, delivered: 0, failed: 0, standby: true };
    const { store } = this.opts;
    const cursor = Number(store.getMeta(CURSOR) ?? 0);
    const rows = store.all<{ seq: number; vault: string; source: string; name: string; args: string; proposal_id: number | null; block: number; log_index: number; tx: string; timestamp: number }>(
      "SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?",
      cursor,
      batch,
    );
    let created = 0;
    for (const r of rows) {
      const event: StoredEvent = {
        seq: r.seq,
        vault: r.vault,
        source: r.source,
        name: r.name,
        args: JSON.parse(r.args),
        proposalId: r.proposal_id,
        block: r.block,
        logIndex: r.log_index,
        tx: r.tx,
        timestamp: r.timestamp,
      };
      const drafts = evaluate(event, store, this.rules);
      store.transaction(() => {
        for (const d of drafts) {
          const res = store.run(
            "INSERT OR IGNORE INTO alerts(rule, severity, vault, title, detail, block, tx, dedupe_key, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            d.rule,
            d.severity,
            d.vault,
            d.title,
            d.detail,
            d.block,
            d.tx,
            d.dedupeKey,
            event.timestamp,
          );
          created += Number(res.changes);
        }
        store.setMeta(CURSOR, String(r.seq));
      });
    }
    const { delivered, failed } = await this.deliver();
    return { events: rows.length, alerts: created, delivered, failed };
  }

  async deliver(): Promise<{ delivered: number; failed: number }> {
    const { store } = this.opts;
    // Alerts not tried yet come first, then the least recently tried: alerts stuck on a failing
    // channel cannot hold back newer ones.
    const pending = store.all<{ id: number; rule: string; severity: Severity; vault: string | null; title: string; detail: string; block: number | null; tx: string | null; created_at: number }>(
      "SELECT * FROM alerts WHERE delivered_at IS NULL ORDER BY attempted_at IS NOT NULL, attempted_at, id LIMIT 200",
    );
    const now = Math.floor(Date.now() / 1000);
    let delivered = 0;
    let failed = 0;
    for (const row of pending) {
      const alert: Alert = { id: row.id, rule: row.rule, severity: row.severity, vault: row.vault, title: row.title, detail: row.detail, block: row.block, tx: row.tx, createdAt: row.created_at };
      const stale = this.opts.maxDeliveryAgeSeconds !== undefined && now - row.created_at > this.opts.maxDeliveryAgeSeconds;
      const explorer = this.opts.explorerUrl?.replace(/\/$/, "");
      const links = { vault: explorer && row.vault ? `${explorer}/address/${row.vault}` : undefined, tx: explorer && row.tx ? `${explorer}/tx/${row.tx}` : undefined };
      const done = new Set(store.all<{ channel: string }>("SELECT channel FROM alert_deliveries WHERE alert_id = ?", row.id).map((d) => d.channel));
      let ok = true;
      if (!stale) {
        for (const { notifier: n, key } of this.channels.filter((c) => shouldSend(c.notifier, alert.severity) && !done.has(c.key))) {
          // A slow pass must not outlive the leader lock: renew it before each send, stop if it is lost.
          if (!(await this.isLeader())) return { delivered, failed };
          try {
            await n.send(alert, links);
            store.run("INSERT OR IGNORE INTO alert_deliveries(alert_id, channel, delivered_at) VALUES(?,?,?)", row.id, key, Math.floor(Date.now() / 1000));
          } catch (error) {
            ok = false;
            this.opts.log?.(`Delivery to ${n.name} failed for alert ${alert.id}: ${(error as Error).message}`);
          }
        }
      }
      if (ok) {
        store.run("UPDATE alerts SET delivered_at = ? WHERE id = ?", now, row.id);
        delivered++;
      } else {
        store.run("UPDATE alerts SET attempted_at = ? WHERE id = ?", now, row.id);
        failed++;
      }
    }
    return { delivered, failed };
  }
}
