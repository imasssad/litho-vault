import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { DAY, SignerType, ZERO_HASH, call, createAccount, deploySystem, governBatch, increaseTime, selfCall } from "./helpers";
import type { CallStruct } from "./helpers";

/**
 * Autha retest AUTHA-LVT-R2-20261119: LVT-01 (the two paths that stayed open) and LVT-07.
 *
 * Each case is Autha's own harness — LVT-H6, LVT-H7, LVT-H8 — rewritten as the regression it asked
 * for: it fails on the behaviour the retest demonstrated and passes on the fix. The originals
 * drained the vault; these assert the refusal, plus the controls that prove the refusal is the
 * accountability rule and not something broader (ordinary agent transfers still pass, level 2 is
 * still the explicit opt-in, and the delay floor binds only proposals that carry an upgrade).
 *
 * The structural lesson of LVT-H6, kept here so it is not re-learned: an agent can be the PROPOSER
 * or the APPROVER, and a rule that guards one door guards neither. The rule now runs in
 * SpendOracle._requireAccountable when an agent proposes and in AgentGuard._checkAgentEnvelope
 * when an agent approves, and these tests hold the two doors to the same answer.
 */
const permission = {
  enabled: true,
  canPropose: true,
  canApprove: true,
  canExecute: true,
  requireAIAssessment: false,
  minHumanCosigners: 1,
  maxTxPerDay: 0,
  validAfter: 0,
  validUntil: 0,
};

