import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { DAY, SignerType, ZERO_HASH, call, createAccount, deploySystem, governBatch, selfCall } from "./helpers";
import type { CallStruct } from "./helpers";

/**
 * Autha retest AUTHA-LVT-R3-20261120: LVT-08, and the two shipped-suite gaps the mutation run
 * found (R03, R08 were killed only by Autha's harnesses — a control nothing in the shipped suite
 * exercises is a control the suite would not notice losing).
 *
 * LVT-08 is LVT-01's question asked of the shapes the rule still let through: "decoded" is not
 * "measured". A transferFrom whose `from` is a third party moves tokens that party approved to
 * the vault, the spend decoder charges nothing (the vault's own balance does not change, so the
 * outflow guard sees nothing either), and the agent's caps are never consulted. The rule now
 * passes a decoded transferFrom at level 1 only when its `from` IS the vault; any other `from`
 * is unmeasured authority and takes the level-2 opt-in, at both doors. (The ERC-721 shape —
 * same selector, token ID read as an amount — takes the documented route: the SDK refuses the
 * configuration and AGENT_INTEGRATION.md states that agent caps do not apply to ERC-721.)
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

describe("Autha LVT-R3 — LVT-08, a transferFrom is measured only when it draws on the vault", function () {
  async function fixture() {
    const system = await deploySystem();
    const [, alice, bob, agent, carol, frank] = await ethers.getSigners();
    const account = await createAccount(
      system.factory,
      [alice.address, bob.address, agent.address],
      [SignerType.KEY, SignerType.KEY, SignerType.AGENT],
      2,
      1,
    );
    const vault = await account.getAddress();
    const token = await (await ethers.getContractFactory("MockToken")).deploy();
    await token.mint(vault, 1000n);
    // Autha's P2 precondition: a third party has approved tokens TO the vault.
    await token.mint(carol.address, 500n);
    await token.connect(carol).approve(vault, 500n);
    return { ...system, account, vault, token, alice, bob, agent, carol, frank };
  }

  type F = Awaited<ReturnType<typeof fixture>>;

  async function grant(f: F, level: number, extra: CallStruct[] = []) {
    await governBatch(f.account, [f.alice, f.bob], [
      await selfCall(f.account, "setAgentPermission", [f.agent.address, permission]),
      await selfCall(f.account, "setAgentTarget", [f.agent.address, await f.token.getAddress(), level]),
      await selfCall(f.account, "setAgentSelector", [f.agent.address, f.token.interface.getFunction("transferFrom")!.selector, true]),
      ...extra,
    ]);
  }

  const p2 = async (f: F) =>
    call(await f.token.getAddress(), f.token.interface.encodeFunctionData("transferFrom", [f.carol.address, f.frank.address, 500n]));

  it("P2 at the propose door: the agent may not move a third party's allowance at level 1", async function () {
    const f = await loadFixture(fixture);
    await grant(f, 1);
    await expect(f.account.connect(f.agent).propose([await p2(f)], 0, 0, ZERO_HASH))
      .to.be.revertedWithCustomError(f.account, "AgentCallNotAccountable");
    expect(await f.token.balanceOf(f.carol.address)).to.equal(500n);
  });

  it("P2 at the approval door: a human proposes it, and the agent's approval is refused", async function () {
    const f = await loadFixture(fixture);
    await grant(f, 1);
    await (await f.account.connect(f.alice).propose([await p2(f)], 0, 0, ZERO_HASH)).wait();
    await expect(f.account.connect(f.agent).approve(await f.account.proposalCount()))
      .to.be.revertedWithCustomError(f.account, "AgentCallNotAccountable");
    expect(await f.token.balanceOf(f.frank.address)).to.equal(0n);
  });

  it("level 2 is still the explicit opt-in for the third-party shape", async function () {
    const f = await loadFixture(fixture);
    await grant(f, 2);
    await (await f.account.connect(f.agent).propose([await p2(f)], 0, 0, ZERO_HASH)).wait();
    const id = await f.account.proposalCount();
    await (await f.account.connect(f.alice).approve(id)).wait();
    await (await f.account.connect(f.alice).execute(id)).wait();
    expect(await f.token.balanceOf(f.frank.address)).to.equal(500n);
  });

  it("a transferFrom that draws on the VAULT stays measured and allowed at level 1, within caps", async function () {
    const f = await loadFixture(fixture);
    const t = await f.token.getAddress();
    await grant(f, 1, [
      // The account-wide daily budget leaves room for the setup approve(100) below, which is
      // itself decoded and charged as a spend; the agent's own cap is the 50 under test.
      await selfCall(f.account, "setAssetLimit", [t, 100n, 300n]),
      await selfCall(f.account, "setAgentAssetLimit", [f.agent.address, t, 50n, 50n]),
    ]);
    // The vault lets itself spend its own balance via transferFrom (an allowance to itself).
    await governBatch(f.account, [f.alice, f.bob], [
      call(t, f.token.interface.encodeFunctionData("approve", [f.vault, 100n])),
    ]);
    const within = call(t, f.token.interface.encodeFunctionData("transferFrom", [f.vault, f.frank.address, 50n]));
    await (await f.account.connect(f.agent).propose([within], 0, 0, ZERO_HASH)).wait();
    const id = await f.account.proposalCount();
    await (await f.account.connect(f.alice).approve(id)).wait();
    await (await f.account.connect(f.alice).execute(id)).wait();
    expect(await f.token.balanceOf(f.frank.address)).to.equal(50n);
    // And over the agent's cap it is refused by measurement, which is the point of "measured".
    const over = call(t, f.token.interface.encodeFunctionData("transferFrom", [f.vault, f.frank.address, 51n]));
    await expect(f.account.connect(f.agent).propose([over], 0, 0, ZERO_HASH))
      .to.be.revertedWithCustomError(f.account, "AgentLimitExceeded");
  });

  it("truncated transferFrom calldata (no readable `from`) is not treated as measured", async function () {
    const f = await loadFixture(fixture);
    await grant(f, 1);
    // Selector only: 4 bytes. The shape readers return "from is not the vault", so the call
    // needs level 2 like any other unmeasurable shape; it must never pass as a decoded transfer.
    const truncated = call(await f.token.getAddress(), f.token.interface.getFunction("transferFrom")!.selector);
    await expect(f.account.connect(f.agent).propose([truncated], 0, 0, ZERO_HASH))
      .to.be.revertedWithCustomError(f.account, "AgentCallNotAccountable");
  });
});

describe("Autha LVT-R3 — the two shipped-suite gaps (mutants R03 and R08)", function () {
  it("R03: the approval door refuses a decoded allowance at level 2, within the agent's cap", async function () {
    // Autha's mutant R03 removed exactly this refusal and survived the shipped suite: every
    // existing allowance test used level 1 or the propose door. A decoded approve() is refused
    // at EVERY level — level 2 excuses unmeasured calls, not allowance grants.
    const system = await deploySystem();
    const [, alice, bob, agent, mallory] = await ethers.getSigners();
    const account = await createAccount(
      system.factory,
      [alice.address, bob.address, agent.address],
      [SignerType.KEY, SignerType.KEY, SignerType.AGENT],
      2,
      1,
    );
    const token = await (await ethers.getContractFactory("MockToken")).deploy();
    await token.mint(await account.getAddress(), 1000n);
    const t = await token.getAddress();
    await governBatch(account, [alice, bob], [
      await selfCall(account, "setAgentPermission", [agent.address, permission]),
      await selfCall(account, "setAgentTarget", [agent.address, t, 2]),
      await selfCall(account, "setAgentSelector", [agent.address, token.interface.getFunction("approve")!.selector, true]),
      await selfCall(account, "setAssetLimit", [t, 100n, 100n]),
      await selfCall(account, "setAgentAssetLimit", [agent.address, t, 100n, 100n]),
    ]);
    // A human proposes a small approve — decoded, within the agent's own cap. The agent's
    // approval must still be refused: an allowance is authority for later, not a spend now.
    await (await account.connect(alice).propose(
      [call(t, token.interface.encodeFunctionData("approve", [mallory.address, 50n]))],
      0, 0, ZERO_HASH,
    )).wait();
    await expect(account.connect(agent).approve(await account.proposalCount()))
      .to.be.revertedWithCustomError(account, "AgentCallNotAccountable");
  });

  it("R08: the delay floor covers setImplementationRegistry on its own", async function () {
    // Autha's mutant R08 took setImplementationRegistry out of _isUpgrade and survived: the
    // shipped LVT-H8 test always paired it with upgradeTo, whose own floor hid the loss. Leaving
    // the registry is half of the LVT-H8 batch, so alone it must wait the same floor.
    const system = await deploySystem();
    const [, alice, bob] = await ethers.getSigners();
    const account = await createAccount(system.factory, [alice.address, bob.address], [SignerType.KEY, SignerType.KEY], 2, 1);
    await governBatch(account, [alice, bob], [
      await selfCall(account, "setSelfCallDelay", [account.interface.getFunction("setAssetLimit")!.selector, 7 * DAY]),
      await selfCall(account, "setDefaultDelay", [DAY]),
    ]);
    await (await account.connect(alice).propose(
      [await selfCall(account, "setImplementationRegistry", [ethers.ZeroAddress])],
      0, 0, ZERO_HASH,
    )).wait();
    const p = await account.proposal(await account.proposalCount());
    expect(p.executableAt - p.createdAt).to.equal(BigInt(7 * DAY));
  });
});
