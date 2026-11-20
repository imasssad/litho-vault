import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { SignerType, ZERO_HASH, call, createAccount, deploySystem, govern, governBatch, proposeAndApprove, selfCall } from "./helpers";

/**
 * Internal self-review LV-SR-2026-11-15-R2, findings R2-01, R2-02 and R2-03.
 *
 * NAMING CORRECTION (Autha O-11): the "R2-0x" series is OUR OWN retest of the LVT-R1 fixes,
 * conducted in-house before resubmitting — it is not an Autha review and appears in no Autha
 * record. Autha's own rounds are the LVT-R* reports (AUTHA-LVT-R1/R2/R3-...). The file name and
 * finding IDs are kept so the git history and earlier replies still cross-reference, but nothing
 * here should be read as carrying Autha's authority.
 *
 * All three are the same structural hole seen from three sides: an agent's per-asset cap and its
 * daily budget are computed from the spend the vault *decodes* from calldata, and the decoder
 * knows four ERC-20 shapes. The measured-outflow guard is the backstop, but it only weighs assets
 * on the account-wide limited list. So an agent could move an asset that neither layer was
 * watching, and the fix for LV-01 — refusing a cap on an unmeasured asset at the time the cap is
 * set — was a precondition on one setter rather than an invariant.
 *
 * The retest's own cases are written here the way it asked for them: as regressions that fail on
 * the behaviour it found and pass on the fix.
 */
const ONE = ethers.parseEther("1");

function permission(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    enabled: true,
    canPropose: true,
    canApprove: true,
    canExecute: true,
    requireAIAssessment: false,
    minHumanCosigners: 1,
    maxTxPerDay: 0,
    validAfter: 0,
    validUntil: 0,
    ...overrides,
  };
}