describe("Autha LVT-R2 — LVT-01, the two remaining paths", function () {
  async function fixture() {
    const system = await deploySystem();
    const [, alice, bob, agent, frank] = await ethers.getSigners();
    const account = await createAccount(
      system.factory,
      [alice.address, bob.address, agent.address],
      [SignerType.KEY, SignerType.KEY, SignerType.AGENT],
      2,
      1,
    );
    const vault = await account.getAddress();
    const token = await (await ethers.getContractFactory("MockToken1363")).deploy();
    const usdc = await (await ethers.getContractFactory("MockToken")).deploy();
    const router = await (await ethers.getContractFactory("MockRouter")).deploy();
    const spender = await (await ethers.getContractFactory("ApprovalSpender")).deploy();
    await token.mint(vault, 1000n);
    await usdc.mint(vault, 1000n);
    return { ...system, account, vault, token, usdc, router, spender, alice, bob, agent, frank };
  }

  type F = Awaited<ReturnType<typeof fixture>>;

  /** The envelope Autha's harness grants: both attack targets at `level`, the attack selectors allowed. */
  async function grant(f: F, level: number, extra: CallStruct[] = []) {
    await governBatch(f.account, [f.alice, f.bob], [
      await selfCall(f.account, "setAgentPermission", [f.agent.address, permission]),
      await selfCall(f.account, "setAgentTarget", [f.agent.address, await f.token.getAddress(), level]),
      await selfCall(f.account, "setAgentSelector", [f.agent.address, f.token.interface.getFunction("transferAndCall")!.selector, true]),
      await selfCall(f.account, "setAgentSelector", [f.agent.address, f.token.interface.getFunction("approveAndCall")!.selector, true]),
      await selfCall(f.account, "setAgentTarget", [f.agent.address, await f.router.getAddress(), level]),
      await selfCall(f.account, "setAgentSelector", [f.agent.address, f.router.interface.getFunction("swapExactIn")!.selector, true]),
      ...extra,
    ]);
  }

  const attackA = async (f: F) =>
    call(await f.token.getAddress(), f.token.interface.encodeFunctionData("transferAndCall", [f.frank.address, 1000n, "0x"]));
  const attackB = async (f: F) =>
    call(await f.router.getAddress(), f.router.interface.encodeFunctionData("swapExactIn", [await f.usdc.getAddress(), 1000n, f.frank.address]));

  async function humanProposes(f: F, c: CallStruct) {
    await (await f.account.connect(f.alice).propose([c], 0, 0, ZERO_HASH)).wait();
    return f.account.proposalCount();
  }

  describe("path 1 (LVT-H6): a human proposes, the agent approves", function () {
    it("Attack A: the agent's approval of transferAndCall is refused", async function () {
      const f = await loadFixture(fixture);
      await grant(f, 1);
      const id = await humanProposes(f, await attackA(f));
      // This exact approve carried the R1 attack with the roles swapped: human 1 + agent 1 met
      // the threshold of 2, nothing weighed the asset, and the vault drained (Autha LVT-H6).
      await expect(f.account.connect(f.agent).approve(id)).to.be.revertedWithCustomError(f.account, "AgentCallNotAccountable");
      expect(await f.token.balanceOf(f.frank.address)).to.equal(0n);
    });

    it("Attack B: the agent's approval of the router call is refused", async function () {
      const f = await loadFixture(fixture);
      // The standing allowance the router pulls through, granted by the humans as in the harness.
      await governBatch(f.account, [f.alice, f.bob], [
        call(await f.usdc.getAddress(), f.usdc.interface.encodeFunctionData("approve", [await f.router.getAddress(), 1000n])),
      ]);
      await grant(f, 1);
      const id = await humanProposes(f, await attackB(f));
      await expect(f.account.connect(f.agent).approve(id)).to.be.revertedWithCustomError(f.account, "AgentCallNotAccountable");
      expect(await f.usdc.balanceOf(f.frank.address)).to.equal(0n);
    });

    it("level 2 is still the explicit opt-in: the same approval passes", async function () {
      const f = await loadFixture(fixture);
      await grant(f, 2);
      const id = await humanProposes(f, await attackA(f));
      await (await f.account.connect(f.agent).approve(id)).wait();
      await (await f.account.connect(f.alice).execute(id)).wait();
      expect(await f.token.balanceOf(f.frank.address)).to.equal(1000n);
    });

    it("the two doors agree: what the agent may not propose, it may not approve", async function () {
      const f = await loadFixture(fixture);
      await grant(f, 1);
      // Propose door (Autha's LVT-H1 rerun, still refused)…
      await expect(f.account.connect(f.agent).propose([await attackA(f)], 0, 0, ZERO_HASH))
        .to.be.revertedWithCustomError(f.account, "AgentCallNotAccountable");
      // …and the approve door, same call, same answer.
      const id = await humanProposes(f, await attackA(f));
      await expect(f.account.connect(f.agent).approve(id)).to.be.revertedWithCustomError(f.account, "AgentCallNotAccountable");
    });

    it("an agent's approval of a decoded transfer still passes, measured against its caps", async function () {
      const f = await loadFixture(fixture);
      const t = await f.token.getAddress();
      await grant(f, 1, [
        await selfCall(f.account, "setAgentSelector", [f.agent.address, f.token.interface.getFunction("transfer")!.selector, true]),
        await selfCall(f.account, "setAssetLimit", [t, 100n, 100n]),
        await selfCall(f.account, "setAgentAssetLimit", [f.agent.address, t, 100n, 100n]),
      ]);
      const id = await humanProposes(f, call(t, f.token.interface.encodeFunctionData("transfer", [f.frank.address, 50n])));
      await (await f.account.connect(f.agent).approve(id)).wait();
      await (await f.account.connect(f.alice).execute(id)).wait();
      expect(await f.token.balanceOf(f.frank.address)).to.equal(50n);
    });
  });

  describe("path 2 (LVT-H7): an opaque allowance on a measured asset", function () {
    it("approveAndCall at level 1 is refused even though the target carries an account-wide limit", async function () {
      const f = await loadFixture(fixture);
      const t = await f.token.getAddress();
      await grant(f, 1, [await selfCall(f.account, "setAssetLimit", [t, 100n, 100n])]);
      // The old rule excused any undecoded selector on a limited target, on the ground that the
      // outflow guard would measure it. An allowance moves nothing during the batch, so it
      // measured zero: the spender held max allowance and drained 1,000 against a 100/day limit,
      // outside any vault batch (Autha LVT-H7). Authority granted for later is not measurable,
      // so no measurement argument can excuse it.
      const data = f.token.interface.encodeFunctionData("approveAndCall", [await f.spender.getAddress(), ethers.MaxUint256, "0x"]);
      await expect(f.account.connect(f.agent).propose([call(t, data)], 0, 0, ZERO_HASH))
        .to.be.revertedWithCustomError(f.account, "AgentCallNotAccountable");
      expect(await f.token.allowance(f.vault, await f.spender.getAddress())).to.equal(0n);
    });

    it("the agent approving a human's approveAndCall is refused the same way", async function () {
      const f = await loadFixture(fixture);
      const t = await f.token.getAddress();
      await grant(f, 1, [await selfCall(f.account, "setAssetLimit", [t, 100n, 100n])]);
      const data = f.token.interface.encodeFunctionData("approveAndCall", [await f.spender.getAddress(), ethers.MaxUint256, "0x"]);
      const id = await humanProposes(f, call(t, data));
      await expect(f.account.connect(f.agent).approve(id)).to.be.revertedWithCustomError(f.account, "AgentCallNotAccountable");
    });

    it("control: the decoded approve() of the same asset stays refused at level 1 and at level 2", async function () {
      for (const level of [1, 2]) {
        const f = await loadFixture(fixture);
        const t = await f.token.getAddress();
        await grant(f, level, [
          await selfCall(f.account, "setAssetLimit", [t, 100n, 100n]),
          await selfCall(f.account, "setAgentSelector", [f.agent.address, f.token.interface.getFunction("approve")!.selector, true]),
        ]);
        await expect(f.account.connect(f.agent).propose(
          [call(t, f.token.interface.encodeFunctionData("approve", [await f.spender.getAddress(), 1n]))],
          0, 0, ZERO_HASH,
        )).to.be.revertedWithCustomError(f.account, "AgentCallNotAccountable");
      }
    });
  });
});

