import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { SignerType, ZERO_HASH, call, createAccount, deploySystem, govern, governBatch, proposeAndApprove, selfCall } from "./helpers";

/**
 * Autha retest LV-SR-2026-11-15-R2, findings R2-01, R2-02 and R2-03.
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
      await selfCall(account, "setAgentTarget", [agent.address, asset, true]),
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

  it("R2-01: relaxing policy after the proposal stops it executing", async function () {
    const f = await fixture();
    const { account, alice, bob, agent, asset, token, frank } = f;
    const opaque = token.interface.getFunction("transferAndCall")!.selector;
    await configure(f, opaque, { accountLimit: 500n, agentCap: 100n });

    // Proposed while the asset is measured, so the envelope check passes at this point.
    const data = token.interface.encodeFunctionData("transferAndCall", [frank.address, 400n, "0x"]);
    const id = await proposeAndApprove(account, agent, [call(asset, data)], [alice]);

    // The humans then remove the measurement the decision depended on.
    await govern(account, [alice, bob], "setAssetLimit", [asset, 0n, 0n]);

    await expect(account.connect(alice).execute(id)).to.be.reverted;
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
      await selfCall(account, "setAgentTarget", [agent.address, asset, true]),
      await selfCall(account, "setAgentTarget", [agent.address, frank.address, true]),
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
});