describe("Autha R2 — agent spending envelope", function () {
  async function fixture() {
    const system = await deploySystem();
    const [deployer, alice, bob, agent, frank] = await ethers.getSigners();
    const account = await createAccount(
      system.factory,
      [alice.address, bob.address, agent.address],
      [SignerType.KEY, SignerType.KEY, SignerType.AGENT],
      2,
      1,
    );
    await deployer.sendTransaction({ to: await account.getAddress(), value: ONE * 10n });
    const token = await (await ethers.getContractFactory("MockToken1363")).deploy();
    await token.mint(await account.getAddress(), 1000n);
    return { account, alice, bob, agent, frank, token, asset: await token.getAddress() };
  }

  /** An agent allowed to call `asset` with `selector`, optionally with caps and a measured limit. */
  async function configure(
    f: Awaited<ReturnType<typeof fixture>>,
    selector: string,
    opts: { accountLimit?: bigint; agentCap?: bigint } = {},
  ) {
    const { account, alice, bob, agent, asset } = f;
    const calls = [
      await selfCall(account, "setAgentPermission", [agent.address, permission()]),
      await selfCall(account, "setAgentTarget", [agent.address, asset, 1]),
      await selfCall(account, "setAgentSelector", [agent.address, selector, true]),
    ];
    if (opts.accountLimit !== undefined) calls.push(await selfCall(account, "setAssetLimit", [asset, opts.accountLimit, opts.accountLimit]));
    if (opts.agentCap !== undefined) calls.push(await selfCall(account, "setAgentAssetLimit", [agent.address, asset, opts.agentCap, opts.agentCap]));
    await governBatch(account, [alice, bob], calls);
  }

  // R2-01. The cap is accepted while the asset is measured, then the humans drop the
  // account-wide limit in a later, unrelated proposal. The agent's stored cap survives and the
  // asset leaves the measured snapshot, so the opaque transfer used to be checked by nothing.
  // The invariant has to hold in both orders: whether the relaxation comes before the agent's
  // proposal or between that proposal and its execution.
  it("R2-01: relaxing policy first leaves the agent with nothing it can move opaquely", async function () {
    const f = await fixture();
    const { account, alice, bob, agent, asset, token, frank } = f;
    const opaque = token.interface.getFunction("transferAndCall")!.selector;
    await configure(f, opaque, { accountLimit: 500n, agentCap: 100n });
    await govern(account, [alice, bob], "setAssetLimit", [asset, 0n, 0n]);

    const data = token.interface.encodeFunctionData("transferAndCall", [frank.address, 400n, "0x"]);
    await expect(account.connect(agent).propose([call(asset, data)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
      account,
      "AgentCallNotAccountable",
    );
    expect(await token.balanceOf(await account.getAddress())).to.equal(1000n);
  });

  it("R2-01: measurement no longer excuses the opaque call at all, so the ordering race is gone", async function () {
    const f = await fixture();
    const { account, agent, asset, token, frank } = f;
    const opaque = token.interface.getFunction("transferAndCall")!.selector;
    await configure(f, opaque, { accountLimit: 500n, agentCap: 100n });

    // This used to pass at proposal — the asset was measured, and the rule leaned on that — and
    // the fix was to re-check at execution after the humans relaxed the limit. Autha's LVT-H7
    // then showed the measurement excuse is unsound even while it holds (an allowance moves
    // nothing during the batch), so a level-1 agent's opaque call is now refused outright at
    // proposal, measured or not. There is no window left for the relaxation to race into.
    const data = token.interface.encodeFunctionData("transferAndCall", [frank.address, 400n, "0x"]);
    await expect(account.connect(agent).propose([call(asset, data)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
      account,
      "AgentCallNotAccountable",
    );
    expect(await token.balanceOf(await account.getAddress())).to.equal(1000n);
  });

  // R2-02. No cap and no account-wide limit at all: the envelope's per-asset loop walks the
  // declared spends, and an opaque call declares none, so the unset cap is never compared with
  // anything. "An unset limit permits nothing" has to hold for the shapes the decoder cannot read.
  it("R2-02: an agent with no cap for an asset cannot move it through an opaque call", async function () {
    const f = await fixture();
    const { account, alice, agent, frank, token, asset } = f;
    const opaque = token.interface.getFunction("transferAndCall")!.selector;
    await configure(f, opaque);

    const data = token.interface.encodeFunctionData("transferAndCall", [frank.address, 400n, "0x"]);
    // Refused at proposal: the envelope is checked when an agent proposes.
    await expect(account.connect(agent).propose([call(asset, data)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
      account,
      "AgentCallNotAccountable",
    );
    expect(await token.balanceOf(await account.getAddress())).to.equal(1000n);
  });

  // R2-03. `approve` decodes as a spend, so it is charged to the agent's daily budget on the day
  // the allowance is granted. The spender's own `transferFrom` happens outside the vault on any
  // later day and is charged to nothing, so the budget bounds grants, not outflow.
  it("R2-03: an agent cannot grant a standing allowance", async function () {
    const f = await fixture();
    const { account, alice, agent, frank, token, asset } = f;
    await configure(f, token.interface.getFunction("approve")!.selector, { accountLimit: 500n, agentCap: 100n });

    const data = token.interface.encodeFunctionData("approve", [frank.address, 100n]);
    await expect(account.connect(agent).propose([call(asset, data)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
      account,
      "AgentCallNotAccountable",
    );
    expect(await token.allowance(await account.getAddress(), frank.address)).to.equal(0n);
  });

  // The envelope must still allow what it is for: a plain native transfer and a decodable ERC-20
  // transfer within the cap. A fail-closed rule that blocks the ordinary path is not a fix.
  it("still allows the ordinary agent payments", async function () {
    const f = await fixture();
    const { account, alice, bob, agent, frank, token, asset } = f;
    await governBatch(account, [alice, bob], [
      await selfCall(account, "setAgentPermission", [agent.address, permission()]),
      await selfCall(account, "setAgentTarget", [agent.address, asset, 1]),
      await selfCall(account, "setAgentTarget", [agent.address, frank.address, 1]),
      await selfCall(account, "setAgentSelector", [agent.address, "0x00000000", true]),
      await selfCall(account, "setAgentSelector", [agent.address, token.interface.getFunction("transfer")!.selector, true]),
      await selfCall(account, "setAssetLimit", [asset, 500n, 500n]),
      await selfCall(account, "setAgentAssetLimit", [agent.address, asset, 100n, 100n]),
      await selfCall(account, "setAssetLimit", [ethers.ZeroAddress, ONE, ONE]),
      await selfCall(account, "setAgentAssetLimit", [agent.address, ethers.ZeroAddress, ONE, ONE]),
    ]);

    const native = await proposeAndApprove(account, agent, [call(frank.address, "0x", ONE / 2n)], [alice]);
    await expect(account.connect(alice).execute(native)).to.not.be.reverted;

    const data = token.interface.encodeFunctionData("transfer", [frank.address, 50n]);
    const erc20 = await proposeAndApprove(account, agent, [call(asset, data)], [alice]);
    await expect(account.connect(alice).execute(erc20)).to.not.be.reverted;
    expect(await token.balanceOf(frank.address)).to.equal(50n);
  });

  // Autha LVT-R1 LVT-H1, ported. Attack A is the R2-02 case above seen from their harness; Attack
  // B is the one my first fix left open, because the target is a router with no balance of its
  // own and the balance test waved it through.
  describe("Autha LVT-01 — the two attacks from their harness", function () {
    it("Attack A: transferAndCall moves the whole balance of an uncapped, unmeasured asset", async function () {
      const f = await fixture();
      const { account, agent, frank, token, asset } = f;
      await configure(f, token.interface.getFunction("transferAndCall")!.selector);
      const data = token.interface.encodeFunctionData("transferAndCall", [frank.address, 1000n, "0x"]);
      await expect(account.connect(agent).propose([call(asset, data)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
        account,
        "AgentCallNotAccountable",
      );
      expect(await token.balanceOf(await account.getAddress())).to.equal(1000n);
    });

    it("Attack B: a router pulls an uncapped asset through a standing allowance", async function () {
      const f = await fixture();
      const { account, alice, bob, agent, frank, token, asset } = f;
      const router = await (await ethers.getContractFactory("MockRouter")).deploy();
      const routerAddress = await router.getAddress();
      // An ordinary human-approved allowance for a DEX router: decoded, policy-checked, charged.
      await governBatch(account, [alice, bob], [call(asset, token.interface.encodeFunctionData("approve", [routerAddress, 1000n]))]);
      await governBatch(account, [alice, bob], [
        await selfCall(account, "setAgentPermission", [agent.address, permission()]),
        await selfCall(account, "setAgentTarget", [agent.address, routerAddress, 1]),
        await selfCall(account, "setAgentSelector", [agent.address, router.interface.getFunction("swapExactIn")!.selector, true]),
      ]);

      const data = router.interface.encodeFunctionData("swapExactIn", [asset, 1000n, frank.address]);
      await expect(account.connect(agent).propose([call(routerAddress, data)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
        account,
        "AgentCallNotAccountable",
      );
      expect(await token.balanceOf(frank.address)).to.equal(0n);
    });

    it("level 2 is what lets a router through, and it is a decision of its own", async function () {
      const f = await fixture();
      const { account, alice, bob, agent, frank, token, asset } = f;
      const router = await (await ethers.getContractFactory("MockRouter")).deploy();
      const routerAddress = await router.getAddress();
      await governBatch(account, [alice, bob], [call(asset, token.interface.encodeFunctionData("approve", [routerAddress, 1000n]))]);
      await governBatch(account, [alice, bob], [
        await selfCall(account, "setAgentPermission", [agent.address, permission()]),
        await selfCall(account, "setAgentTarget", [agent.address, routerAddress, 2]),
        await selfCall(account, "setAgentSelector", [agent.address, router.interface.getFunction("swapExactIn")!.selector, true]),
      ]);
      expect(await account.agentTargetLevel(agent.address, routerAddress)).to.equal(2);

      const data = router.interface.encodeFunctionData("swapExactIn", [asset, 1000n, frank.address]);
      const id = await proposeAndApprove(account, agent, [call(routerAddress, data)], [alice]);
      await expect(account.connect(alice).execute(id)).to.not.be.reverted;
      expect(await token.balanceOf(frank.address)).to.equal(1000n);
    });

    it("an account-wide limit still catches what level 2 stops bounding", async function () {
      const f = await fixture();
      const { account, alice, bob, agent, frank, token, asset } = f;
      const router = await (await ethers.getContractFactory("MockRouter")).deploy();
      const routerAddress = await router.getAddress();
      await governBatch(account, [alice, bob], [call(asset, token.interface.encodeFunctionData("approve", [routerAddress, 1000n]))]);
      await governBatch(account, [alice, bob], [
        await selfCall(account, "setAgentPermission", [agent.address, permission()]),
        await selfCall(account, "setAgentTarget", [agent.address, routerAddress, 2]),
        await selfCall(account, "setAgentSelector", [agent.address, router.interface.getFunction("swapExactIn")!.selector, true]),
        await selfCall(account, "setAssetLimit", [asset, 5000n, 5000n]),
      ]);
      const data = router.interface.encodeFunctionData("swapExactIn", [asset, 1000n, frank.address]);
      const id = await proposeAndApprove(account, agent, [call(routerAddress, data)], [alice]);
      await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "UndeclaredOutflow");
    });
  });
});

describe("Autha LVT-02 — a frozen vault must not sign new hashes", function () {
  async function frozenFixture() {
    const system = await deploySystem();
    const [deployer, alice, bob, carol, mallory] = await ethers.getSigners();
    const account = await createAccount(
      system.factory,
      [alice.address, bob.address, carol.address],
      [SignerType.KEY, SignerType.KEY, SignerType.KEY],
      2,
      1,
    );
    await deployer.sendTransaction({ to: await account.getAddress(), value: ONE * 10n });
    await governBatch(account, [alice, bob], [await selfCall(account, "configureFreeze", [{ enabled: true, threshold: 1, duration: 86_400, cooldown: 0 }])]);
    return { ...system, account, alice, bob, carol, mallory };
  }

  it("a queued approveHash cannot execute while frozen", async function () {
    const { account, alice, bob, carol, freezeGuard } = await frozenFixture();
    const order = ethers.id("permit2-style order");
    const id = await proposeAndApprove(account, alice, [await selfCall(account, "approveHash", [order, true])], [bob]);

    await (await freezeGuard.connect(carol).freeze(await account.getAddress())).wait();
    expect(await freezeGuard.isFrozen(await account.getAddress())).to.equal(true);

    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "AccountFrozen");
    // The hash never became a signature the counterparty could use.
    expect(await account.isValidSignature(order, "0x")).to.not.equal("0x1626ba7e");
  });

  it("withdrawing a hash still works while frozen, because it only takes authority away", async function () {
    const { account, alice, bob, carol, freezeGuard } = await frozenFixture();
    const order = ethers.id("an order signed before the trouble started");
    const granted = await proposeAndApprove(account, alice, [await selfCall(account, "approveHash", [order, true])], [bob]);
    await (await account.connect(alice).execute(granted)).wait();
    expect(await account.isValidSignature(order, "0x")).to.equal("0x1626ba7e");

    const withdraw = await proposeAndApprove(account, alice, [await selfCall(account, "approveHash", [order, false])], [bob]);
    await (await freezeGuard.connect(carol).freeze(await account.getAddress())).wait();
    await expect(account.connect(alice).execute(withdraw)).to.not.be.reverted;
    expect(await account.isValidSignature(order, "0x")).to.not.equal("0x1626ba7e");
  });
});

// Autha O-04: the LV-03 refusal has no shipped test, so their mutant M06 — which deletes the
// check — survived our suite and was killed only by their own harness. A control nothing tests is
// a control nobody will notice losing.
describe("Autha O-04 — a direct FreezeGuard.setConfig proposal is refused", function () {
  it("refuses it at proposal, so freeze settings can only change through the self-call", async function () {
    const system = await deploySystem();
    const [deployer, alice, bob] = await ethers.getSigners();
    const account = await createAccount(system.factory, [alice.address, bob.address], [SignerType.KEY, SignerType.KEY], 2, 1);
    await deployer.sendTransaction({ to: await account.getAddress(), value: ONE });

    const config = { enabled: true, threshold: 1, duration: 86_400, cooldown: 0 };
    const direct = system.freezeGuard.interface.encodeFunctionData("setConfig", [config]);
    await expect(
      account.connect(alice).propose([call(await system.freezeGuard.getAddress(), direct)], 0, 0, ZERO_HASH),
    ).to.be.revertedWithCustomError(account, "InvalidCalls");

    // The self-call is the only way in, and it works.
    await governBatch(account, [alice, bob], [await selfCall(account, "configureFreeze", [config])]);
    expect((await system.freezeGuard.configOf(await account.getAddress())).enabled).to.equal(true);
  });
});