describe("Autha LVT-R2 — LVT-07, an upgrade waits the vault's longest settings delay", function () {
  // The vault configured as the Protocol Treasury preset configures it: 1-day default delay,
  // 7 days on every settings and signer function, and a 1,000/day limit on a token it holds
  // 1,000,000 of. The preset's lists never mentioned the upgrade selectors — that omission is
  // the finding, and the floor is what makes the omission harmless.
  const SETTINGS = [
    "addSigner", "removeSigner", "replaceSigner", "changeThreshold", "setMinHumanApprovals",
    "setDefaultDelay", "setSelfCallDelay", "setAssetLimit", "setTargetAllowlistEnabled",
    "setTargetAllowed", "setTargetDenied", "setAgentPermission", "setAgentTarget",
    "setAgentSelector", "setAgentAssetLimit", "setAIConfig", "configureRecovery", "approveHash",
  ];

  async function treasuryFixture() {
    const system = await deploySystem();
    const [, alice, bob, carol, mallory] = await ethers.getSigners();
    const account = await createAccount(
      system.factory,
      [alice.address, bob.address, carol.address],
      [SignerType.KEY, SignerType.KEY, SignerType.KEY],
      2,
      1,
    );
    const vault = await account.getAddress();
    const usdc = await (await ethers.getContractFactory("MockToken")).deploy();
    await usdc.mint(vault, 1_000_000n);
    const calls: CallStruct[] = [await selfCall(account, "setAssetLimit", [await usdc.getAddress(), 1000n, 1000n])];
    for (const fn of SETTINGS) {
      calls.push(await selfCall(account, "setSelfCallDelay", [account.interface.getFunction(fn as never)!.selector, 7 * DAY]));
    }
    calls.push(await selfCall(account, "setDefaultDelay", [DAY]));
    await governBatch(account, [alice, bob], calls);
    const evil = await (await ethers.getContractFactory("EvilImplementation")).deploy();
    return { ...system, account, vault, usdc, evil, alice, bob, carol, mallory };
  }

  type T = Awaited<ReturnType<typeof treasuryFixture>>;

  async function proposeAndDelay(f: T, calls: CallStruct[]) {
    await (await f.account.connect(f.alice).propose(calls, 0, 0, ZERO_HASH)).wait();
    const id = await f.account.proposalCount();
    const p = await f.account.proposal(id);
    return { id, delay: p.executableAt - p.createdAt };
  }

  it("Autha's LVT-H8 batch now waits the 7-day settings delay, not the 1-day payment delay", async function () {
    const f = await loadFixture(treasuryFixture);
    // The harness: [setImplementationRegistry(0), upgradeTo(evil)] got the 1-day payment delay,
    // executed, and mallory swept 1,000,000 tokens — 1,000x the vault's daily limit — while a
    // single token-limit change would have waited 7 days. The same-batch opt-out also defeated
    // the design note's "only one the registry has published": the floor binds any proposal that
    // carries an upgrade, whatever else rides in the batch.
    const { id, delay } = await proposeAndDelay(f, [
      await selfCall(f.account, "setImplementationRegistry", [ethers.ZeroAddress]),
      await selfCall(f.account, "upgradeTo", [await f.evil.getAddress()]),
    ]);
    expect(delay).to.equal(BigInt(7 * DAY));
    await (await f.account.connect(f.bob).approve(id)).wait();
    await increaseTime(DAY);
    await expect(f.account.connect(f.alice).execute(id)).to.be.revertedWithCustomError(f.account, "TimelockActive");
    expect(await f.usdc.balanceOf(f.mallory.address)).to.equal(0n);
  });

  it("upgradeTo alone waits the floor too, and the registry still refuses unpublished code after it", async function () {
    const f = await loadFixture(treasuryFixture);
    const { id, delay } = await proposeAndDelay(f, [await selfCall(f.account, "upgradeTo", [await f.evil.getAddress()])]);
    expect(delay).to.equal(BigInt(7 * DAY));
    await (await f.account.connect(f.bob).approve(id)).wait();
    await increaseTime(7 * DAY);
    // The delay is one layer, not the only one: after waiting, the registry check still holds.
    await expect(f.account.connect(f.alice).execute(id)).to.be.revertedWithCustomError(f.account, "CallFailed");
  });

  it("the floor binds only proposals that carry an upgrade: payments keep the payment delay", async function () {
    const f = await loadFixture(treasuryFixture);
    const { delay } = await proposeAndDelay(f, [call(f.mallory.address, "0x", 0n)]);
    expect(delay).to.equal(BigInt(DAY));
  });

  it("the floor cannot be lowered: dropping a settings delay leaves maxSelfCallDelay standing", async function () {
    const f = await loadFixture(treasuryFixture);
    expect(await f.account.maxSelfCallDelay()).to.equal(BigInt(7 * DAY));
    // Lowering a delay waits that delay first (the existing rule), so wait it out and lower one.
    const limitSel = f.account.interface.getFunction("setAssetLimit")!.selector;
    const { id } = await proposeAndDelay(f, [await selfCall(f.account, "setSelfCallDelay", [limitSel, 0])]);
    await (await f.account.connect(f.bob).approve(id)).wait();
    await increaseTime(7 * DAY);
    await (await f.account.connect(f.alice).execute(id)).wait();
    expect(await f.account.selfCallDelay(limitSel)).to.equal(0n);
    expect(await f.account.maxSelfCallDelay()).to.equal(BigInt(7 * DAY));
    const again = await proposeAndDelay(f, [await selfCall(f.account, "upgradeTo", [await f.evil.getAddress()])]);
    expect(again.delay).to.equal(BigInt(7 * DAY));
  });
});
