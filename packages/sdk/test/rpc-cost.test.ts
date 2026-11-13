// How many JSON-RPC calls the app's hot read paths cost.
//
// This is a budget, not a correctness test. The app polls `snapshot()` every 15 seconds per open
// tab (`useSnapshot` in @litho-vault/app-core), so each call here is paid repeatedly, by every
// user, over whatever latency their RPC endpoint has. A number that creeps up is felt directly as
// "the app is slow", and nothing else in the suite would notice it moving.
//
// The budgets below are deliberately a little above today's measurements: they are a ratchet
// against regression, not a target. If a change makes these fail, it made the app slower — and if
// a change makes them pass with room to spare, lower them.
import { describe, expect, it } from "vitest";
import { JsonRpcProvider, id, type JsonRpcPayload } from "ethers";
import { LithoVault, SignerType, type SignerInfo } from "../src";
import { account, createVault, provider } from "./helpers";

/** Counts JSON-RPC calls, the round trips they were batched into, and which methods dominate. */
class CountingProvider extends JsonRpcProvider {
  calls = 0;
  roundTrips = 0;
  selectors: Record<string, number> = {};
  batches: number[] = [];
  override async _send(payload: JsonRpcPayload | Array<JsonRpcPayload>) {
    const list = Array.isArray(payload) ? payload : [payload];
    this.calls += list.length;
    this.roundTrips += 1;
    this.batches.push(list.length);
    for (const p of list) {
      const data = (p.params as { data?: string }[] | undefined)?.[0]?.data;
      if (p.method === "eth_call" && data) {
        const sel = data.slice(0, 10);
        this.selectors[sel] = (this.selectors[sel] ?? 0) + 1;
      }
    }
    return super._send(payload);
  }
  /** The most-repeated contract call, as `name:count` — what to attack first when this fails. */
  worst(): string {
    const [sel, n] = Object.entries(this.selectors).sort((a, b) => b[1] - a[1])[0] ?? ["none", 0];
    return `${NAMES[sel] ?? sel}:${n}`;
  }
}

const NAMES: Record<string, string> = Object.fromEntries(
  [
    "selfCallDelay(bytes4)", "proposal(uint256)", "proposalCalls(uint256)", "proposalSpends(uint256)",
    "isApproved(uint256,address)", "getSigners()", "configEpoch()", "agentPermission(address)",
    "assetLimit(address)", "threshold()", "minHumanApprovals()", "proposalCount()",
  ].map((sig) => [id(sig).slice(0, 10), sig]),
);

const fresh = () => new CountingProvider((provider as JsonRpcProvider)._getConnection().url, undefined, { staticNetwork: true, cacheTimeout: -1 });

describe("RPC cost of the app's read paths", () => {
  it("stays within budget for a 3-signer vault", async () => {
    const signers: SignerInfo[] = [
      { address: account(1).address, type: SignerType.KEY },
      { address: account(2).address, type: SignerType.KEY },
      { address: account(3).address, type: SignerType.AGENT },
    ];
    const { created } = await createVault(signers, 2, 1, 10n ** 18n);
    const address = created.account;

    // The Overview screen. The first read is the cold one; what the app actually pays, over and
    // over for as long as a vault is open, is the repeat poll — and that one must stay cheap,
    // because the guard addresses and the self-call delays are cached until the epoch changes.
    // useVault memoizes the instance, so polling reuses it exactly like this.
    const snap = fresh();
    const vault = new LithoVault(address, { provider: snap });
    await vault.snapshot();
    const cold = snap.calls;
    expect(cold, `snapshot() got more expensive; worst offender ${snap.worst()}`).toBeLessThanOrEqual(50);

    const coldTrips = snap.roundTrips;
    await vault.snapshot();
    const repeat = snap.calls - cold;
    expect(repeat, `a repeat snapshot() on the same instance got more expensive — the epoch-keyed cache is not holding; worst offender ${snap.worst()}`).toBeLessThanOrEqual(25);

    // Round trips, not calls, are what the user waits for: ethers batches everything issued in one
    // tick, so a call awaited on its own is a whole trip to the endpoint by itself. snapshot() is
    // deliberately two batches — what needs nothing first, then what needs those answers — so a
    // regression here means someone reintroduced a sequential await, which no call count catches.
    const repeatTrips = snap.roundTrips - coldTrips;
    expect(repeatTrips, `a repeat snapshot() now takes ${repeatTrips} round trips instead of 2 — something is awaited on its own again; batches were [${snap.batches}]`).toBeLessThanOrEqual(2);
    expect(coldTrips, `a first snapshot() now takes ${coldTrips} round trips; batches were [${snap.batches}]`).toBeLessThanOrEqual(4);

    const signer = new LithoVault(address, { provider }).withSigner(account(1));
    for (let i = 0; i < 3; i++) {
      await (await signer.propose([{ target: account(9).address, value: 1n, data: "0x" }])).wait();
    }

    // The Proposals screen. Grows per proposal, so the budget is per-proposal, not a flat number.
    const list = fresh();
    await new LithoVault(address, { provider: list }).listProposals({ limit: 3 });
    expect(list.calls / 3, `listProposals() got more expensive per proposal; worst offender ${list.worst()}`).toBeLessThanOrEqual(13);
    // A list shares one context and one batch per proposal, so trips must not grow with the count.
    expect(list.roundTrips, `listProposals(3) now takes ${list.roundTrips} round trips; batches were [${list.batches}]`).toBeLessThanOrEqual(4);

    const open = fresh();
    await new LithoVault(address, { provider: open }).openProposals();
    expect(open.calls, `openProposals() got more expensive; worst offender ${open.worst()}`).toBeLessThanOrEqual(42);
    expect(open.roundTrips, `openProposals() now takes ${open.roundTrips} round trips; batches were [${open.batches}]`).toBeLessThanOrEqual(5);
  }, 180_000);
});
