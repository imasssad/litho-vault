import type { JsonRpcProvider, Log } from "ethers";
import { describe, expect, it } from "vitest";
import { LAX_MAINNET, LITHIC_ACTIVE_BLOCK, LITHIC_GATEWAY, LITHO_NATIVE_LAB_TOPIC, encodeLval, type LithicValue } from "@litho-vault/sdk";
import { Indexer, Store } from "../src";

/**
 * Lithic ingestion, driven with crafted gateway logs.
 *
 * A local chain has no LithoVM runtime, so there is no honest way to produce a real gateway log
 * here; what the indexer must get right is everything *around* the decoding — which events touch
 * a vault, which direction they move, that one log holding several of them records all of them,
 * and that re-indexing a range adds nothing. The decoding itself is covered against the vendor's
 * own vectors in the SDK's own tests.
 */
const VAULT_A = "0x1111111111111111111111111111111111111111";
const VAULT_B = "0x2222222222222222222222222222222222222222";
const OUTSIDER = "0x3333333333333333333333333333333333333333";

function transferValues(from: string, to: string, amount: bigint): string {
  const values: LithicValue[] = [
    { type: "address", value: from },
    { type: "address", value: to },
    { type: "u256", value: amount },
  ];
  return encodeLval(values);
}

function gatewayLog(events: { contract: string; name: string; values: string }[], block: number, logIndex = 0, tx = `0x${"ab".repeat(32)}`): Log {
  const json = JSON.stringify({ Events: events.map((e) => ({ contract: e.contract.toLowerCase(), name: e.name, values: e.values })) });
  let data = "0x";
  for (const byte of new TextEncoder().encode(json)) data += byte.toString(16).padStart(2, "0");
  return {
    address: LITHIC_GATEWAY,
    topics: [LITHO_NATIVE_LAB_TOPIC],
    data,
    blockNumber: block,
    index: logIndex,
    transactionHash: tx,
  } as unknown as Log;
}

/** Only what Lithic ingestion touches: gateway logs, and a block for its timestamp. */
function stubProvider(logs: Log[], receipts = new Map<string, number>()) {
  const asked: { address?: unknown; fromBlock?: unknown; topics?: unknown }[] = [];
  const receiptsAsked: string[] = [];
  return {
    asked,
    receiptsAsked,
    provider: {
      getLogs: async (filter: { address?: unknown; fromBlock?: unknown; topics?: unknown }) => {
        asked.push(filter);
        return logs;
      },
      getBlock: async (block: number) => ({ timestamp: 1_700_000_000 + block }),
      // Mainnet returns gateway logs with blockNumber 0, so the indexer asks the receipt instead.
      getTransactionReceipt: async (tx: string) => {
        receiptsAsked.push(tx);
        const block = receipts.get(tx);
        return block === undefined ? null : { blockNumber: block };
      },
    } as unknown as JsonRpcProvider,
  };
}

function indexerWith(logs: Log[], receipts = new Map<string, number>()) {
  const store = new Store();
  for (const vault of [VAULT_A, VAULT_B]) {
    store.run(
      "INSERT INTO vaults(address, creator, salt, created_block, created_tx, threshold, min_human, updated_block) VALUES(?,?,?,?,?,?,?,?)",
      vault,
      OUTSIDER,
      `0x${"00".repeat(32)}`,
      1,
      `0x${"cd".repeat(32)}`,
      1,
      1,
      1,
    );
  }
  const { provider, asked, receiptsAsked } = stubProvider(logs, receipts);
  const indexer = new Indexer({
    provider,
    store,
    factory: OUTSIDER,
    aiGuard: OUTSIDER,
    recoveryGuard: OUTSIDER,
    startBlock: 1,
  });
  // indexLithic is internal; this exercises it directly rather than driving a whole range, which
  // would need the factory, guard and failed-transaction scans a stub cannot answer for.
  const run = (from: number, to: number) =>
    (indexer as unknown as { indexLithic(f: number, t: number, v: Set<string>): Promise<number> }).indexLithic(
      from,
      to,
      new Set([VAULT_A.toLowerCase(), VAULT_B.toLowerCase()]),
    );
  return { store, run, asked, receiptsAsked };
}

const rows = (store: Store, vault: string) =>
  store.all<{ token: string; sender: string; recipient: string; amount: string; direction: string; event_index: number }>(
    "SELECT * FROM lithic_transfers WHERE vault = ? ORDER BY event_index",
    vault,
  );

