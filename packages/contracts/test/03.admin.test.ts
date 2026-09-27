import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  ProposalState,
  SignerType,
  baseFixture,
  call,
  govern,
  governBatch,
  proposeAndApprove,
  selfCall,
  proposalState,
  isSigner,
} from "./helpers";

describe("03 · Signer administration and configuration epoch", function () {
  it("every admin function is self-call only (no unilateral signer)", async function () {
    const { account, alice, dave } = await loadFixture(baseFixture);
    const direct: Array<() => Promise<unknown>> = [
      () => account.connect(alice).addSigner(dave.address, SignerType.KEY, 2),
      () => account.connect(alice).removeSigner(dave.address, 2),
      () => account.connect(alice).replaceSigner(alice.address, dave.address),
      () => account.connect(alice).changeThreshold(1),
      () => account.connect(alice).setMinHumanApprovals(1),
      () => account.connect(alice).setDefaultDelay(0),
      () => account.connect(alice).setSelfCallDelay("0x12345678", 0),
      () => account.connect(alice).setAssetLimit(ethers.ZeroAddress, 0, 0),
      () => account.connect(alice).setTargetAllowlistEnabled(true),
      () => account.connect(alice).setTargetAllowed(dave.address, true),
      () => account.connect(alice).setTargetDenied(dave.address, true),
      () => account.connect(alice).approveHash(ethers.id("x"), true),
      () => account.connect(alice).cancelRecovery(1),
    ];
    for (const run of direct) await expect(run()).to.be.revertedWithCustomError(account, "OnlySelf");
  });

  it("adds a signer and sets the resulting threshold", async function () {
    const { account, alice, bob, dave } = await loadFixture(baseFixture);
    await govern(account, [alice, bob], "addSigner", [dave.address, SignerType.KEY, 3]);
    expect(await account.signerType(dave.address)).to.equal(SignerType.KEY);
    expect(await account.threshold()).to.equal(3n);
    expect(await account.signerCounts()).to.deep.equal([4n, 0n, 0n]);
  });

  it("removes a signer; the removed signer's approval no longer counts", async function () {
    const { account, alice, bob, carol, frank } = await loadFixture(baseFixture);
    await govern(account, [alice, bob], "removeSigner", [carol.address, 2]);
    expect(await isSigner(account, carol.address)).to.equal(false);
    const [signers] = await account.getSigners();
    expect([...signers]).to.have.members([alice.address, bob.address]);
    await expect(account.connect(carol).propose([call(frank.address)], 0, 0, ethers.ZeroHash)).to.be.revertedWithCustomError(
      account,
      "NotAuthorized",
    );
  });

  it("refuses to remove a signer when the threshold or human minimum would break", async function () {
    const { account, alice, bob, carol } = await loadFixture(baseFixture);
    // Removing one of three with threshold 3 leaves 2 < 3: the whole execution reverts.
    const id = await proposeAndApprove(account, alice, [await selfCall(account, "removeSigner", [carol.address, 3])], [bob]);
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
    expect(await isSigner(account, carol.address)).to.equal(true);
    // Removing an unknown signer fails too.
    const id2 = await proposeAndApprove(account, alice, [await selfCall(account, "removeSigner", [ethers.Wallet.createRandom().address, 2])], [bob]);
    await expect(account.connect(alice).execute(id2)).to.be.revertedWithCustomError(account, "CallFailed");
  });

  it("cannot remove the last human even with agents present", async function () {
    const { factory } = await loadFixture(baseFixture);
    const [, a, agent] = await ethers.getSigners();
    const { createAccount } = await import("./helpers");
    const acc = await createAccount(factory, [a.address, agent.address], [SignerType.KEY, SignerType.AGENT], 1, 1, ethers.id("solo"));
    const id = await proposeAndApprove(acc, a, [await selfCall(acc, "removeSigner", [a.address, 1])]);
    await expect(acc.connect(a).execute(id)).to.be.revertedWithCustomError(acc, "CallFailed");
  });

  it("replaces a signer atomically (same slot and type)", async function () {
    const { account, alice, bob, carol, dave } = await loadFixture(baseFixture);
    await govern(account, [alice, bob], "replaceSigner", [carol.address, dave.address]);
    const [signers, types] = await account.getSigners();
    expect(signers).to.deep.equal([alice.address, bob.address, dave.address]);
    expect(types.map(Number)).to.deep.equal([1, 1, 1]);
    expect(await account.signerCounts()).to.deep.equal([3n, 0n, 0n]);
  });

  it("refuses malicious replacements: existing signer, zero, self, unknown old signer", async function () {
    const { account, alice, bob, carol } = await loadFixture(baseFixture);
    const addr = await account.getAddress();
    for (const [oldS, newS] of [
      [carol.address, bob.address],
      [carol.address, ethers.ZeroAddress],
      [carol.address, addr],
      [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address],
    ]) {
      const id = await proposeAndApprove(account, alice, [await selfCall(account, "replaceSigner", [oldS, newS])], [bob]);
      await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
    }
  });

  it("changes the threshold within 1..approvers only", async function () {
    const { account, alice, bob, carol } = await loadFixture(baseFixture);
    await govern(account, [alice, bob], "changeThreshold", [3]);
    expect(await account.threshold()).to.equal(3n);
    for (const bad of [0, 4]) {
      const id = await proposeAndApprove(account, alice, [await selfCall(account, "changeThreshold", [bad])], [bob, carol]);
      await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
    }
  });

  it("sets the minimum human approvals within 1..min(threshold, humans)", async function () {
    const { account, alice, bob, carol } = await loadFixture(baseFixture);
    await govern(account, [alice, bob], "setMinHumanApprovals", [2]);
    expect(await account.minHumanApprovals()).to.equal(2n);
    for (const bad of [0, 3]) {
      const id = await proposeAndApprove(account, alice, [await selfCall(account, "setMinHumanApprovals", [bad])], [bob, carol]);
      await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
    }
  });

  it("every configuration change bumps the epoch and makes older proposals stale", async function () {
    const { account, alice, bob, carol, dave, frank } = await loadFixture(baseFixture);
    const payment = await proposeAndApprove(account, alice, [call(frank.address, "0x", 1n)], [bob]);
    expect(await proposalState(account, payment)).to.equal(ProposalState.READY);
    await govern(account, [alice, bob], "addSigner", [dave.address, SignerType.KEY, 2]);
    const changes = await account.queryFilter(account.filters.ConfigurationChanged());
    expect(changes.map((e) => [e.args.previousEpoch, e.args.newEpoch])).to.deep.equal([[1n, 2n]]);
    expect(await account.configEpoch()).to.equal(2n);
    expect(await proposalState(account, payment)).to.equal(ProposalState.STALE);
    await expect(account.connect(alice).execute(payment)).to.be.revertedWithCustomError(account, "StaleProposal");
    await expect(account.connect(carol).approve(payment)).to.be.revertedWithCustomError(account, "StaleProposal");
    // A stale proposal can still be cancelled by its proposer.
    await expect(account.connect(alice).cancel(payment)).to.emit(account, "ProposalCancelled");
  });

  it("a batch can rotate a signer and change the threshold atomically", async function () {
    const { account, alice, bob, carol, dave, eve } = await loadFixture(baseFixture);
    await governBatch(account, [alice, bob], [
      await selfCall(account, "replaceSigner", [carol.address, dave.address]),
      await selfCall(account, "addSigner", [eve.address, SignerType.KEY, 3]),
    ]);
    expect(await account.threshold()).to.equal(3n);
    expect(await account.configEpoch()).to.equal(3n);
    const [signers] = await account.getSigners();
    expect(signers).to.deep.equal([alice.address, bob.address, dave.address, eve.address]);
  });

  it("adding a signer beyond 50 fails", async function () {
    const { factory } = await loadFixture(baseFixture);
    const [, a] = await ethers.getSigners();
    const others = Array.from({ length: 49 }, () => ethers.Wallet.createRandom().address);
    const { createAccount } = await import("./helpers");
    const acc = await createAccount(factory, [a.address, ...others], [1, ...others.map(() => 1)], 1, 1, ethers.id("fifty"));
    const id = await proposeAndApprove(acc, a, [await selfCall(acc, "addSigner", [ethers.Wallet.createRandom().address, 1, 1])]);
    await expect(acc.connect(a).execute(id)).to.be.revertedWithCustomError(acc, "CallFailed");
  });
});
