import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  NATIVE,
  ProposalState,
  ZERO_HASH,
  baseFixture,
  call,
  increaseTime,
  now,
  proposeAndApprove,
  selfCall,
  approvalStatus,
  proposalState,
} from "./helpers";

describe("02 · Proposal lifecycle", function () {
  it("proposes, auto-approves the proposer, approves, executes once (LITHO transfer)", async function () {
    const { account, alice, bob, carol, frank } = await loadFixture(baseFixture);
    const amount = ethers.parseEther("1");
    await expect(account.connect(alice).propose([call(frank.address, "0x", amount)], 0, 0, ethers.id("memo")))
      .to.emit(account, "ProposalCreated")
      .and.to.emit(account, "ApprovalAdded")
      .withArgs(1n, alice.address);
    expect(await account.isApproved(1, alice.address)).to.equal(true);
    expect(await proposalState(account, 1)).to.equal(ProposalState.PENDING);
    await expect(account.connect(alice).execute(1)).to.be.revertedWithCustomError(account, "NotReady");

    await expect(account.connect(bob).approve(1)).to.emit(account, "ApprovalAdded").withArgs(1n, bob.address);
    expect(await proposalState(account, 1)).to.equal(ProposalState.READY);
    const status = await approvalStatus(account, 1);
    expect(status.humanApprovals).to.equal(2n);
    expect(status.requiredApprovals).to.equal(2n);
    expect(status.thresholdMet).to.equal(true);

    const tx = account.connect(bob).execute(1);
    await expect(tx).to.emit(account, "ProposalExecuted").withArgs(1n, bob.address);
    await expect(tx).to.changeEtherBalance(frank, amount);
    expect(await proposalState(account, 1)).to.equal(ProposalState.EXECUTED);
    await expect(account.connect(bob).execute(1)).to.be.revertedWithCustomError(account, "NotPending");
    await expect(account.connect(carol).approve(1)).to.be.revertedWithCustomError(account, "NotPending");
  });

  it("stores the proposal, calls, spends and metadata", async function () {
    const { account, alice, frank, token } = await loadFixture(baseFixture);
    const calls = [
      call(frank.address, "0x", 5n),
      call(await token.getAddress(), token.interface.encodeFunctionData("transfer", [frank.address, 9n])),
    ];
    const id = await proposeAndApprove(account, alice, calls, [], { metadataHash: ethers.id("m") });
    const p = await account.proposal(id);
    expect(p.proposer).to.equal(alice.address);
    expect(p.metadataHash).to.equal(ethers.id("m"));
    expect(p.configEpoch).to.equal(1n);
    const stored = await account.proposalCalls(id);
    expect(stored.length).to.equal(2);
    expect(stored[1].data).to.equal(calls[1].data);
    const spends = await account.proposalSpends(id);
    expect(spends.map((s) => [s.asset, s.amount])).to.deep.equal([
      [NATIVE, 5n],
      [await token.getAddress(), 9n],
    ]);
  });

  it("executes an atomic batch: LITHO, LEP100 token, NFT and an arbitrary call in one proposal", async function () {
    const { account, alice, bob, frank, token, recorder, deployer } = await loadFixture(baseFixture);
    const addr = await account.getAddress();
    const nft = await (await ethers.getContractFactory("MockNFT")).deploy();
    await nft.mint(addr, 1);
    const multi = await (await ethers.getContractFactory("MockMultiToken")).deploy();
    await multi.mint(addr, 3, 10);
    const calls = [
      call(frank.address, "0x", ethers.parseEther("2")),
      call(await token.getAddress(), token.interface.encodeFunctionData("transfer", [frank.address, 100n])),
      call(await nft.getAddress(), nft.interface.encodeFunctionData("transferFrom", [addr, frank.address, 1])),
      call(await multi.getAddress(), multi.interface.encodeFunctionData("safeTransferFrom", [addr, frank.address, 3, 4, "0x"])),
      call(await recorder.getAddress(), recorder.interface.encodeFunctionData("record", [21]), 7n),
    ];
    const id = await proposeAndApprove(account, alice, calls, [bob]);
    const results = await account.connect(bob).execute.staticCall(id);
    expect(ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], results[4])[0]).to.equal(42n);
    await expect(account.connect(bob).execute(id)).to.changeEtherBalance(frank, ethers.parseEther("2"));
    expect(await token.balanceOf(frank.address)).to.equal(100n);
    expect(await nft.ownerOf(1)).to.equal(frank.address);
    expect(await multi.balanceOf(frank.address, 3)).to.equal(4n);
    expect(await recorder.count()).to.equal(1n);
    expect(await recorder.lastValue()).to.equal(7n);
    expect(await recorder.lastSender()).to.equal(addr);
    void deployer;
  });

  it("reverts the whole batch if any call fails, and the proposal stays pending", async function () {
    const { account, alice, bob, frank, recorder, token } = await loadFixture(baseFixture);
    const calls = [
      call(await token.getAddress(), token.interface.encodeFunctionData("transfer", [frank.address, 100n])),
      call(await recorder.getAddress(), recorder.interface.encodeFunctionData("fail")),
    ];
    const id = await proposeAndApprove(account, alice, calls, [bob]);
    await expect(account.connect(bob).execute(id))
      .to.be.revertedWithCustomError(account, "CallFailed")
      .withArgs(1n, recorder.interface.encodeErrorResult("Error", ["CallRecorder: fail"]));
    expect(await token.balanceOf(frank.address)).to.equal(0n);
    expect(await proposalState(account, id)).to.equal(ProposalState.READY);
  });

  it("reverts atomically when the account lacks the LITHO for a call", async function () {
    const { account, alice, bob, frank } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address, "0x", ethers.parseEther("50"))], [bob]);
    await expect(account.connect(bob).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
  });

  it("rejects empty batches, oversize batches and zero targets", async function () {
    const { account, alice, frank } = await loadFixture(baseFixture);
    await expect(account.connect(alice).propose([], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(account, "InvalidCalls");
    const many = Array.from({ length: 65 }, () => call(frank.address));
    await expect(account.connect(alice).propose(many, 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(account, "InvalidCalls");
    await expect(account.connect(alice).propose([call(ethers.ZeroAddress)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
      account,
      "InvalidCalls",
    );
    const max = Array.from({ length: 64 }, () => call(frank.address));
    await expect(account.connect(alice).propose(max, 0, 0, ZERO_HASH)).to.emit(account, "ProposalCreated");
  });

  it("only signers can propose, approve or execute", async function () {
    const { account, alice, bob, eve, frank } = await loadFixture(baseFixture);
    await expect(account.connect(eve).propose([call(frank.address)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
      account,
      "NotAuthorized",
    );
    const id = await proposeAndApprove(account, alice, [call(frank.address)], [bob]);
    await expect(account.connect(eve).approve(id)).to.be.revertedWithCustomError(account, "NotAuthorized");
    await expect(account.connect(eve).execute(id)).to.be.revertedWithCustomError(account, "NotAuthorized");
  });

  it("rejects duplicate approvals and does not double count", async function () {
    const { account, alice, bob, frank } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address)]);
    await expect(account.connect(alice).approve(id)).to.be.revertedWithCustomError(account, "AlreadyApproved");
    await account.connect(bob).approve(id);
    await expect(account.connect(bob).approve(id)).to.be.revertedWithCustomError(account, "AlreadyApproved");
    expect((await approvalStatus(account, id)).humanApprovals).to.equal(2n);
  });

  it("revokes approvals: READY falls back to PENDING, and revoking twice fails", async function () {
    const { account, alice, bob, frank } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address)], [bob]);
    expect(await proposalState(account, id)).to.equal(ProposalState.READY);
    await expect(account.connect(bob).revoke(id)).to.emit(account, "ApprovalRevoked").withArgs(id, bob.address);
    expect(await proposalState(account, id)).to.equal(ProposalState.PENDING);
    await expect(account.connect(bob).revoke(id)).to.be.revertedWithCustomError(account, "NotApproved");
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "NotReady");
    await account.connect(bob).approve(id); // re-approve
    await account.connect(alice).execute(id);
    await expect(account.connect(bob).revoke(id)).to.be.revertedWithCustomError(account, "NotPending");
    await expect(account.connect(bob).revoke(99)).to.be.revertedWithCustomError(account, "ProposalNotFound");
  });

  it("proposer can cancel their own proposal; others cannot; cancelled cannot execute", async function () {
    const { account, alice, bob, frank } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address)], [bob]);
    await expect(account.connect(bob).cancel(id)).to.be.revertedWithCustomError(account, "NotAuthorized");
    await expect(account.connect(alice).cancel(id)).to.emit(account, "ProposalCancelled").withArgs(id, alice.address);
    expect(await proposalState(account, id)).to.equal(ProposalState.CANCELLED);
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "NotPending");
    await expect(account.connect(alice).cancel(id)).to.be.revertedWithCustomError(account, "NotPending");
    await expect(account.connect(alice).cancel(99)).to.be.revertedWithCustomError(account, "ProposalNotFound");
  });

  it("quorum can cancel any proposal through a self-call (no reentrancy deadlock)", async function () {
    const { account, alice, bob, carol, frank } = await loadFixture(baseFixture);
    const target = await proposeAndApprove(account, carol, [call(frank.address)]);
    const cancelId = await proposeAndApprove(account, alice, [await selfCall(account, "cancel", [target])], [bob]);
    await expect(account.connect(alice).execute(cancelId))
      .to.emit(account, "ProposalCancelled")
      .withArgs(target, await account.getAddress());
    expect(await proposalState(account, target)).to.equal(ProposalState.CANCELLED);
  });

  it("respects validAfter and validUntil; expired proposals cannot be approved or executed", async function () {
    const { account, alice, bob, carol, frank } = await loadFixture(baseFixture);
    const t = await now();
    const id = await proposeAndApprove(account, alice, [call(frank.address)], [bob], {
      validAfter: t + 100n,
      validUntil: t + 200n,
    });
    expect(await proposalState(account, id)).to.equal(ProposalState.QUEUED);
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "TimelockActive");
    await increaseTime(300);
    expect(await proposalState(account, id)).to.equal(ProposalState.EXPIRED);
    await expect(account.connect(carol).approve(id)).to.be.revertedWithCustomError(account, "ProposalExpired");
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "ProposalExpired");
    await expect(
      account.connect(alice).propose([call(frank.address)], t + 1000n, t + 500n, ZERO_HASH),
    ).to.be.revertedWithCustomError(account, "InvalidValidity");
  });

  it("executes proposals in any order (nonce order is not required)", async function () {
    const { account, alice, bob, frank, recorder } = await loadFixture(baseFixture);
    const r = await recorder.getAddress();
    const a = await proposeAndApprove(account, alice, [call(r, recorder.interface.encodeFunctionData("record", [1]))], [bob]);
    const b = await proposeAndApprove(account, alice, [call(r, recorder.interface.encodeFunctionData("record", [2]))], [bob]);
    await account.connect(bob).execute(b);
    await account.connect(bob).execute(a);
    expect(await recorder.count()).to.equal(2n);
    void frank;
  });

  it("reports NONE for unknown proposals and reverts on unknown IDs", async function () {
    const { account, alice } = await loadFixture(baseFixture);
    expect(await proposalState(account, 42)).to.equal(ProposalState.NONE);
    await expect(account.connect(alice).approve(42)).to.be.revertedWithCustomError(account, "ProposalNotFound");
    await expect(account.connect(alice).execute(42)).to.be.revertedWithCustomError(account, "ProposalNotFound");
  });
});
