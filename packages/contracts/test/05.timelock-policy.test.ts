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
} from "./helpers";

describe("05 · Timelock guard", function () {
  it("applies the default delay to every proposal", async function () {
    const { account, alice, bob, frank } = await loadFixture(baseFixture);
    await govern(account, [alice, bob], "setDefaultDelay", [3600]);
    expect(await account.defaultDelay()).to.equal(3600n);
    const id = await proposeAndApprove(account, alice, [call(frank.address, "0x", 1n)], [bob]);
    expect(await account.proposalState(id)).to.equal(ProposalState.QUEUED);
    await expect(account.connect(bob).execute(id)).to.be.revertedWithCustomError(account, "TimelockActive");
    await increaseTime(3600);
    expect(await account.proposalState(id)).to.equal(ProposalState.READY);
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
});

describe("06 · Policy and budget guards", function () {
  it("denied targets are blocked; self-calls are exempt from target lists", async function () {
    const { account, alice, bob, frank, recorder } = await loadFixture(baseFixture);
    const r = await recorder.getAddress();
    await govern(account, [alice, bob], "setTargetDenied", [r, true]);
    expect(await account.targetDenied(r)).to.equal(true);
    await expect(account.connect(alice).propose([call(r)], 0, 0, ZERO_HASH))
      .to.be.revertedWithCustomError(account, "TargetDenied")
      .withArgs(r);
    await expect(account.connect(alice).propose([await selfCall(account, "changeThreshold", [2])], 0, 0, ZERO_HASH)).to.emit(
      account,
      "ProposalCreated",
    );
    void frank;
  });

  it("allowlist mode only permits allowed targets", async function () {
    const { account, alice, bob, frank, recorder } = await loadFixture(baseFixture);
    const r = await recorder.getAddress();
    await governBatch(account, [alice, bob], [
      await selfCall(account, "setTargetAllowlistEnabled", [true]),
      await selfCall(account, "setTargetAllowed", [r, true]),
    ]);
    await expect(account.connect(alice).propose([call(frank.address)], 0, 0, ZERO_HASH))
      .to.be.revertedWithCustomError(account, "TargetNotAllowed")
      .withArgs(frank.address);
    await expect(account.connect(alice).propose([call(r)], 0, 0, ZERO_HASH)).to.emit(account, "ProposalCreated");
  });

  it("target list entries cannot be the account itself or zero", async function () {
    const { account, alice, bob } = await loadFixture(baseFixture);
    for (const fn of ["setTargetAllowed", "setTargetDenied"]) {
      for (const t of [await account.getAddress(), ethers.ZeroAddress]) {
        const id = await proposeAndApprove(account, alice, [await selfCall(account, fn, [t, true])], [bob]);
        await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
      }
    }
  });

  it("enforces per-transaction LITHO limits across the whole batch", async function () {
    const { account, alice, bob, frank } = await loadFixture(baseFixture);
    const one = ethers.parseEther("1");
    await govern(account, [alice, bob], "setAssetLimit", [NATIVE, one, 0]);
    expect((await account.assetLimit(NATIVE)).maxPerTx).to.equal(one);
    await expect(account.connect(alice).propose([call(frank.address, "0x", one + 1n)], 0, 0, ZERO_HASH))
      .to.be.revertedWithCustomError(account, "TxLimitExceeded")
      .withArgs(NATIVE, one + 1n, one);
    // Splitting into two calls in one proposal does not help.
    const half = one / 2n + 1n;
    await expect(
      account.connect(alice).propose([call(frank.address, "0x", half), call(frank.address, "0x", half)], 0, 0, ZERO_HASH),
    ).to.be.revertedWithCustomError(account, "TxLimitExceeded");
    await expect(account.connect(alice).propose([call(frank.address, "0x", one)], 0, 0, ZERO_HASH)).to.emit(account, "ProposalCreated");
  });

  it("counts LEP100/ERC-20 transfer, approve, increaseAllowance and transferFrom(from account)", async function () {
    const { account, alice, bob, frank, token } = await loadFixture(baseFixture);
    const tk = await token.getAddress();
    const addr = await account.getAddress();
    await govern(account, [alice, bob], "setAssetLimit", [tk, 100n, 0]);
    const iface = new ethers.Interface([
      "function transfer(address,uint256)",
      "function approve(address,uint256)",
      "function increaseAllowance(address,uint256)",
      "function transferFrom(address,address,uint256)",
    ]);
    for (const data of [
      iface.encodeFunctionData("transfer", [frank.address, 101n]),
      iface.encodeFunctionData("approve", [frank.address, 101n]),
      iface.encodeFunctionData("increaseAllowance", [frank.address, 101n]),
      iface.encodeFunctionData("transferFrom", [addr, frank.address, 101n]),
      iface.encodeFunctionData("transfer", [frank.address, 101n]).slice(0, 2 + 8 + 64), // malformed/short
      iface.encodeFunctionData("transferFrom", [addr, frank.address, 101n]).slice(0, 2 + 8 + 64 * 2), // malformed/short
    ]) {
      await expect(account.connect(alice).propose([call(tk, data)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
        account,
        "TxLimitExceeded",
      );
    }
    // Moving someone else's tokens (from != account) is not this account's spend.
    await expect(
      account.connect(alice).propose([call(tk, iface.encodeFunctionData("transferFrom", [frank.address, alice.address, 10_000n]))], 0, 0, ZERO_HASH),
    ).to.emit(account, "ProposalCreated");
    // Unknown selectors and empty data are not decoded as spends.
    await expect(account.connect(alice).propose([call(tk, "0xdeadbeef"), call(tk, "0x01")], 0, 0, ZERO_HASH)).to.emit(
      account,
      "ProposalCreated",
    );
  });

  it("enforces daily budgets across proposals and resets the next day", async function () {
    const { account, alice, bob, frank, token } = await loadFixture(baseFixture);
    const tk = await token.getAddress();
    await govern(account, [alice, bob], "setAssetLimit", [tk, 0, 150n]);
    const transfer = (n: bigint) => call(tk, token.interface.encodeFunctionData("transfer", [frank.address, n]));
    const a = await proposeAndApprove(account, alice, [transfer(100n)], [bob]);
    const b = await proposeAndApprove(account, alice, [transfer(100n)], [bob]);
    const big = await proposeAndApprove(account, alice, [transfer(151n)], [bob]);
    await account.connect(bob).execute(a);
    expect(await account.spentPerDay(tk, await account.currentDay())).to.equal(100n);
    await expect(account.connect(bob).execute(b))
      .to.be.revertedWithCustomError(account, "BudgetExceeded")
      .withArgs(tk, 100n, 150n);
    await expect(account.connect(bob).execute(big)).to.be.revertedWithCustomError(account, "BudgetExceeded");
    await increaseTime(DAY);
    await account.connect(bob).execute(b);
    expect(await token.balanceOf(frank.address)).to.equal(200n);
  });

  it("a failed batch does not consume budget", async function () {
    const { account, alice, bob, frank, recorder } = await loadFixture(baseFixture);
    await govern(account, [alice, bob], "setAssetLimit", [NATIVE, 0, ethers.parseEther("5")]);
    const id = await proposeAndApprove(account, alice, [
      call(frank.address, "0x", ethers.parseEther("1")),
      call(await recorder.getAddress(), recorder.interface.encodeFunctionData("fail")),
    ], [bob]);
    await expect(account.connect(bob).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
    expect(await account.spentPerDay(NATIVE, await account.currentDay())).to.equal(0n);
  });

  it("policy changes are timelocked configuration changes that void pending proposals", async function () {
    const { account, alice, bob, frank } = await loadFixture(baseFixture);
    const pay = await proposeAndApprove(account, alice, [call(frank.address, "0x", ethers.parseEther("2"))], [bob]);
    await govern(account, [alice, bob], "setAssetLimit", [NATIVE, ethers.parseEther("1"), 0]);
    await expect(account.connect(bob).execute(pay)).to.be.revertedWithCustomError(account, "StaleProposal");
  });
});
