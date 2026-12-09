import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Store } from "../src";

/**
 * The lithic_transfers rebuild.
 *
 * The table was created with PRIMARY KEY (vault, block, log_index, event_index). Mainnet returns
 * gateway logs with blockNumber 0 and logIndex 0, so that key was constant per vault and every
 * transfer after the first was dropped by INSERT OR IGNORE. The key is now (vault, tx,
 * event_index), and SQLite cannot alter a primary key, so an existing database is rebuilt on open.
 *
 * This runs against a FILE, not :memory:, because that is the thing being migrated: a database
 * that already exists on a server.
 */
const OLD_TABLE = `CREATE TABLE IF NOT EXISTS lithic_transfers (
  vault TEXT NOT NULL,
  token TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  amount TEXT NOT NULL,
  direction TEXT NOT NULL,
  block INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  event_index INTEGER NOT NULL,
  tx TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  PRIMARY KEY (vault, block, log_index, event_index)
)`;

const VAULT = "0x1111111111111111111111111111111111111111";
const insert = (s: Store, tx: string, block: number, amount: string) =>
  s.run(
    "INSERT OR IGNORE INTO lithic_transfers(vault, token, sender, recipient, amount, direction, block, log_index, event_index, tx, timestamp) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    VAULT, "0xtok", "0xfrom", VAULT, amount, "in", block, 0, 0, tx, 1_700_000_000,
  );

function databaseWithTheOldKey() {
  const path = join(mkdtempSync(join(tmpdir(), "litho-rekey-")), "index.sqlite");
  const first = new Store(path);
  first.db.exec("DROP TABLE lithic_transfers");
  first.db.exec(OLD_TABLE);
  return { path, first };
}

const keyOf = (s: Store) =>
  s.all<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'lithic_transfers'")[0]?.sql.replace(/\s+/g, " ") ?? "";

describe("rebuilding lithic_transfers on an existing database", () => {
  it("re-keys the table and keeps the rows that were already written", async () => {
    const { path, first } = databaseWithTheOldKey();
    insert(first, `0x${"aa".repeat(32)}`, 15_234_679, "100");
    expect(keyOf(first)).toContain("PRIMARY KEY (vault, block, log_index, event_index)");
    first.close();

    const reopened = new Store(path);
    expect(keyOf(reopened)).toContain("PRIMARY KEY (vault, tx, event_index)");
    expect(reopened.all("SELECT amount FROM lithic_transfers")).toEqual([{ amount: "100" }]);
    // The point of the rebuild: a second transfer at the same (block, log_index) now survives.
    insert(reopened, `0x${"bb".repeat(32)}`, 15_234_679, "200");
    expect(reopened.all<{ amount: string }>("SELECT amount FROM lithic_transfers ORDER BY amount").map((r) => r.amount)).toEqual(["100", "200"]);
    reopened.close();
  });

  it("leaves a database that already has the new key alone, and opening twice is safe", () => {
    const path = join(mkdtempSync(join(tmpdir(), "litho-rekey-")), "index.sqlite");
    const a = new Store(path);
    insert(a, `0x${"cc".repeat(32)}`, 1, "1");
    a.close();
    // Reopening must not rebuild again, and must not lose the row. The indexer and the monitor
    // both open this file, so a migration that only works once is a migration that breaks one of
    // them.
    const b = new Store(path);
    expect(keyOf(b)).toContain("PRIMARY KEY (vault, tx, event_index)");
    expect(b.all("SELECT amount FROM lithic_transfers")).toEqual([{ amount: "1" }]);
    const c = new Store(path);
    expect(c.all("SELECT amount FROM lithic_transfers")).toEqual([{ amount: "1" }]);
    b.close();
    c.close();
  });

  it("no leftover scratch table is left behind", () => {
    const { path, first } = databaseWithTheOldKey();
    insert(first, `0x${"dd".repeat(32)}`, 5, "9");
    first.close();
    const reopened = new Store(path);
    expect(reopened.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'lithic_transfers_old'")).toEqual([]);
    reopened.close();
  });
});
