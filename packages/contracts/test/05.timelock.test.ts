import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  DAY,
  NATIVE,
  ProposalState,
  ZERO_HASH,
  baseFixture,
  call,
  govern,
  governBatch,
  increaseTime,
  now,
  proposeAndApprove,
  selfCall,
  signatureBundle,
  proposalState,
} from "./helpers";

describe("05 · Timelock guard", function () {
  it("applies the default delay to every proposal", async function () {
    const { account, alice, bob, frank } = await loadFixture(baseFixture);
    await govern(account, [alice, bob], "setDefaultDelay", [3600]);
    expect(await account.defaultDelay()).to.equal(3600n);
    const id = await proposeAndApprove(account, alice, [call(frank.address, "0x", 1n)], [bob]);
    expect(await proposalState(account, id)).to.equal(ProposalState.QUEUED);
    await expect(account.connect(bob).execute(id)).to.be.revertedWithCustomError(account, "TimelockActive");
    await increaseTime(3600);
    expect(await proposalState(account, id)).to.equal(ProposalState.READY);
    await account.connect(bob).execute(id);
  });

  it("gives configuration changes their own, longer delays by function", async function () {
    const { account, alice, bob, carol, frank } = await loadFixture(baseFixture);
    const replaceSel = account.interface.getFunction("replaceSigner")!.selector;
    await governBatch(account, [alice, bob], [
      await selfCall(account, "setDefaultDelay", [60]),
      await selfCall(account, "setSelfCallDelay", [replaceSel, 12 * 3600]),
    ]);
    expect(await account.selfCallDelay(replaceSel)).to.equal(12n * 3600n);
    const t = await now();
    const pay = await proposeAndApprove(account, alice, [call(frank.address)], [bob]);
    const admin = await proposeAndApprove(account, alice, [await selfCall(account, "replaceSigner", [carol.address, frank.address])], [bob]);
    // A batch mixing both gets the longest delay.
    const mixed = await proposeAndApprove(account, alice, [call(frank.address), await selfCall(account, "replaceSigner", [carol.address, frank.address])]);
    const pPay = await account.proposal(pay);
    const pAdmin = await account.proposal(admin);
    const pMixed = await account.proposal(mixed);
    expect(pPay.executableAt - t).to.be.lessThan(120n);
    expect(pAdmin.executableAt - t).to.be.greaterThanOrEqual(12n * 3600n);
    expect(pMixed.executableAt).to.equal(pAdmin.executableAt + (pMixed.createdAt - pAdmin.createdAt));
  });

  it("cannot be bypassed by lowering the delay first (the change is itself delayed)", async function () {
    const { account, alice, bob } = await loadFixture(baseFixture);
    const thresholdSel = account.interface.getFunction("changeThreshold")!.selector;
    const delaySel = account.interface.getFunction("setSelfCallDelay")!.selector;
    await governBatch(account, [alice, bob], [
      await selfCall(account, "setSelfCallDelay", [thresholdSel, 2 * DAY]),
      await selfCall(account, "setSelfCallDelay", [delaySel, 2 * DAY]),
    ]);
    const t = await now();
    const lower = await proposeAndApprove(account, alice, [await selfCall(account, "setSelfCallDelay", [thresholdSel, 0])], [bob]);
    expect((await account.proposal(lower)).executableAt - t).to.be.greaterThanOrEqual(BigInt(2 * DAY));
    await expect(account.connect(alice).execute(lower)).to.be.revertedWithCustomError(account, "TimelockActive");
  });

  it("lowering a function's delay waits for that function's current delay, even if changing delays has none", async function () {
    const { account, alice, bob } = await loadFixture(baseFixture);
    const thresholdSel = account.interface.getFunction("changeThreshold")!.selector;
    await govern(account, [alice, bob], "setSelfCallDelay", [thresholdSel, 14 * DAY]);
    expect(await account.selfCallDelay(account.interface.getFunction("setSelfCallDelay")!.selector)).to.equal(0n);
    const t = await now();
    const lower = await proposeAndApprove(account, alice, [await selfCall(account, "setSelfCallDelay", [thresholdSel, 0])], [bob]);
    expect((await account.proposal(lower)).executableAt - t).to.be.greaterThanOrEqual(BigInt(14 * DAY));
    await expect(account.connect(alice).execute(lower)).to.be.revertedWithCustomError(account, "TimelockActive");
  });

  it("cannot be bypassed through the signature path", async function () {
    const { account, alice, bob, carol, frank, eve } = await loadFixture(baseFixture);
    await govern(account, [alice, bob], "setDefaultDelay", [DAY]);
    const id = await proposeAndApprove(account, alice, [call(frank.address)]);
    await expect(account.connect(eve).executeWithSignatures(id, await signatureBundle([bob, carol], account, id)))
      .to.be.revertedWithCustomError(account, "TimelockActive");
  });

  it("uses validAfter when it is later than the timelock, and rejects delays above 30 days", async function () {
    const { account, alice, bob, frank } = await loadFixture(baseFixture);
    const t = await now();
    const id = await proposeAndApprove(account, alice, [call(frank.address)], [], { validAfter: t + 5000n });
    expect((await account.proposal(id)).executableAt).to.equal(t + 5000n);
    for (const fn of ["setDefaultDelay", "setSelfCallDelay"]) {
      const args = fn === "setDefaultDelay" ? [31 * DAY] : ["0x12345678", 31 * DAY];
      const bad = await proposeAndApprove(account, alice, [await selfCall(account, fn, args)], [bob]);
      await expect(account.connect(alice).execute(bad)).to.be.revertedWithCustomError(account, "CallFailed");
    }
  });

  it("emergency actions (cancel, cancelRecovery, revokeAgent) skip the timelock; anything else in the batch does not", async function () {
    const { account, alice, bob, carol, frank } = await loadFixture(baseFixture);
    await govern(account, [alice, bob], "setDefaultDelay", [DAY]);
    const target = await proposeAndApprove(account, carol, [call(frank.address, "0x", 1n)]);
    const t0 = await now();
    // Cancelling runs immediately despite the one-day default delay.
    const fast = await proposeAndApprove(account, alice, [await selfCall(account, "cancel", [target])], [bob]);
    expect((await account.proposal(fast)).executableAt).to.be.lessThanOrEqual(t0 + 5n);
    await account.connect(alice).execute(fast);
    expect(await proposalState(account, target)).to.equal(ProposalState.CANCELLED);
    // cancelRecovery and revokeAgent are protective too (they may still fail for other reasons).
    for (const c of [await selfCall(account, "cancelRecovery", [1]), await selfCall(account, "revokeAgent", [frank.address])]) {
      const id = await proposeAndApprove(account, alice, [c]);
      expect((await account.proposal(id)).executableAt - (await account.proposal(id)).createdAt).to.equal(0n);
    }
    // Mixing in any other call brings the delay back.
    const mixed = await proposeAndApprove(account, alice, [await selfCall(account, "cancel", [target]), call(frank.address)]);
    const pm = await account.proposal(mixed);
    expect(pm.executableAt - pm.createdAt).to.equal(BigInt(DAY));
    const mixedAdmin = await proposeAndApprove(account, alice, [await selfCall(account, "cancel", [target]), await selfCall(account, "changeThreshold", [2])]);
    const pa = await account.proposal(mixedAdmin);
    expect(pa.executableAt - pa.createdAt).to.equal(BigInt(DAY));
  });
});
