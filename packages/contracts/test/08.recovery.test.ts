import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  DAY,
  SignerType,
  ZERO_HASH,
  call,
  createAccount,
  deploySystem,
  govern,
  increaseTime,
  proposeAndApprove,
  selfCall,
  isSigner,
} from "./helpers";

const config = (overrides: Partial<{ enabled: boolean; threshold: number; delay: number; window: number }> = {}) => ({
  enabled: true,
  threshold: 2,
  delay: DAY,
  window: 2 * DAY,
  ...overrides,
});

describe("08 · Recovery guard", function () {
  async function recoveryFixture() {
    const system = await deploySystem();
    const [deployer, alice, bob, carol, g1, g2, g3, newKey, eve] = await ethers.getSigners();
    const account = await createAccount(
      system.factory,
      [alice.address, bob.address, carol.address, g1.address, g2.address, g3.address],
      [SignerType.KEY, SignerType.KEY, SignerType.KEY, SignerType.RECOVERY, SignerType.RECOVERY, SignerType.RECOVERY],
      2,
    );
    await deployer.sendTransaction({ to: await account.getAddress(), value: ethers.parseEther("5") });
    return { ...system, account, deployer, alice, bob, carol, g1, g2, g3, newKey, eve };
  }

  async function enabledFixture() {
    const f = await recoveryFixture();
    await govern(f.account, [f.alice, f.bob], "configureRecovery", [config()]);
    return f;
  }

  it("is disabled until the owners enable it", async function () {
    const { account, recoveryGuard, g1, carol, newKey } = await loadFixture(recoveryFixture);
    await expect(recoveryGuard.connect(g1).proposeRecovery(await account.getAddress(), carol.address, newKey.address)).to.be.revertedWithCustomError(
      recoveryGuard,
      "RecoveryDisabled",
    );
  });

  it("validates the configuration (quorum within guardians, delay and window bounds)", async function () {
    const { account, alice, bob } = await loadFixture(recoveryFixture);
    for (const bad of [
      config({ threshold: 0 }),
      config({ threshold: 4 }),
      config({ delay: DAY - 1 }),
      config({ window: DAY - 1 }),
      config({ delay: 91 * DAY }),
      config({ window: 91 * DAY }),
    ]) {
      const id = await proposeAndApprove(account, alice, [await selfCall(account, "configureRecovery", [bad])], [bob]);
      await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
    }
  });

  it("only the account writes its own configuration in the shared guard", async function () {
    const { account, recoveryGuard, eve } = await loadFixture(recoveryFixture);
    await recoveryGuard.connect(eve).setConfig(config({ threshold: 1 }));
    expect((await recoveryGuard.configOf(eve.address)).enabled).to.equal(true);
    expect((await recoveryGuard.configOf(await account.getAddress())).enabled).to.equal(false);
  });

  it("recovers a lost key after guardian quorum and delay", async function () {
    const { account, recoveryGuard, alice, bob, carol, g1, g2, newKey, eve } = await loadFixture(enabledFixture);
    const addr = await account.getAddress();
    await expect(recoveryGuard.connect(g1).proposeRecovery(addr, carol.address, newKey.address)).to.emit(recoveryGuard, "RecoveryProposed");
    const id = await recoveryGuard.recoveryCount(addr);
    expect(await recoveryGuard.approvals(addr, id)).to.equal(1n);
    await expect(recoveryGuard.connect(eve).executeRecovery(addr, id)).to.be.revertedWithCustomError(recoveryGuard, "RecoveryNotReady");
    await recoveryGuard.connect(g2).approveRecovery(addr, id);
    await expect(recoveryGuard.connect(g2).approveRecovery(addr, id)).to.be.revertedWithCustomError(recoveryGuard, "AlreadyApproved");
    await expect(recoveryGuard.connect(eve).executeRecovery(addr, id)).to.be.revertedWithCustomError(recoveryGuard, "RecoveryNotReady");
    await increaseTime(DAY);
    const epochBefore = await account.configEpoch();
    await expect(recoveryGuard.connect(eve).executeRecovery(addr, id))
      .to.emit(recoveryGuard, "RecoveryExecuted")
      .withArgs(addr, id, carol.address, newKey.address)
      .and.to.emit(account, "SignerReplaced")
      .withArgs(carol.address, newKey.address, SignerType.KEY);
    expect(await account.signerType(newKey.address)).to.equal(SignerType.KEY);
    expect(await isSigner(account, carol.address)).to.equal(false);
    expect(await account.configEpoch()).to.equal(epochBefore + 1n);
    expect((await recoveryGuard.requestOf(addr, id)).executed).to.equal(true);
    await expect(recoveryGuard.connect(eve).executeRecovery(addr, id)).to.be.revertedWithCustomError(recoveryGuard, "RecoveryNotOpen");
    void alice;
    void bob;
  });

  it("guardians cannot move funds or act as ordinary signers", async function () {
    const { account, g1, eve } = await loadFixture(enabledFixture);
    await expect(account.connect(g1).propose([call(eve.address, "0x", 1n)], 0, 0, ZERO_HASH)).to.be.revertedWithCustomError(
      account,
      "NotAuthorized",
    );
    await expect(account.connect(g1).execute(1)).to.be.revertedWithCustomError(account, "NotAuthorized");
  });

  it("guardians can only replace KEY or CONTRACT signers with a fresh address", async function () {
    const { account, recoveryGuard, carol, g1, g2, newKey, eve } = await loadFixture(enabledFixture);
    const addr = await account.getAddress();
    await expect(recoveryGuard.connect(eve).proposeRecovery(addr, carol.address, newKey.address)).to.be.revertedWithCustomError(
      recoveryGuard,
      "NotGuardian",
    );
    await expect(recoveryGuard.connect(carol).proposeRecovery(addr, carol.address, newKey.address)).to.be.revertedWithCustomError(
      recoveryGuard,
      "NotGuardian",
    );
    for (const [oldS, newS] of [
      [g2.address, newKey.address], // a guardian
      [eve.address, newKey.address], // not a signer
      [carol.address, g2.address], // already a signer
      [carol.address, ethers.ZeroAddress],
      [carol.address, addr],
    ]) {
      await expect(recoveryGuard.connect(g1).proposeRecovery(addr, oldS, newS)).to.be.revertedWithCustomError(
        recoveryGuard,
        "InvalidRecoveryTarget",
      );
    }
    await expect(recoveryGuard.connect(eve).approveRecovery(addr, 1)).to.be.revertedWithCustomError(recoveryGuard, "NotGuardian");
    await expect(recoveryGuard.connect(g1).approveRecovery(addr, 99)).to.be.revertedWithCustomError(recoveryGuard, "RecoveryNotFound");
  });

  it("owners can cancel a malicious request during the delay", async function () {
    const { account, recoveryGuard, alice, bob, carol, g1, g2, newKey, eve } = await loadFixture(enabledFixture);
    const addr = await account.getAddress();
    await recoveryGuard.connect(g1).proposeRecovery(addr, carol.address, newKey.address);
    await recoveryGuard.connect(g2).approveRecovery(addr, 1);
    await expect(govern(account, [alice, bob], "cancelRecovery", [1])).to.not.be.reverted;
    expect((await recoveryGuard.requestOf(addr, 1)).cancelled).to.equal(true);
    await increaseTime(DAY);
    await expect(recoveryGuard.connect(eve).executeRecovery(addr, 1)).to.be.revertedWithCustomError(recoveryGuard, "RecoveryNotOpen");
    // Cancelling again, or an unknown request, fails.
    for (const rid of [1, 42]) {
      const id = await proposeAndApprove(account, alice, [await selfCall(account, "cancelRecovery", [rid])], [bob]);
      await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
    }
  });

  it("any configuration change (e.g. removing a guardian) voids pending requests", async function () {
    const { account, recoveryGuard, alice, bob, carol, g1, g2, g3, newKey, eve } = await loadFixture(enabledFixture);
    const addr = await account.getAddress();
    await recoveryGuard.connect(g1).proposeRecovery(addr, carol.address, newKey.address);
    await recoveryGuard.connect(g2).approveRecovery(addr, 1);
    await govern(account, [alice, bob], "removeSigner", [g2.address, 2]);
    await expect(recoveryGuard.connect(g3).approveRecovery(addr, 1)).to.be.revertedWithCustomError(recoveryGuard, "RecoveryNotOpen");
    await increaseTime(DAY);
    await expect(recoveryGuard.connect(eve).executeRecovery(addr, 1)).to.be.revertedWithCustomError(recoveryGuard, "RecoveryNotOpen");
  });

  it("executing one request voids the others (one replacement per quorum and delay)", async function () {
    const { account, recoveryGuard, alice, bob, g1, g2, newKey, eve } = await loadFixture(enabledFixture);
    const addr = await account.getAddress();
    await recoveryGuard.connect(g1).proposeRecovery(addr, alice.address, newKey.address);
    await recoveryGuard.connect(g2).approveRecovery(addr, 1);
    await recoveryGuard.connect(g1).proposeRecovery(addr, bob.address, eve.address);
    await recoveryGuard.connect(g2).approveRecovery(addr, 2);
    await increaseTime(DAY);
    await recoveryGuard.connect(eve).executeRecovery(addr, 1);
    await expect(recoveryGuard.connect(eve).executeRecovery(addr, 2)).to.be.revertedWithCustomError(recoveryGuard, "RecoveryNotOpen");
  });

  it("expires after the execution window", async function () {
    const { account, recoveryGuard, carol, g1, g2, newKey, eve } = await loadFixture(enabledFixture);
    const addr = await account.getAddress();
    await recoveryGuard.connect(g1).proposeRecovery(addr, carol.address, newKey.address);
    await recoveryGuard.connect(g2).approveRecovery(addr, 1);
    await increaseTime(3 * DAY + 1);
    await expect(recoveryGuard.connect(eve).executeRecovery(addr, 1)).to.be.revertedWithCustomError(recoveryGuard, "RecoveryNotOpen");
  });

  it("cannot remove guardians below an enabled recovery quorum", async function () {
    const { account, alice, bob, g1, g2 } = await loadFixture(enabledFixture);
    await govern(account, [alice, bob], "removeSigner", [g1.address, 2]); // 2 guardians left, quorum 2: fine
    const id = await proposeAndApprove(account, alice, [await selfCall(account, "removeSigner", [g2.address, 2])], [bob]);
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
  });

  it("disabling recovery stops execution of requests", async function () {
    const { account, recoveryGuard, alice, bob, carol, g1, g2, newKey, eve } = await loadFixture(enabledFixture);
    const addr = await account.getAddress();
    await recoveryGuard.connect(g1).proposeRecovery(addr, carol.address, newKey.address);
    await recoveryGuard.connect(g2).approveRecovery(addr, 1);
    await govern(account, [alice, bob], "configureRecovery", [config({ enabled: false })]);
    await expect(recoveryGuard.connect(eve).executeRecovery(addr, 1)).to.be.revertedWithCustomError(recoveryGuard, "RecoveryDisabled");
  });

  it("only the recovery guard can apply a recovery", async function () {
    const { account, alice, carol, newKey } = await loadFixture(enabledFixture);
    await expect(account.connect(alice).applyRecovery(carol.address, newKey.address)).to.be.revertedWithCustomError(
      account,
      "NotAuthorized",
    );
  });

  it("recovering a CONTRACT signer requires a contract replacement", async function () {
    const system = await deploySystem();
    const [, alice, bob, g1, g2, owner, eve] = await ethers.getSigners();
    const cs = await (await ethers.getContractFactory("MockContractSigner")).deploy(owner.address);
    const account = await createAccount(
      system.factory,
      [alice.address, bob.address, await cs.getAddress(), g1.address, g2.address],
      [SignerType.KEY, SignerType.KEY, SignerType.CONTRACT, SignerType.RECOVERY, SignerType.RECOVERY],
      2,
      1,
      ethers.id("cs-recovery"),
    );
    await govern(account, [alice, bob], "configureRecovery", [config()]);
    const addr = await account.getAddress();
    await system.recoveryGuard.connect(g1).proposeRecovery(addr, await cs.getAddress(), eve.address);
    await system.recoveryGuard.connect(g2).approveRecovery(addr, 1);
    await increaseTime(DAY);
    await expect(system.recoveryGuard.connect(eve).executeRecovery(addr, 1)).to.be.revertedWithCustomError(account, "InvalidSigner");
  });
});
