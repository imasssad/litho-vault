import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  DAY,
  NATIVE,
  ProposalState,
  SignerType,
  ZERO_HASH,
  call,
  createAccount,
  deploySystem,
  govern,
  governBatch,
  increaseTime,
  now,
  proposeAndApprove,
  selfCall,
  approvalStatus,
  proposalState,
} from "./helpers";
import type { LithoVaultAccount } from "../typechain-types";

const PLAIN_TRANSFER = "0x00000000";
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

describe("07 · Agent guard", function () {
  async function agentFixture() {
    const system = await deploySystem();
    const [deployer, alice, bob, agent, agent2, frank, eve] = await ethers.getSigners();
    const account = await createAccount(
      system.factory,
      [alice.address, bob.address, agent.address, agent2.address],
      [SignerType.KEY, SignerType.KEY, SignerType.AGENT, SignerType.AGENT],
      2,
      1,
    );
    await deployer.sendTransaction({ to: await account.getAddress(), value: ethers.parseEther("10") });
    const token = await (await ethers.getContractFactory("MockToken")).deploy();
    await token.mint(await account.getAddress(), 1000n);
    const recorder = await (await ethers.getContractFactory("CallRecorder")).deploy();
    return { ...system, account, token, recorder, deployer, alice, bob, agent, agent2, frank, eve };
  }

  async function grant(account: LithoVaultAccount, quorum: Parameters<typeof govern>[1], agent: string, target: string, perm = permission()) {
    await governBatch(account, quorum, [
      await selfCall(account, "setAgentPermission", [agent, perm]),
      await selfCall(account, "setAgentTarget", [agent, target, 2]),
      await selfCall(account, "setAgentSelector", [agent, PLAIN_TRANSFER, true]),
      await selfCall(account, "setAgentAssetLimit", [agent, NATIVE, ONE, 2n * ONE]),
    ]);
  }

  it("an agent without a permission envelope can do nothing", async function () {
    const { account, alice, agent, frank } = await loadFixture(agentFixture);
    await expect(account.connect(agent).propose([call(frank.address, "0x", 1n)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
      account,
      "NotAuthorized",
    );
    const id = await proposeAndApprove(account, alice, [call(frank.address, "0x", 1n)]);
    await expect(account.connect(agent).approve(id))
      .to.be.revertedWithCustomError(account, "AgentNotAuthorized")
      .withArgs(agent.address);
    await expect(account.connect(agent).execute(id)).to.be.revertedWithCustomError(account, "NotAuthorized");
  });

  it("proposes and co-approves inside its envelope; a human cosigner completes it", async function () {
    const { account, alice, bob, agent, frank } = await loadFixture(agentFixture);
    await grant(account, [alice, bob], agent.address, frank.address);
    expect((await account.agentPermission(agent.address)).enabled).to.equal(true);
    expect(await account.agentTargetLevel(agent.address, frank.address)).to.equal(2);
    expect(await account.agentSelectorAllowed(agent.address, PLAIN_TRANSFER)).to.equal(true);
    expect((await account.agentAssetLimit(agent.address, NATIVE)).maxPerTx).to.equal(ONE);

    const id = await proposeAndApprove(account, agent, [call(frank.address, "0x", ONE)]);
    expect(await account.isApproved(id, agent.address)).to.equal(true);
    expect((await approvalStatus(account, id)).agentApprovals).to.equal(0n); // needs 1 human cosigner first
    await account.connect(alice).approve(id);
    const status = await approvalStatus(account, id);
    expect([status.humanApprovals, status.agentApprovals]).to.deep.equal([1n, 1n]);
    const tx = account.connect(agent).execute(id);
    await expect(tx).to.emit(account, "AgentActivity").withArgs(agent.address, id);
    await expect(tx).to.changeEtherBalance(frank, ONE);
    const day = await account.currentDay();
    expect(await account.agentSpentPerDay(agent.address, NATIVE, day)).to.equal(ONE);
    expect(await account.agentTxPerDay(agent.address, day)).to.equal(1n);
  });

  it("agents alone never satisfy the human minimum", async function () {
    const { account, alice, bob, agent, agent2, frank } = await loadFixture(agentFixture);
    await grant(account, [alice, bob], agent.address, frank.address, permission({ minHumanCosigners: 0 }));
    await grant(account, [alice, bob], agent2.address, frank.address, permission({ minHumanCosigners: 0 }));
    const id = await proposeAndApprove(account, agent, [call(frank.address, "0x", 1n)], [agent2]);
    const status = await approvalStatus(account, id);
    expect([status.humanApprovals, status.agentApprovals, status.thresholdMet]).to.deep.equal([0n, 2n, false]);
    await expect(account.connect(agent).execute(id)).to.be.revertedWithCustomError(account, "NotReady");
  });

  it("rejects calls outside the envelope: target, selector, value and admin self-calls", async function () {
    const { account, alice, bob, agent, frank, eve, token } = await loadFixture(agentFixture);
    await grant(account, [alice, bob], agent.address, frank.address);
    await expect(account.connect(agent).propose([call(eve.address, "0x", 1n)], 0, 0, ZERO_HASH))
      .to.be.revertedWithCustomError(account, "AgentTargetNotAllowed")
      .withArgs(agent.address, eve.address);
    await expect(account.connect(agent).propose([call(frank.address, "0x12345678")], 0, 0, ZERO_HASH))
      .to.be.revertedWithCustomError(account, "AgentSelectorNotAllowed")
      .withArgs(agent.address, "0x12345678");
    await expect(account.connect(agent).propose([call(frank.address, "0x", ONE + 1n)], 0, 0, ZERO_HASH))
      .to.be.revertedWithCustomError(account, "AgentLimitExceeded")
      .withArgs(agent.address, NATIVE, ONE + 1n, ONE);
    await expect(account.connect(agent).propose([await selfCall(account, "changeThreshold", [1])], 0, 0, ZERO_HASH))
      .to.be.revertedWithCustomError(account, "AgentCannotCallSelf");
    // Token spends fail closed: no token limit configured means nothing allowed.
    await governBatch(account, [alice, bob], [
      await selfCall(account, "setAgentTarget", [agent.address, await token.getAddress(), 2]),
      await selfCall(account, "setAgentSelector", [agent.address, token.interface.getFunction("transfer")!.selector, true]),
    ]);
    await expect(
      account.connect(agent).propose([call(await token.getAddress(), token.interface.encodeFunctionData("transfer", [frank.address, 1n]))], 0, 0, ZERO_HASH),
    ).to.be.revertedWithCustomError(account, "AgentLimitExceeded");
  });

  it("cannot approve a human proposal outside its envelope, or any admin change", async function () {
    const { account, alice, bob, agent, frank, eve } = await loadFixture(agentFixture);
    await grant(account, [alice, bob], agent.address, frank.address);
    const outside = await proposeAndApprove(account, alice, [call(eve.address, "0x", 1n)]);
    await expect(account.connect(agent).approve(outside)).to.be.revertedWithCustomError(account, "AgentTargetNotAllowed");
    const admin = await proposeAndApprove(account, alice, [await selfCall(account, "setAgentAssetLimit", [agent.address, NATIVE, 100n * ONE, 100n * ONE])]);
    await expect(account.connect(agent).approve(admin)).to.be.revertedWithCustomError(account, "AgentCannotCallSelf");
  });

  it("cannot increase its own permissions (every envelope setter is self-call only)", async function () {
    const { account, agent, frank } = await loadFixture(agentFixture);
    const attempts: Array<() => Promise<unknown>> = [
      () => account.connect(agent).setAgentPermission(agent.address, permission()),
      () => account.connect(agent).setAgentTarget(agent.address, frank.address, 2),
      () => account.connect(agent).setAgentSelector(agent.address, PLAIN_TRANSFER, true),
      () => account.connect(agent).setAgentAssetLimit(agent.address, NATIVE, ONE, ONE),
      () => account.connect(agent).revokeAgent(agent.address),
    ];
    for (const run of attempts) await expect(run()).to.be.revertedWithCustomError(account, "OnlySelf");
  });

  it("envelope setters only apply to AGENT signers and validate input", async function () {
    const { account, alice, bob, agent } = await loadFixture(agentFixture);
    const bad = [
      await selfCall(account, "setAgentPermission", [alice.address, permission()]),
      await selfCall(account, "setAgentTarget", [alice.address, bob.address, 2]),
      await selfCall(account, "setAgentTarget", [agent.address, await account.getAddress(), 2]),
      await selfCall(account, "setAgentSelector", [alice.address, PLAIN_TRANSFER, true]),
      await selfCall(account, "setAgentAssetLimit", [alice.address, NATIVE, 1, 1]),
      await selfCall(account, "revokeAgent", [alice.address]),
      await selfCall(account, "setAgentPermission", [agent.address, permission({ validAfter: 100, validUntil: 50 })]),
    ];
    for (const c of bad) {
      const id = await proposeAndApprove(account, alice, [c], [bob]);
      await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
    }
  });

  it("revoking an agent voids every pending proposal it approved", async function () {
    const { account, alice, bob, agent, frank } = await loadFixture(agentFixture);
    await grant(account, [alice, bob], agent.address, frank.address);
    const id = await proposeAndApprove(account, agent, [call(frank.address, "0x", 1n)], [alice]);
    expect(await proposalState(account, id)).to.equal(ProposalState.READY);
    await govern(account, [alice, bob], "revokeAgent", [agent.address]);
    expect((await account.agentPermission(agent.address)).enabled).to.equal(false);
    expect(await proposalState(account, id)).to.equal(ProposalState.STALE);
    await expect(account.connect(agent).propose([call(frank.address, "0x", 1n)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
      account,
      "NotAuthorized",
    );
  });

  it("an expired or not-yet-valid envelope stops counting and stops acting", async function () {
    const { account, alice, bob, agent, frank } = await loadFixture(agentFixture);
    const t = await now();
    await grant(account, [alice, bob], agent.address, frank.address, permission({ validUntil: t + 1000n }));
    const id = await proposeAndApprove(account, agent, [call(frank.address, "0x", 1n)], [alice]);
    expect(await proposalState(account, id)).to.equal(ProposalState.READY);
    await increaseTime(2000);
    expect((await approvalStatus(account, id)).agentApprovals).to.equal(0n);
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "NotReady");
    await expect(account.connect(agent).execute(id)).to.be.revertedWithCustomError(account, "NotAuthorized");

    const t2 = await now();
    await grant(account, [alice, bob], agent.address, frank.address, permission({ validAfter: t2 + 5000n }));
    await expect(account.connect(agent).propose([call(frank.address, "0x", 1n)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
      account,
      "NotAuthorized",
    );
  });

  it("daily value and transaction caps limit what the agent's approval can do", async function () {
    const { account, alice, bob, agent, frank } = await loadFixture(agentFixture);
    await grant(account, [alice, bob], agent.address, frank.address, permission({ maxTxPerDay: 2 }));
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await proposeAndApprove(account, agent, [call(frank.address, "0x", ONE)], [alice]));
    await account.connect(alice).execute(ids[0]);
    await account.connect(alice).execute(ids[1]); // 2 LITHO today = daily cap, 2 tx = tx cap
    expect((await approvalStatus(account, ids[2])).agentApprovals).to.equal(0n);
    await expect(account.connect(alice).execute(ids[2])).to.be.revertedWithCustomError(account, "NotReady");
    // Humans can still complete it without the agent.
    await account.connect(bob).approve(ids[2]);
    await account.connect(alice).execute(ids[2]);
    // Next day the agent's approval counts again.
    await increaseTime(DAY);
    const next = await proposeAndApprove(account, agent, [call(frank.address, "0x", ONE)], [alice]);
    await account.connect(alice).execute(next);
  });

  it("canPropose, canApprove and canExecute are separate rights", async function () {
    const { account, alice, bob, agent, frank } = await loadFixture(agentFixture);
    await grant(account, [alice, bob], agent.address, frank.address, permission({ canApprove: false, canExecute: false }));
    const id = await proposeAndApprove(account, agent, [call(frank.address, "0x", 1n)]);
    expect(await account.isApproved(id, agent.address)).to.equal(false);
    await account.connect(alice).approve(id);
    await expect(account.connect(agent).approve(id)).to.be.revertedWithCustomError(account, "AgentNotAuthorized");
    await account.connect(bob).approve(id);
    await expect(account.connect(agent).execute(id)).to.be.revertedWithCustomError(account, "NotAuthorized");
    await account.connect(alice).execute(id);
  });

  it("removing and re-adding an agent does not revive its old permissions", async function () {
    const { account, alice, bob, agent, frank } = await loadFixture(agentFixture);
    await grant(account, [alice, bob], agent.address, frank.address);
    await govern(account, [alice, bob], "removeSigner", [agent.address, 2]);
    await govern(account, [alice, bob], "addSigner", [agent.address, SignerType.AGENT, 2]);
    expect((await account.agentPermission(agent.address)).enabled).to.equal(false);
    expect(await account.agentTargetLevel(agent.address, frank.address)).to.equal(0);
    expect(await account.agentSelectorAllowed(agent.address, PLAIN_TRANSFER)).to.equal(false);
    expect((await account.agentAssetLimit(agent.address, NATIVE)).maxPerTx).to.equal(0n);
    expect(await account.agentGeneration(agent.address)).to.equal(1n);
  });

  it("replacing an agent gives the new key no permissions", async function () {
    const { account, alice, bob, agent, frank, eve } = await loadFixture(agentFixture);
    await grant(account, [alice, bob], agent.address, frank.address);
    await govern(account, [alice, bob], "replaceSigner", [agent.address, eve.address]);
    expect(await account.signerType(eve.address)).to.equal(SignerType.AGENT);
    expect((await account.agentPermission(eve.address)).enabled).to.equal(false);
    expect((await account.agentPermission(agent.address)).enabled).to.equal(false);
    await expect(account.connect(eve).propose([call(frank.address, "0x", 1n)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
      account,
      "NotAuthorized",
    );
  });

  // LV-01 / AV-01. The per-asset cap is checked against the amount the vault decodes from the
  // call's calldata, and it only decodes transfer/transferFrom/approve/increaseAllowance. Any
  // other shape — ERC-1363 transferAndCall, a DEX router, a multicall — decodes as a spend of
  // zero. The measured-outflow guard would catch that afterwards, but it only weighs assets on
  // the account-wide limited list, so a token with an agent cap and no account-wide limit was
  // constrained by neither layer. The fix refuses that configuration outright.
  describe("LV-01 · an agent cap the outflow guard cannot back", function () {
    async function erc1363Fixture() {
      const base = await loadFixture(agentFixture);
      const token = await (await ethers.getContractFactory("MockToken1363")).deploy();
      await token.mint(await base.account.getAddress(), 1000n);
      return { ...base, token1363: token };
    }

    // The first fix for this refused the cap at the setter. The internal self-review (R2-01,
    // LV-SR-2026-11-15-R2 — ours, not an Autha record; see 15.autha-r2.test.ts) showed that a
    // precondition on one setter is not an invariant: `setAssetLimit(token, 0, 0)` later removed
    // the measurement and left the cap standing, enforcing nothing. The cap is accepted here now,
    // and the rule is decided on every agent call instead — see 15.autha-r2.test.ts.
    it("accepts a cap on an unmeasured asset, because the rule is no longer the setter's", async function () {
      const { account, alice, bob, agent, token1363 } = await erc1363Fixture();
      const asset = await token1363.getAddress();
      await govern(account, [alice, bob], "setAgentAssetLimit", [agent.address, asset, 100n, 100n]);
      expect((await account.agentAssetLimit(agent.address, asset)).maxPerTx).to.equal(100n);
    });

    it("accepts the same cap once the asset carries an account-wide limit", async function () {
      const { account, alice, bob, agent, token1363 } = await erc1363Fixture();
      const asset = await token1363.getAddress();
      await governBatch(account, [alice, bob], [
        await selfCall(account, "setAssetLimit", [asset, 500n, 500n]),
        await selfCall(account, "setAgentAssetLimit", [agent.address, asset, 100n, 100n]),
      ]);
      expect((await account.agentAssetLimit(agent.address, asset)).maxPerTx).to.equal(100n);
    });

    it("and then an outflow the vault cannot decode is caught by measurement, not by the decoder", async function () {
      const { account, alice, bob, agent, frank, token1363 } = await erc1363Fixture();
      const asset = await token1363.getAddress();
      await governBatch(account, [alice, bob], [
        await selfCall(account, "setAgentPermission", [agent.address, permission()]),
        await selfCall(account, "setAgentTarget", [agent.address, asset, 2]),
        await selfCall(account, "setAgentSelector", [agent.address, token1363.interface.getFunction("transferAndCall")!.selector, true]),
        await selfCall(account, "setAssetLimit", [asset, 500n, 500n]),
        await selfCall(account, "setAgentAssetLimit", [agent.address, asset, 100n, 100n]),
      ]);

      // 400 tokens leave through a shape the decoder reads as a spend of zero, far over the
      // agent's cap of 100. The balance delta is what refuses it.
      const data = token1363.interface.encodeFunctionData("transferAndCall", [frank.address, 400n, "0x"]);
      const id = await proposeAndApprove(account, agent, [call(asset, data)], [alice]);
      await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "UndeclaredOutflow");
    });
  });

});