describe("Lithic ingestion", () => {
  it("records an outgoing transfer for the vault that sent it", async () => {
    const block = LITHIC_ACTIVE_BLOCK + 10;
    const { store, run } = indexerWith([
      gatewayLog([{ contract: LAX_MAINNET, name: "Transfer", values: transferValues(VAULT_A, OUTSIDER, 25n * 10n ** 18n) }], block),
    ]);
    expect(await run(block, block)).toBe(1);
    expect(rows(store, VAULT_A)).toEqual([
      expect.objectContaining({ token: LAX_MAINNET, sender: VAULT_A, recipient: OUTSIDER, amount: (25n * 10n ** 18n).toString(), direction: "out" }),
    ]);
    expect(rows(store, VAULT_B)).toEqual([]);
  });

  it("records a transfer between two indexed vaults once for each, as in and out", async () => {
    const block = LITHIC_ACTIVE_BLOCK + 11;
    const { store, run } = indexerWith([
      gatewayLog([{ contract: LAX_MAINNET, name: "Transfer", values: transferValues(VAULT_A, VAULT_B, 5n) }], block),
    ]);
    expect(await run(block, block)).toBe(2);
    expect(rows(store, VAULT_A)[0]!.direction).toBe("out");
    expect(rows(store, VAULT_B)[0]!.direction).toBe("in");
  });

  it("keeps every transfer in one log, which the events table's key could not hold", async () => {
    const block = LITHIC_ACTIVE_BLOCK + 12;
    const { store, run } = indexerWith([
      gatewayLog(
        [
          { contract: LAX_MAINNET, name: "Transfer", values: transferValues(VAULT_A, OUTSIDER, 1n) },
          { contract: LAX_MAINNET, name: "Transfer", values: transferValues(VAULT_A, OUTSIDER, 2n) },
          { contract: LAX_MAINNET, name: "Transfer", values: transferValues(VAULT_A, OUTSIDER, 3n) },
        ],
        block,
      ),
    ]);
    expect(await run(block, block)).toBe(3);
    expect(rows(store, VAULT_A).map((r) => r.amount)).toEqual(["1", "2", "3"]);
  });

  it("adds nothing when the same range is indexed again", async () => {
    const block = LITHIC_ACTIVE_BLOCK + 13;
    const { store, run } = indexerWith([
      gatewayLog([{ contract: LAX_MAINNET, name: "Transfer", values: transferValues(VAULT_A, OUTSIDER, 7n) }], block),
    ]);
    expect(await run(block, block)).toBe(1);
    expect(await run(block, block)).toBe(0);
    expect(rows(store, VAULT_A)).toHaveLength(1);
  });

  it("ignores transfers between parties that are not vaults, and non-Transfer events", async () => {
    const block = LITHIC_ACTIVE_BLOCK + 14;
    const { store, run } = indexerWith([
      gatewayLog(
        [
          { contract: LAX_MAINNET, name: "Transfer", values: transferValues(OUTSIDER, OUTSIDER, 9n) },
          { contract: LAX_MAINNET, name: "Approval", values: transferValues(VAULT_A, OUTSIDER, 9n) },
        ],
        block,
      ),
    ]);
    expect(await run(block, block)).toBe(0);
    expect(rows(store, VAULT_A)).toEqual([]);
  });

  it("asks only for the gateway's own topic, and never for blocks before the runtime went live", async () => {
    const { run, asked } = indexerWith([]);
    expect(await run(1, LITHIC_ACTIVE_BLOCK + 1)).toBe(0);
    expect(asked[0]).toMatchObject({ address: LITHIC_GATEWAY, topics: [LITHO_NATIVE_LAB_TOPIC], fromBlock: LITHIC_ACTIVE_BLOCK });
  });

  it("does not query at all for a range entirely before the gateway existed", async () => {
    const { run, asked } = indexerWith([]);
    expect(await run(1, LITHIC_ACTIVE_BLOCK - 1)).toBe(0);
    expect(asked).toEqual([]);
  });

  it("drops an event whose values do not decode rather than recording a guess", async () => {
    const block = LITHIC_ACTIVE_BLOCK + 15;
    const { store, run } = indexerWith([gatewayLog([{ contract: LAX_MAINNET, name: "Transfer", values: "0xdeadbeef" }], block)]);
    expect(await run(block, block)).toBe(0);
    expect(rows(store, VAULT_A)).toEqual([]);
  });
});

