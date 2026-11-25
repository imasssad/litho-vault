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

function gatewayLog(events: { contract: string; name: string; values: string }[], block: number, logIndex = 0): Log {
  const json = JSON.stringify({ Events: events.map((e) => ({ contract: e.contract.toLowerCase(), name: e.name, values: e.values })) });
  let data = "0x";
  for (const byte of new TextEncoder().encode(json)) data += byte.toString(16).padStart(2, "0");
  return {
    address: LITHIC_GATEWAY,
    topics: [LITHO_NATIVE_LAB_TOPIC],
    data,
    blockNumber: block,
    index: logIndex,
    transactionHash: `0x${"ab".repeat(32)}`,
  } as unknown as Log;
}

/** Only what Lithic ingestion touches: gateway logs, and a block for its timestamp. */
function stubProvider(logs: Log[]) {
  const asked: { address?: unknown; fromBlock?: unknown; topics?: unknown }[] = [];
  return {
    asked,
    provider: {
      getLogs: async (filter: { address?: unknown; fromBlock?: unknown; topics?: unknown }) => {
        asked.push(filter);
        return logs;
      },
      getBlock: async (block: number) => ({ timestamp: 1_700_000_000 + block }),
    } as unknown as JsonRpcProvider,
  };
}

function indexerWith(logs: Log[]) {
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
  const { provider, asked } = stubProvider(logs);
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
  return { store, run, asked };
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
