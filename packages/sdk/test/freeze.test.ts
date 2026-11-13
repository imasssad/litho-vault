import { Wallet, parseEther } from "ethers";
import { describe, expect, it } from "vitest";
import {
  AIBlock,
  FreezeGuardClient,
  Registry,
  callBuilders,
  describeError,
  describeEvent,
  describeFreeze,
  freezeCalls,
  freezeConfigErrors,
  proposalIdFromReceipt,
  reviewDraft,
  reviewProposal,
  vaultHistory,
  type LithoVault,
} from "../src";
import { account, addresses, createVault, increaseTime, keys, latestTimestamp, provider } from "./helpers";

const alice = account(1);
const bob = account(2);
const carol = account(3);
const HOUR = 3600n;
const config = { enabled: true, threshold: 2, duration: 24n * HOUR, cooldown: 48n * HOUR };

/** Propose, approve with bob, wait out any timelock and execute. */
async function govern(vault: LithoVault, calls: Parameters<LithoVault["propose"]>[0]) {
  const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose(calls)).wait());
  await (await vault.withSigner(bob).approve(id)).wait();
  await (await vault.withSigner(bob).execute(id)).wait();
  return id;
}

describe("emergency freeze", () => {
  it("is read into the snapshot, decoded in reviews, enforced, lifted and shown in history", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 2, 1, parseEther("3"));
    const registry = new Registry(provider);
    let snap = await vault.snapshot();
    expect(snap.freezeGuard).toBe(addresses.freezeGuard);
    expect(snap.freeze).toMatchObject({ frozen: false, config: { enabled: false } });
    expect(describeFreeze(snap.freeze, snap.blockTimestamp)).toBe("Off");

    // Settings: an ordinary proposal calling the FreezeGuard, decoded as configuration (no unknown-contract warning).
    const calls = freezeCalls(vault.address, snap.freezeGuard);
    const draft = await reviewDraft(vault, [calls.configure(config)], { registry, snapshot: snap });
    expect(draft.decodedCalls[0]!.summary).toBe("Turn on the emergency freeze: 2 signers can freeze it for 1 day, cooldown 2 days");
    expect(draft.warnings.map((w) => w.code)).not.toContain("unknown-contract-call");
    await govern(vault, [calls.configure(config)]);

    // Votes.
    const guard = new FreezeGuardClient(snap.freezeGuard, provider);
    await (await guard.withSigner(alice).vote(vault.address)).wait();
    expect(await guard.hasVoted(vault.address, alice.address, await latestTimestamp())).toBe(true);
    snap = await vault.snapshot();
    expect(describeFreeze(snap.freeze, snap.blockTimestamp)).toContain("1 of 2 votes now");
    await (await guard.withSigner(bob).vote(vault.address)).wait();
    snap = await vault.snapshot();
    expect(snap.freeze.frozen).toBe(true);
    expect(describeFreeze(snap.freeze, snap.blockTimestamp)).toMatch(/^Frozen for /);
    await expect(guard.withSigner(carol).vote(vault.address)).rejects.toSatisfy((e) => describeError(e) === "The vault is already frozen");

    // An outgoing transfer: the review warns and blocks; execution is refused on-chain.
    const to = Wallet.createRandom().address;
    const review = await reviewDraft(vault, [callBuilders.native(to, 1n)], { registry, snapshot: snap });
    expect(review.warnings[0]!.code).toBe("vault-frozen");
    expect(review.blocked).toBe(false); // it can still be proposed, to run after the freeze
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(to, 1n)])).wait());
    await (await vault.withSigner(bob).approve(id)).wait();
    expect((await vault.proposalDetails(id)).status.aiBlock).toBe(AIBlock.FROZEN);
    const proposalReview = await reviewProposal(vault, id, { registry });
    expect(proposalReview.review.blocked).toBe(true);
    await expect(vault.withSigner(bob).execute(id)).rejects.toSatisfy((e) => /vault is frozen/.test(describeError(e)));

    // Lifting runs while frozen; the transfer then executes.
    await govern(vault, [calls.lift()]);
    expect((await vault.snapshot()).freeze.frozen).toBe(false);
    await (await vault.withSigner(bob).execute(id)).wait();
    expect(await provider.getBalance(to)).toBe(1n);

    // History shows the whole story.
    const events = await vaultHistory(provider, vault.address, { aiGuard: snap.aiGuard, recoveryGuard: snap.recoveryGuard, freezeGuard: snap.freezeGuard }, { fromBlock: 0 });
    const names = events.map((e) => e.name);
    for (const n of ["FreezeConfigured", "FreezeVoted", "Frozen", "Unfrozen"]) expect(names).toContain(n);
    expect(describeEvent(events.find((e) => e.name === "Unfrozen")!)).toBe("Emergency freeze lifted");
  });

  it("freeze ends by itself and validates settings", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 2, 1, parseEther("1"));
    const snap = await vault.snapshot();
    await govern(vault, [freezeCalls(vault.address, snap.freezeGuard).configure({ ...config, threshold: 1, duration: HOUR })]);
    await (await new FreezeGuardClient(snap.freezeGuard, provider).withSigner(carol).vote(vault.address)).wait();
    expect((await vault.snapshot()).freeze.frozen).toBe(true);
    await increaseTime(Number(HOUR) + 1);
    expect((await vault.snapshot()).freeze.frozen).toBe(false);

    expect(freezeConfigErrors({ ...config, threshold: 4 }, 3)).toEqual(["Only 3 human signers can vote"]);
    expect(freezeConfigErrors({ ...config, duration: 8n * 24n * HOUR }, 3)).toEqual(["A freeze lasts between 1 hour and 7 days"]);
    expect(freezeConfigErrors({ ...config, enabled: false, threshold: 0 }, 3)).toEqual([]);
  });
});
