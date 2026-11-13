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
  SignerType,
  createAccount,
} from "./helpers";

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

describe("06b · Measured outflows (hardening)", function () {
  async function outflowFixture() {
    const f = await baseFixture();
    const t1363 = await (await ethers.getContractFactory("MockToken1363")).deploy();
    await t1363.mint(await f.account.getAddress(), 1000n);
    return { ...f, t1363 };
  }
  const tac = (t: { interface: { encodeFunctionData(n: string, a: unknown[]): string } }, to: string, n: bigint) =>
    t.interface.encodeFunctionData("transferAndCall", [to, n, "0x"]);

  it("charges undeclared token outflows against the per-transaction limit", async function () {
    const { account, alice, bob, frank, t1363 } = await loadFixture(outflowFixture);
    const tk = await t1363.getAddress();
    await govern(account, [alice, bob], "setAssetLimit", [tk, 100n, 0]);
    expect(await account.limitedAssets()).to.deep.equal([tk]);
    // transferAndCall is not decoded, so the proposal is accepted...
    const id = await proposeAndApprove(account, alice, [call(tk, tac(t1363, frank.address, 150n))], [bob]);
    expect((await account.proposalSpends(id)).length).to.equal(0);
    // ...but the measured balance drop is enforced at execution.
    await expect(account.connect(bob).execute(id))
      .to.be.revertedWithCustomError(account, "TxLimitExceeded")
      .withArgs(tk, 150n, 100n);
    expect(await t1363.balanceOf(frank.address)).to.equal(0n);
  });

  it("charges undeclared token outflows to the daily budget", async function () {
    const { account, alice, bob, frank, t1363 } = await loadFixture(outflowFixture);
    const tk = await t1363.getAddress();
    await govern(account, [alice, bob], "setAssetLimit", [tk, 0, 150n]);
    const a = await proposeAndApprove(account, alice, [call(tk, tac(t1363, frank.address, 100n))], [bob]);
    const b = await proposeAndApprove(account, alice, [call(tk, tac(t1363, frank.address, 100n))], [bob]);
    await account.connect(bob).execute(a);
    expect(await account.spentPerDay(tk, await account.currentDay())).to.equal(100n);
    await expect(account.connect(bob).execute(b)).to.be.revertedWithCustomError(account, "BudgetExceeded");
    await increaseTime(DAY);
    await account.connect(bob).execute(b);
  });

  it("counts the larger of declared and measured amounts (no double charge)", async function () {
    const { account, alice, bob, frank, token } = await loadFixture(outflowFixture);
    const tk = await token.getAddress();
    await govern(account, [alice, bob], "setAssetLimit", [tk, 0, 1000n]);
    const id = await proposeAndApprove(account, alice, [call(tk, token.interface.encodeFunctionData("transfer", [frank.address, 70n]))], [bob]);
    await account.connect(bob).execute(id);
    expect(await account.spentPerDay(tk, await account.currentDay())).to.equal(70n);
  });

  it("measures with the limits in force before the batch (a same-batch limit removal does not help)", async function () {
    const { account, alice, bob, frank, t1363 } = await loadFixture(outflowFixture);
    const tk = await t1363.getAddress();
    await govern(account, [alice, bob], "setAssetLimit", [tk, 100n, 0]);
    const id = await proposeAndApprove(
      account,
      alice,
      [await selfCall(account, "setAssetLimit", [tk, 0, 0]), call(tk, tac(t1363, frank.address, 500n))],
      [bob],
    );
    await expect(account.connect(bob).execute(id)).to.be.revertedWithCustomError(account, "TxLimitExceeded");
  });

  it("agent-approved executions may not move more of a limited token than their calldata declares", async function () {
    const { factory, deployer, alice, bob, frank } = await loadFixture(outflowFixture);
    const [, , , , , , , , agent] = await ethers.getSigners();
    const acc = await createAccount(factory, [alice.address, bob.address, agent.address], [SignerType.KEY, SignerType.KEY, SignerType.AGENT], 2, 1, ethers.id("outflow-agent"));
    const t = await (await ethers.getContractFactory("MockToken1363")).deploy();
    await t.mint(await acc.getAddress(), 1000n);
    const tk = await t.getAddress();
    const tacSel = t.interface.getFunction("transferAndCall")!.selector;
    await governBatch(acc, [alice, bob], [
      await selfCall(acc, "setAssetLimit", [tk, 0, 10_000n]),
      await selfCall(acc, "setAgentPermission", [
        agent.address,
        { enabled: true, canPropose: true, canApprove: true, canExecute: true, requireAIAssessment: false, minHumanCosigners: 1, maxTxPerDay: 0, validAfter: 0, validUntil: 0 },
      ]),
      await selfCall(acc, "setAgentTarget", [agent.address, tk, true]),
      await selfCall(acc, "setAgentSelector", [agent.address, tacSel, true]),
    ]);
    const id = await proposeAndApprove(acc, agent, [call(tk, tac(t, frank.address, 5n))], [alice]);
    await expect(acc.connect(alice).execute(id))
      .to.be.revertedWithCustomError(acc, "UndeclaredOutflow")
      .withArgs(tk, 0n, 5n);
    // With a second human instead, the agent is not needed and the (limited) outflow is charged.
    await acc.connect(bob).approve(id);
    await acc.connect(agent).revoke(id);
    await acc.connect(alice).execute(id);
    expect(await acc.spentPerDay(tk, await acc.currentDay())).to.equal(5n);
    void deployer;
  });

  it("an agent may still call an ordinary contract method it is allowlisted for", async function () {
    const { factory, alice, bob, recorder } = await loadFixture(outflowFixture);
    const [, , , , , , , , agent] = await ethers.getSigners();
    const acc = await createAccount(factory, [alice.address, bob.address, agent.address], [SignerType.KEY, SignerType.KEY, SignerType.AGENT], 2, 1, ethers.id("agent-plain-call"));
    const target = await recorder.getAddress();
    const sel = recorder.interface.getFunction("record")!.selector;
    await governBatch(acc, [alice, bob], [
      await selfCall(acc, "setAgentPermission", [
        agent.address,
        { enabled: true, canPropose: true, canApprove: true, canExecute: true, requireAIAssessment: false, minHumanCosigners: 1, maxTxPerDay: 0, validAfter: 0, validUntil: 0 },
      ]),
      await selfCall(acc, "setAgentTarget", [agent.address, target, true]),
      await selfCall(acc, "setAgentSelector", [agent.address, sel, true]),
    ]);
    // Guards the LEP100-15 vendor vector `agent-target`: an agent allowlisted for an ordinary,
    // non-token contract method must be able to use it. A propose-time blocklist on selectors the
    // budget decoder does not know would break this, which is why AV-01 is not fixed that way.
    await acc.connect(agent).propose([call(target, recorder.interface.encodeFunctionData("record", [1n]))], 0, 0, ZERO_HASH);
    const id = await acc.proposalCount();
    expect((await acc.proposal(id)).proposer).to.equal(agent.address);
  });

  it("a limited token whose balanceOf fails blocks outgoing batches, but can still be governed away", async function () {
    const { account, alice, bob } = await loadFixture(outflowFixture);
    const broken = await (await ethers.getContractFactory("BrokenBalanceToken")).deploy();
    const b = await broken.getAddress();
    await govern(account, [alice, bob], "setAssetLimit", [b, 1n, 1n]);
    // Anything that calls out of the vault fails closed while a limited balance is unreadable: an
    // outflow of exactly this token could be hiding behind the failed read (LV-02).
    const id = await proposeAndApprove(account, alice, [call(b, broken.interface.encodeFunctionData("ping"))], [bob]);
    await expect(account.connect(bob).execute(id)).to.be.revertedWithCustomError(account, "LimitedAssetBalanceUnreadable");
    // A configuration-only proposal moves nothing, so it still executes and the limit can be
    // dropped — one permanently broken token can never strand the account.
    await govern(account, [alice, bob], "setAssetLimit", [b, 0, 0]);
    expect(await account.limitedAssets()).to.deep.equal([]);
    const id2 = await proposeAndApprove(account, alice, [call(b, broken.interface.encodeFunctionData("ping"))], [bob]);
    await account.connect(bob).execute(id2);
  });

  it("a balance that goes from readable to unreadable within one execution is caught, but does not brick the account", async function () {
    const { account, alice, bob, frank } = await loadFixture(outflowFixture);
    const flaky = await (await ethers.getContractFactory("FlakyBalanceToken")).deploy();
    const f = await flaky.getAddress();
    await flaky.mint(await account.getAddress(), 1000n);
    await govern(account, [alice, bob], "setAssetLimit", [f, 0, 10_000n]);
    // sneakyTransfer is a selector the spend decoder does not recognize, so the outflow is only
    // declared via the post-batch balance read — which this same batch then breaks.
    const id = await proposeAndApprove(
      account,
      alice,
      [call(f, flaky.interface.encodeFunctionData("sneakyTransfer", [frank.address, 5n])), call(f, flaky.interface.encodeFunctionData("setBroken", [true]))],
      [bob],
    );
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "LimitedAssetBalanceUnreadable");
    // The whole batch reverted, including setBroken, so the token is still readable — but even
    // if it had been left broken, governance must still be able to recover: a proposal whose
    // calls do not touch the broken asset's balance (here, dropping its limit) must still execute.
    await flaky.setBroken(true);
    await govern(account, [alice, bob], "setAssetLimit", [f, 0, 0]);
    expect(await account.limitedAssets()).to.deep.equal([]);
  });

  it("a limited token unreadable before the batch cannot hide an outflow either (LV-02)", async function () {
    const { account, alice, bob, frank } = await loadFixture(outflowFixture);
    const flaky = await (await ethers.getContractFactory("FlakyBalanceToken")).deploy();
    const f = await flaky.getAddress();
    await flaky.mint(await account.getAddress(), 1000n);
    await govern(account, [alice, bob], "setAssetLimit", [f, 0, 10n]);
    // The reverse of the sequence above, and the one that actually hides funds: balanceOf already
    // fails when the pre-batch snapshot is taken, and works again by the time the post-batch read
    // happens, so a naive "before vs after" sees no decrease at all.
    await flaky.setBroken(true);
    const id = await proposeAndApprove(
      account,
      alice,
      [
        call(f, flaky.interface.encodeFunctionData("setBroken", [false])),
        call(f, flaky.interface.encodeFunctionData("sneakyTransfer", [frank.address, 100n])),
      ],
      [bob],
    );
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "LimitedAssetBalanceUnreadable");
    await flaky.setBroken(false);
    expect(await flaky.balanceOf(frank.address)).to.equal(0n);
  });

  it("tracks limited tokens (add, remove) and caps them at 16", async function () {
    const { account, alice, bob } = await loadFixture(outflowFixture);
    const tokens = Array.from({ length: 16 }, () => ethers.Wallet.createRandom().address);
    await governBatch(account, [alice, bob], await Promise.all(tokens.map((t) => selfCall(account, "setAssetLimit", [t, 1n, 0]))));
    expect((await account.limitedAssets()).length).to.equal(16);
    const extra = await proposeAndApprove(account, alice, [await selfCall(account, "setAssetLimit", [ethers.Wallet.createRandom().address, 1n, 0])], [bob]);
    await expect(account.connect(alice).execute(extra)).to.be.revertedWithCustomError(account, "CallFailed");
    await governBatch(account, [alice, bob], [
      await selfCall(account, "setAssetLimit", [tokens[3], 0, 0]),
      await selfCall(account, "setAssetLimit", [tokens[5], 2n, 0]), // update keeps it listed
    ]);
    const listed = [...(await account.limitedAssets())];
    expect(listed.length).to.equal(15);
    expect(listed).to.not.include(tokens[3]);
    expect(listed).to.include(tokens[5]);
    // Native limits are not listed (native is always measured).
    await govern(account, [alice, bob], "setAssetLimit", [NATIVE, 1n, 0]);
    expect((await account.limitedAssets()).length).to.equal(15);
  });
});
