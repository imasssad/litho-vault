// What reading a vault's history costs, and whether it is honest about what it did not read.
//
// Reading logs is paid per block looked at, not per event found: on Lithosphere's public endpoint
// a 10,000-block `eth_getLogs` takes about four seconds whether it answers thirteen events or
// none, and it refuses a wider range outright. The screens used to scan the entire range from the
// factory's deployment to the head, in 5,000-block windows, four requests per window - 624
// requests and tens of minutes, growing with the chain, on every vault Overview. Nothing in the
// suite noticed, because every assertion was about which events came back and none about how many
// blocks were walked to find them.
//
// So this file asserts the shape of the scan rather than its contents: how many requests a window
// costs, that a budget is obeyed, and that `more` tells the truth both ways. A local node answers
// instantly, which is exactly why these have to be counted rather than timed.
import { describe, expect, it } from "vitest";
import { JsonRpcProvider, parseEther, type JsonRpcPayload } from "ethers";
import { LOG_WINDOW, vaultHistory, vaultHistoryPage } from "../src";
import { createVault, increaseTime, keys, provider } from "./helpers";

/** Counts `eth_getLogs` and the block ranges each one asked for. */
class CountingProvider extends JsonRpcProvider {
  ranges: [number, number][] = [];
  override async _send(payload: JsonRpcPayload | Array<JsonRpcPayload>) {
    for (const p of Array.isArray(payload) ? payload : [payload]) {
      if (p.method !== "eth_getLogs") continue;
      const filter = (p.params as { fromBlock?: string; toBlock?: string }[])[0] ?? {};
      this.ranges.push([Number(filter.fromBlock ?? 0), Number(filter.toBlock ?? 0)]);
    }
    return super._send(payload);
  }
  get requests() {
    return this.ranges.length;
  }
  /** Distinct block ranges asked for, i.e. how many windows the scan walked. */
  get windows() {
    return new Set(this.ranges.map((r) => `${r[0]}-${r[1]}`)).size;
  }
}

const counting = () => new CountingProvider((provider as JsonRpcProvider)._getConnection().url, undefined, { staticNetwork: true, cacheTimeout: -1 });

const names = (events: { name: string }[]) => events.map((e) => e.name);

describe("reading a vault's history", () => {
  it("costs two requests per window, obeys a budget, and says what it left unread", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 2, 1, parseEther("1"));
    // One empty block on top, so the newest block is provably not the vault's creation block and
    // a one-block scan cannot reach `AccountInitialized` by luck.
    await increaseTime(1);
    const snap = await vault.snapshot();
    const guards = { aiGuard: snap.aiGuard, recoveryGuard: snap.recoveryGuard, freezeGuard: snap.freezeGuard };

    // A window is the vault's own logs (which carry no account topic) plus the three guards'
    // (which all index the account, so they share one filter over an address array). Four
    // requests per window was the single biggest multiplier on the old scan.
    const perWindow = counting();
    const whole = await vaultHistoryPage(perWindow, vault.address, guards, { toBlock: snap.blockNumber, fromBlock: 0 });
    expect(perWindow.requests / perWindow.windows, `a window now costs ${perWindow.requests / perWindow.windows} requests, not 2`).toBe(2);
    expect(names(whole.events)).toContain("AccountInitialized");

    // Reaching the vault's own first event means there is provably nothing older, so a scan that
    // got there must not claim there is more to read.
    expect(whole.more, "a scan that reached AccountInitialized still reports more to read").toBe(false);

    // A budget smaller than the vault's life has to stop, and has to say that it stopped.
    const bounded = counting();
    const page = await vaultHistoryPage(bounded, vault.address, guards, { toBlock: snap.blockNumber, fromBlock: 0, maxBlocks: 1, chunk: 1 });
    expect(bounded.windows, "a one-block budget scanned more than one window").toBe(1);
    expect(bounded.ranges[0]).toEqual([snap.blockNumber, snap.blockNumber]);
    expect([page.scannedFrom, page.scannedTo]).toEqual([snap.blockNumber, snap.blockNumber]);
    expect(page.more, "a scan cut short by its budget reported nothing left to read").toBe(true);
    expect(names(page.events)).not.toContain("AccountInitialized");

    // The floor is honoured as a floor: with nothing older in range there is nothing to offer.
    const atFloor = await vaultHistoryPage(provider, vault.address, guards, { toBlock: snap.blockNumber, fromBlock: snap.blockNumber });
    expect(atFloor.more).toBe(false);

    // Newest first, which is the order every screen renders in.
    for (let i = 1; i < whole.events.length; i++) {
      const [prev, next] = [whole.events[i - 1]!, whole.events[i]!];
      expect(prev.blockNumber > next.blockNumber || (prev.blockNumber === next.blockNumber && prev.logIndex >= next.logIndex)).toBe(true);
    }
  }, 180_000);

  it("stays exhaustive where completeness is the point", async () => {
    // `readPolicyLists` rebuilds the allow and deny lists from events, so a missed event there is
    // a wrong answer and not merely a short list. `vaultHistory` must therefore answer the same
    // set whatever window width it walks, and must not inherit the screens' budget.
    const { vault } = await createVault(keys(1, 2, 3), 2, 1, parseEther("1"));
    const snap = await vault.snapshot();
    const guards = { aiGuard: snap.aiGuard, recoveryGuard: snap.recoveryGuard, freezeGuard: snap.freezeGuard };
    const key = (e: { blockNumber: number; logIndex: number; name: string }) => `${e.blockNumber}:${e.logIndex}:${e.name}`;

    const narrow = counting();
    const oneAtATime = await vaultHistory(narrow, vault.address, guards, { fromBlock: 0, toBlock: snap.blockNumber, chunk: 1 });
    const wide = await vaultHistory(provider, vault.address, guards, { fromBlock: 0, toBlock: snap.blockNumber, chunk: LOG_WINDOW });
    expect(oneAtATime.map(key)).toEqual(wide.map(key));
    expect(names(wide)).toContain("AccountInitialized");

    // A block-at-a-time scan stops at the creation block rather than walking on down to genesis:
    // nothing this vault emitted can predate its own initialization, so those blocks hold no
    // answer and the blocks before it are the bulk of the chain.
    const created = wide.find((e) => e.name === "AccountInitialized")!.blockNumber;
    expect(narrow.windows, "a scan walked past the vault's creation block").toBe(snap.blockNumber - created + 1);
  }, 180_000);
});