/**
 * What mainnet actually returns.
 *
 * Checked on chain 2026-12-09 (workflow run 48297305842): transaction
 * 0x5302a2eac78c4fd3a0938556c63f505640fefe4be510c3ea659d8d096126a510 sits in block 15,234,679 by
 * its own receipt, and the gateway log inside it reports `blockNumber` 0x0 and `logIndex` 0x0 —
 * through `eth_getLogs` and `eth_getTransactionReceipt` alike, so it is what the node records
 * rather than a quirk of one call.
 *
 * Every Lithic row therefore used to land on the same key, (vault, 0, 0, 0), and `INSERT OR
 * IGNORE` discarded everything after the first. These cases are written with blockNumber 0 and
 * logIndex 0 because that is the real shape; the tests above keep real numbers so both paths stay
 * covered.
 */
describe("gateway logs that report block 0, as LithoVM returns them", () => {
  const TX_1 = `0x${"11".repeat(32)}`;
  const TX_2 = `0x${"22".repeat(32)}`;
  const BLOCK_1 = LITHIC_ACTIVE_BLOCK + 288_152;
  const BLOCK_2 = BLOCK_1 + 3;
  const receipts = () =>
    new Map([
      [TX_1, BLOCK_1],
      [TX_2, BLOCK_2],
    ]);
  const lithicRows = (store: Store, vault: string) =>
    store.all<{ tx: string; block: number; amount: string; timestamp: number }>(
      "SELECT tx, block, amount, timestamp FROM lithic_transfers WHERE vault = ? ORDER BY block",
      vault,
    );

  it("keeps BOTH transfers to one vault, where the old key kept only the first", async () => {
    const { store, run } = indexerWith(
      [
        gatewayLog([{ contract: LAX_MAINNET, name: "Transfer", values: transferValues(OUTSIDER, VAULT_A, 10n ** 18n) }], 0, 0, TX_1),
        gatewayLog([{ contract: LAX_MAINNET, name: "Transfer", values: transferValues(OUTSIDER, VAULT_A, 2n * 10n ** 18n) }], 0, 0, TX_2),
      ],
      receipts(),
    );
    expect(await run(BLOCK_1, BLOCK_2)).toBe(2);
    const got = lithicRows(store, VAULT_A);
    expect(got.map((r) => r.tx)).toEqual([TX_1, TX_2]);
    expect(got.map((r) => r.amount)).toEqual(["1000000000000000000", "2000000000000000000"]);
  });

  it("stores the block from the receipt, not the 0 the log carries", async () => {
    const { store, run, receiptsAsked } = indexerWith(
      [gatewayLog([{ contract: LAX_MAINNET, name: "Transfer", values: transferValues(OUTSIDER, VAULT_A, 5n) }], 0, 0, TX_1)],
      receipts(),
    );
    await run(BLOCK_1, BLOCK_1);
    const [row] = lithicRows(store, VAULT_A);
    expect(row?.block).toBe(BLOCK_1);
    // A block of 0 would also have taken the genesis timestamp, which is wrong for every row.
    expect(row?.timestamp).toBe(1_700_000_000 + BLOCK_1);
    expect(receiptsAsked).toEqual([TX_1]);
  });

  it("asks for a transaction's receipt once, however many logs it carries", async () => {
    const { run, receiptsAsked } = indexerWith(
      [
        gatewayLog([{ contract: LAX_MAINNET, name: "Transfer", values: transferValues(OUTSIDER, VAULT_A, 1n) }], 0, 0, TX_1),
        gatewayLog([{ contract: LAX_MAINNET, name: "Transfer", values: transferValues(VAULT_A, OUTSIDER, 1n) }], 0, 1, TX_1),
      ],
      receipts(),
    );
    await run(BLOCK_1, BLOCK_1);
    expect(receiptsAsked).toEqual([TX_1]);
  });

  it("skips a log whose receipt cannot be read rather than writing it at block 0", async () => {
    // A row at block 0 sorts to the bottom for ever and takes the genesis timestamp. Leaving it
    // out lets the next pass over this range write it properly.
    const { store, run } = indexerWith(
      [gatewayLog([{ contract: LAX_MAINNET, name: "Transfer", values: transferValues(OUTSIDER, VAULT_A, 7n) }], 0, 0, TX_1)],
      new Map(),
    );
    expect(await run(BLOCK_1, BLOCK_1)).toBe(0);
    expect(lithicRows(store, VAULT_A)).toEqual([]);
  });

  it("re-indexing the same range still adds nothing", async () => {
    const { store, run } = indexerWith(
      [gatewayLog([{ contract: LAX_MAINNET, name: "Transfer", values: transferValues(OUTSIDER, VAULT_A, 3n) }], 0, 0, TX_1)],
      receipts(),
    );
    expect(await run(BLOCK_1, BLOCK_1)).toBe(1);
    expect(await run(BLOCK_1, BLOCK_1)).toBe(0);
    expect(lithicRows(store, VAULT_A)).toHaveLength(1);
  });
});
