import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

/**
 * Index storage (SQLite, built into Node). The index is a cache of chain data for lists and
 * history; apps read security-critical state (approvals, readiness, balances, configuration)
 * from the contracts themselves.
 */
/** Declared separately because the rebuild below needs the exact same DDL. */
const LITHIC_TRANSFERS = `CREATE TABLE IF NOT EXISTS lithic_transfers (
  vault TEXT NOT NULL,
  token TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  amount TEXT NOT NULL, -- base units; a u256 does not fit a SQLite integer
  direction TEXT NOT NULL, -- 'in' or 'out', from this vault's point of view
  block INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  event_index INTEGER NOT NULL,
  tx TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  PRIMARY KEY (vault, tx, event_index)
);`;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS blocks (number INTEGER PRIMARY KEY, hash TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS vaults (
  address TEXT PRIMARY KEY,
  creator TEXT NOT NULL,
  salt TEXT NOT NULL,
  created_block INTEGER NOT NULL,
  created_tx TEXT NOT NULL,
  code_ok INTEGER NOT NULL DEFAULT 1,
  threshold INTEGER NOT NULL,
  min_human INTEGER NOT NULL,
  config_epoch INTEGER NOT NULL DEFAULT 1,
  proposal_count INTEGER NOT NULL DEFAULT 0,
  updated_block INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS signers (
  vault TEXT NOT NULL REFERENCES vaults(address) ON DELETE CASCADE,
  signer TEXT NOT NULL,
  type INTEGER NOT NULL,
  since_block INTEGER NOT NULL,
  PRIMARY KEY (vault, signer)
);
CREATE INDEX IF NOT EXISTS signers_by_signer ON signers(signer);

CREATE TABLE IF NOT EXISTS proposals (
  vault TEXT NOT NULL REFERENCES vaults(address) ON DELETE CASCADE,
  id INTEGER NOT NULL,
  proposer TEXT NOT NULL,
  status TEXT NOT NULL,
  config_epoch INTEGER NOT NULL,
  executable_at INTEGER NOT NULL,
  valid_until INTEGER NOT NULL,
  calls_hash TEXT NOT NULL,
  metadata_hash TEXT NOT NULL,
  created_block INTEGER NOT NULL,
  created_tx TEXT NOT NULL,
  executed_tx TEXT,
  executed_by TEXT,
  executed_block INTEGER,
  cancelled_tx TEXT,
  cancelled_by TEXT,
  cancelled_block INTEGER,
  PRIMARY KEY (vault, id)
);

CREATE TABLE IF NOT EXISTS calls (
  vault TEXT NOT NULL,
  proposal_id INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  target TEXT NOT NULL,
  value TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (vault, proposal_id, idx),
  FOREIGN KEY (vault, proposal_id) REFERENCES proposals(vault, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS calls_by_target ON calls(vault, target);

CREATE TABLE IF NOT EXISTS approvals (
  vault TEXT NOT NULL,
  proposal_id INTEGER NOT NULL,
  signer TEXT NOT NULL,
  approved INTEGER NOT NULL,
  block INTEGER NOT NULL,
  tx TEXT NOT NULL,
  PRIMARY KEY (vault, proposal_id, signer)
);

CREATE TABLE IF NOT EXISTS policy (
  vault TEXT NOT NULL REFERENCES vaults(address) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  block INTEGER NOT NULL,
  tx TEXT NOT NULL,
  PRIMARY KEY (vault, key)
);

CREATE TABLE IF NOT EXISTS recovery_requests (
  vault TEXT NOT NULL,
  id INTEGER NOT NULL,
  old_signer TEXT NOT NULL,
  new_signer TEXT NOT NULL,
  proposer TEXT NOT NULL,
  execute_after INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  approvals INTEGER NOT NULL DEFAULT 0,
  block INTEGER NOT NULL,
  PRIMARY KEY (vault, id)
);

CREATE TABLE IF NOT EXISTS ai_assessments (
  vault TEXT NOT NULL,
  proposal_id INTEGER NOT NULL,
  risk INTEGER NOT NULL,
  recommendation INTEGER NOT NULL,
  receipt_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  block INTEGER NOT NULL,
  tx TEXT NOT NULL,
  PRIMARY KEY (vault, proposal_id)
);

CREATE TABLE IF NOT EXISTS agent_activity (
  vault TEXT NOT NULL,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  proposal_id INTEGER,
  detail TEXT NOT NULL,
  block INTEGER NOT NULL,
  tx TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_activity_by_vault ON agent_activity(vault, block);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  vault TEXT NOT NULL,
  source TEXT NOT NULL,
  name TEXT NOT NULL,
  args TEXT NOT NULL,
  proposal_id INTEGER,
  block INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  tx TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  UNIQUE (block, log_index)
);
CREATE INDEX IF NOT EXISTS events_by_vault ON events(vault, block DESC, log_index DESC);

-- Native LithoVM (Lithic) token movements touching a vault.
--
-- Not rows in "events": that table is UNIQUE (block, log_index), and one gateway log carries a
-- whole JSON document that can hold several Lithic events — including a transfer between two
-- vaults we index, which has to appear for both.
--
-- Keyed on (vault, tx, event_index) and NOT on the block. LithoVM returns gateway logs with
-- blockNumber 0 and logIndex 0, while the transaction's own receipt carries the real block
-- (checked on mainnet: tx 0x5302a2ea… has receipt.blockNumber 0xe87677 = 15,234,679 and
-- log.blockNumber 0x0, through eth_getLogs and eth_getTransactionReceipt alike). Under the old
-- key every Lithic row landed on (vault, 0, 0, 0), so the second transfer a vault ever made or
-- received collided with the first and INSERT OR IGNORE discarded it, silently. A transaction
-- hash is unique, so this key holds whatever the node reports for the block.
${LITHIC_TRANSFERS}
CREATE INDEX IF NOT EXISTS lithic_by_vault ON lithic_transfers(vault, block DESC, log_index DESC);

CREATE TABLE IF NOT EXISTS failed_executions (
  vault TEXT NOT NULL,
  tx TEXT PRIMARY KEY,
  sender TEXT NOT NULL,
  method TEXT NOT NULL,
  proposal_id INTEGER,
  block INTEGER NOT NULL,
  timestamp INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS signatures (
  vault TEXT NOT NULL,
  proposal_id INTEGER NOT NULL,
  signer TEXT NOT NULL,
  signature TEXT NOT NULL,
  digest TEXT NOT NULL,
  config_epoch INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (vault, proposal_id, signer)
);

CREATE TABLE IF NOT EXISTS receipts (
  receipt_hash TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule TEXT NOT NULL,
  severity TEXT NOT NULL,
  vault TEXT,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  block INTEGER,
  tx TEXT,
  dedupe_key TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  attempted_at INTEGER
);

-- Channels an alert has reached: a failed channel is retried alone.
CREATE TABLE IF NOT EXISTS alert_deliveries (
  alert_id INTEGER NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  delivered_at INTEGER NOT NULL,
  PRIMARY KEY (alert_id, channel)
);
`;

/** Columns added after tables were first created (CREATE TABLE IF NOT EXISTS keeps old tables as they are). */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [["alerts", "attempted_at", "INTEGER"]];

/**
 * Tables whose PRIMARY KEY changed after they were first created. `CREATE TABLE IF NOT EXISTS`
 * leaves an existing table alone, and SQLite cannot alter a primary key, so the table is rebuilt.
 *
 * lithic_transfers: keyed on (vault, block, log_index, event_index) until the chain was observed
 * returning gateway logs with blockNumber 0 and logIndex 0, which made that key constant per
 * vault. Rows already written under it are kept — a database that lost transfers to the old key
 * cannot recover them here, and re-indexing that range is what brings them back.
 */
const REKEYED: { table: string; oldKey: string; create: string }[] = [
  {
    table: "lithic_transfers",
    oldKey: "PRIMARY KEY (vault, block, log_index, event_index)",
    create: LITHIC_TRANSFERS,
  },
];

export type Row = Record<string, SQLInputValue>;

export class Store {
  readonly db: DatabaseSync;

  constructor(path = ":memory:") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
    for (const { table, oldKey, create } of REKEYED) {
      const existing = this.all<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", table)[0];
      if (!existing || !existing.sql.replace(/\s+/g, " ").includes(oldKey)) continue;
      // One transaction: another process opening the same file sees the old table or the new one.
      this.db.exec("BEGIN");
      try {
        this.db.exec(`ALTER TABLE ${table} RENAME TO ${table}_old`);
        this.db.exec(create.replace(`CREATE TABLE IF NOT EXISTS ${table}`, `CREATE TABLE ${table}`));
        this.db.exec(`INSERT OR IGNORE INTO ${table} SELECT * FROM ${table}_old`);
        this.db.exec(`DROP TABLE ${table}_old`);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    for (const [table, column, type] of ADDED_COLUMNS) {
      if (this.all<{ name: string }>(`PRAGMA table_info(${table})`).some((c) => c.name === column)) continue;
      try {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      } catch (error) {
        // The indexer and the monitor open the same file: the other one may have just added it.
        if (!/duplicate column/i.test((error as Error).message)) throw error;
      }
    }
  }

  close() {
    this.db.close();
  }

  run(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).run(...params);
  }

  all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  transaction<T>(fn: () => T): T {
    // Nested calls run inside the outer transaction.
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getMeta(key: string): string | null {
    return this.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)?.value ?? null;
  }

  setMeta(key: string, value: string) {
    this.run("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  /**
   * Removes everything indexed from `block` on (chain reorganization). Rows updated in place keep
   * no history: the indexer then rebuilds the affected vaults' rows from their remaining events.
   */
  rollbackFrom(block: number) {
    this.transaction(() => {
      // Executions and cancellations recorded after the fork are undone first.
      this.run("UPDATE proposals SET status = 'pending', executed_tx = NULL, executed_by = NULL, executed_block = NULL WHERE executed_block >= ?", block);
      this.run("UPDATE proposals SET status = 'pending', cancelled_tx = NULL, cancelled_by = NULL, cancelled_block = NULL WHERE cancelled_block >= ?", block);
      for (const [table, column] of [
        ["events", "block"],
        ["approvals", "block"],
        ["ai_assessments", "block"],
        ["agent_activity", "block"],
        ["recovery_requests", "block"],
        ["policy", "block"],
        ["failed_executions", "block"],
        ["proposals", "created_block"],
        ["signers", "since_block"],
        ["vaults", "created_block"],
        ["blocks", "number"],
      ] as const) {
        this.run(`DELETE FROM ${table} WHERE ${column} >= ?`, block);
      }
      this.setMeta("lastBlock", String(block - 1));
    });
  }
}
