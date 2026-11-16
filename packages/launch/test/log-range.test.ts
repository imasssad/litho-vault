// The scan stopped on chain 9005 with `eth_getLogs failed for 12525735-12575734: could not
// coalesce error`: the node refuses a 50,000-block span, and the scanner asked for one. The cap is
// not advertised, so the scanner has to find it. These drive that narrowing against a node that
// refuses wide spans, without a chain, because the behaviour under test is the range arithmetic.
import { describe, expect, it } from "vitest";
import { logsInChunks } from "../../../scripts/lib/log-range.mjs";

/** A node that refuses any eth_getLogs span wider than `cap`, as chain 9005's does. */
function cappedChain(cap: number, logBlocks: number[]) {
  const asked: [number, number][] = [];
  const contract = {
    async queryFilter(_filter: unknown, from: number, to: number) {
      asked.push([from, to]);
      if (to - from + 1 > cap) throw new Error(`query exceeds max block range ${cap}`);
      return logBlocks.filter((b) => b >= from && b <= to).map((b) => ({ blockNumber: b }));
    },
  };
  return { contract, asked, accepted: () => asked.filter(([f, t]) => t - f + 1 <= cap) };
}

const noPause = async () => {};

describe("eth_getLogs ranges narrow to whatever the node accepts", () => {
  it("finds every log when the node refuses the span it starts with", async () => {
    const blocks = [0, 7, 100, 4999, 9999];
    const chain = cappedChain(1000, blocks);
    const found = await logsInChunks(chain.contract, null, 0, 9999, { chunk: 10_000, pause: noPause });

    expect(found.map((l) => l.blockNumber)).toEqual(blocks);
    // It really was refused first, rather than the starting span happening to fit.
    expect(chain.asked[0]).toEqual([0, 9999]);
    expect(chain.accepted().length).toBeGreaterThan(1);
    for (const [from, to] of chain.accepted()) expect(to - from + 1).toBeLessThanOrEqual(1000);
  });

  it("covers the whole range exactly once, with no gap and no overlap", async () => {
    const chain = cappedChain(3, []);
    await logsInChunks(chain.contract, null, 0, 63, { chunk: 64, pause: noPause });

    // Every block that was successfully read, in order: must be 0..63 with nothing missing.
    const covered: number[] = [];
    for (const [from, to] of chain.accepted()) for (let b = from; b <= to; b++) covered.push(b);
    expect(covered).toEqual([...Array(64).keys()]);
  });

  it("narrows all the way to single blocks when the node allows only one at a time", async () => {
    const chain = cappedChain(1, [2, 5]);
    const found = await logsInChunks(chain.contract, null, 0, 7, { chunk: 8, pause: noPause });

    expect(found.map((l) => l.blockNumber)).toEqual([2, 5]);
    expect(chain.accepted()).toHaveLength(8);
  });

  it("stops rather than skip a block it could never read", async () => {
    // A node that refuses everything: narrowing bottoms out and the error has to surface, because
    // a scan that silently skipped the range would report the chain clean for the wrong reason.
    const dead = {
      queryFilter: async () => {
        throw Object.assign(new Error("could not coalesce error"), { info: { error: { message: "node said no" } } });
      },
    };
    await expect(logsInChunks(dead, null, 0, 3, { chunk: 4, pause: noPause })).rejects.toThrow(
      /eth_getLogs failed for block 0: node said no/,
    );
  });

  it("retries a single block before giving up on it", async () => {
    let calls = 0;
    const flaky = {
      queryFilter: async (_f: unknown, from: number, to: number) => {
        calls += 1;
        if (to - from + 1 > 1) throw new Error("too wide");
        if (calls < 4) throw new Error("transient");
        return [{ blockNumber: from }];
      },
    };
    const found = await logsInChunks(flaky, null, 0, 1, { chunk: 2, pause: noPause });
    expect(found.length).toBeGreaterThan(0);
  });
});
