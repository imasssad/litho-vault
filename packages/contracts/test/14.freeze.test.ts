import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { DAY, SignerType, call, createAccount, deploySystem, govern, governBatch, increaseTime, proposeAndApprove, selfCall } from "./helpers";

const HOUR = 60 * 60;
const config = (overrides: Partial<{ enabled: boolean; threshold: number; duration: number; cooldown: number }> = {}) => ({
  enabled: true,
  threshold: 2,
  duration: 2 * DAY,
  cooldown: 3 * DAY,
  ...overrides,
});

describe("14 · Emergency freeze (LEP100-15 §74)", function () {
  async function baseFixture() {
    const system = await deploySystem();
    const [deployer, alice, bob, carol, guardian, agent, eve, newKey] = await ethers.getSigners();
    const account = await createAccount(
      system.factory,
      [alice.address, bob.address, carol.address, guardian.address, agent.address],
      [SignerType.KEY, SignerType.KEY, SignerType.KEY, SignerType.RECOVERY, SignerType.AGENT],
      2,
    );
    const addr = await account.getAddress();
    await deployer.sendTransaction({ to: addr, value: ethers.parseEther("5") });
    const freeze = system.freezeGuard;
    const freezeAddr = await freeze.getAddress();
    /** Settings go through an ordinary approved proposal that self-calls `configureFreeze`: a
     * direct proposal call to FreezeGuard.setConfig is refused (AV-05), so this is the only path. */
    const configure = async (c: ReturnType<typeof config>, quorum = [alice, bob]) =>
      governBatch(account, quorum, [await selfCall(account, "configureFreeze", [c])]);
    return { ...system, account, addr, freeze, freezeAddr, configure, deployer, alice, bob, carol, guardian, agent, eve, newKey };
  }

  async function enabledFixture() {
    const f = await baseFixture();
    await f.configure(config());
    return f;
  }

  async function frozenFixture() {
    const f = await enabledFixture();
    await f.freeze.connect(f.alice).freeze(f.addr);
    await f.freeze.connect(f.bob).freeze(f.addr);
    return f;
  }

  it("is off until the owners enable it", async function () {
    const { freeze, addr, alice } = await loadFixture(baseFixture);
    await expect(freeze.connect(alice).freeze(addr)).to.be.revertedWithCustomError(freeze, "FreezeDisabled");
    expect(await freeze.isFrozen(addr)).to.equal(false);
  });

  it("refuses settings outside the allowed ranges", async function () {
    const { freeze, eve } = await loadFixture(baseFixture);
    for (const bad of [config({ threshold: 0 }), config({ duration: HOUR - 1 }), config({ duration: 7 * DAY + 1 }), config({ cooldown: 30 * DAY + 1 })]) {
      await expect(freeze.connect(eve).setConfig(bad)).to.be.revertedWithCustomError(freeze, "InvalidFreezeConfig");
    }
    await freeze.connect(eve).setConfig(config({ duration: 7 * DAY, cooldown: 30 * DAY }));
  });

  it("settings are per account: another address cannot configure the vault", async function () {
    const { freeze, addr, eve } = await loadFixture(baseFixture);
    await freeze.connect(eve).setConfig(config({ threshold: 1 }));
    expect((await freeze.configOf(addr)).enabled).to.equal(false);
  });

  it("starts when the threshold of human signers vote; only human signers can vote, once each", async function () {
    const { freeze, addr, alice, bob, guardian, agent, eve } = await loadFixture(enabledFixture);
    for (const outsider of [guardian, agent, eve]) {
      await expect(freeze.connect(outsider).freeze(addr)).to.be.revertedWithCustomError(freeze, "NotHumanSigner");
    }
    await expect(freeze.connect(alice).freeze(addr)).to.emit(freeze, "FreezeVoted").withArgs(addr, alice.address, 1, 2);
    expect(await freeze.isFrozen(addr)).to.equal(false);
    await expect(freeze.connect(alice).freeze(addr)).to.be.revertedWithCustomError(freeze, "AlreadyVoted");
    await expect(freeze.connect(bob).freeze(addr)).to.emit(freeze, "Frozen");
    expect(await freeze.isFrozen(addr)).to.equal(true);
    await expect(freeze.connect(bob).freeze(addr)).to.be.revertedWithCustomError(freeze, "AlreadyFrozen");
  });

  it("votes expire after 24 hours", async function () {
    const { freeze, addr, alice, bob } = await loadFixture(enabledFixture);
    await freeze.connect(alice).freeze(addr);
    await increaseTime(DAY + 1);
    await freeze.connect(bob).freeze(addr);
    expect(await freeze.isFrozen(addr)).to.equal(false);
    expect((await freeze.votes(addr)).count).to.equal(1n);
    await freeze.connect(alice).freeze(addr); // a fresh vote counts again
    expect(await freeze.isFrozen(addr)).to.equal(true);
  });

  it("blocks transfers and any call out of the vault, with a clear reason", async function () {
    const { account, addr, alice, bob, eve } = await loadFixture(frozenFixture);
    const id = await proposeAndApprove(account, alice, [call(eve.address, "0x", ethers.parseEther("1"))], [bob]);
    expect((await account.evaluate(id)).aiBlock).to.equal(3n);
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "AccountFrozen");
    expect(await ethers.provider.getBalance(addr)).to.equal(ethers.parseEther("5"));
  });

  it("a batch that mixes a configuration change with an outgoing call is blocked as a whole", async function () {
    const { account, alice, bob, eve } = await loadFixture(frozenFixture);
    const id = await proposeAndApprove(account, alice, [await selfCall(account, "changeThreshold", [3]), call(eve.address, "0x", 1n)], [bob]);
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "AccountFrozen");
  });

  it("still lets the owners rotate keys and change settings while frozen", async function () {
    const { account, alice, bob, carol, newKey } = await loadFixture(frozenFixture);
    await govern(account, [alice, bob], "replaceSigner", [carol.address, newKey.address]);
    expect(await account.signerType(newKey.address)).to.equal(BigInt(SignerType.KEY));
    await govern(account, [alice, bob], "changeThreshold", [3]);
    expect(await account.threshold()).to.equal(3n);
  });

  it("while frozen the owners can still withdraw a hash the vault signed earlier (EIP-1271)", async function () {
    const f = await loadFixture(enabledFixture);
    const hash = ethers.id("permit");
    await govern(f.account, [f.alice, f.bob], "approveHash", [hash, true]);
    await f.freeze.connect(f.alice).freeze(f.addr);
    await f.freeze.connect(f.bob).freeze(f.addr);
    expect(await f.account.isValidSignature(hash, "0x")).to.equal("0x1626ba7e"); // not paused by the freeze
    await govern(f.account, [f.alice, f.bob], "approveHash", [hash, false]); // a self-call: runs while frozen
    expect(await f.account.isValidSignature(hash, "0x")).to.equal("0xffffffff");
  });

  it("can be lifted early by an approved proposal, after which transfers run again", async function () {
    const { account, freeze, freezeAddr, addr, alice, bob, eve } = await loadFixture(frozenFixture);
    const id = await governBatch(account, [alice, bob], [call(freezeAddr, freeze.interface.encodeFunctionData("lift"))]);
    expect((await account.proposal(id)).status).to.equal(2n); // executed while frozen: it only calls the FreezeGuard
    expect(await freeze.isFrozen(addr)).to.equal(false);
    expect((await freeze.queryFilter(freeze.filters.Unfrozen(addr))).length).to.equal(1);
    await governBatch(account, [alice, bob], [call(eve.address, "0x", 1n)]);
  });

  it("only the account itself can lift its freeze", async function () {
    const { freeze, addr, eve } = await loadFixture(frozenFixture);
    await freeze.connect(eve).lift(); // lifts eve's own (non-existent) freeze only
    expect(await freeze.isFrozen(addr)).to.equal(true);
  });

  it("ends by itself after the configured duration (at most 7 days)", async function () {
    const { account, freeze, addr, alice, bob, eve } = await loadFixture(frozenFixture);
    const until = await freeze.frozenUntil(addr);
    const now = BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
    expect(until - now).to.be.lte(BigInt(2 * DAY));
    await increaseTime(2 * DAY + 1);
    expect(await freeze.isFrozen(addr)).to.equal(false);
    await governBatch(account, [alice, bob], [call(eve.address, "0x", 1n)]);
  });

  it("the signers who started a freeze cannot start another until the cooldown passes", async function () {
    const { freeze, addr, alice, bob, carol } = await loadFixture(frozenFixture);
    await increaseTime(2 * DAY + 1); // freeze over
    await expect(freeze.connect(alice).freeze(addr)).to.be.revertedWithCustomError(freeze, "FreezeCooldown");
    await expect(freeze.connect(bob).freeze(addr)).to.be.revertedWithCustomError(freeze, "FreezeCooldown");
    await freeze.connect(carol).freeze(addr); // a signer who did not vote can
    await increaseTime(3 * DAY); // cooldown over (carol's vote has expired meanwhile)
    await freeze.connect(alice).freeze(addr);
    await freeze.connect(carol).freeze(addr);
    expect(await freeze.isFrozen(addr)).to.equal(true);
  });

  it("one compromised key with threshold 1 cannot keep the vault frozen", async function () {
    const f = await loadFixture(baseFixture);
    await f.configure(config({ threshold: 1, duration: DAY, cooldown: 7 * DAY }));
    await f.freeze.connect(f.carol).freeze(f.addr);
    expect(await f.freeze.isFrozen(f.addr)).to.equal(true);
    // The owners lift it and remove the key while it is still frozen.
    await governBatch(f.account, [f.alice, f.bob], [
      call(f.freezeAddr, f.freeze.interface.encodeFunctionData("lift")),
      await selfCall(f.account, "removeSigner", [f.carol.address, 2]),
    ]);
    expect(await f.freeze.isFrozen(f.addr)).to.equal(false);
    await expect(f.freeze.connect(f.carol).freeze(f.addr)).to.be.revertedWithCustomError(f.freeze, "NotHumanSigner");
  });

  it("counts votes from the current signers only, and never needs more votes than there are humans", async function () {
    const f = await loadFixture(baseFixture);
    await f.configure(config({ threshold: 3 }));
    await f.freeze.connect(f.carol).freeze(f.addr);
    await govern(f.account, [f.alice, f.bob], "removeSigner", [f.carol.address, 2]);
    expect(await f.freeze.votes(f.addr)).to.deep.equal([0n, 2n]); // carol's vote is gone; 3 capped to 2 humans
    await f.freeze.connect(f.alice).freeze(f.addr);
    await f.freeze.connect(f.bob).freeze(f.addr);
    expect(await f.freeze.isFrozen(f.addr)).to.equal(true);
  });

  it("lifting discards open votes", async function () {
    const f = await loadFixture(baseFixture);
    await f.configure(config({ threshold: 3 }));
    await f.freeze.connect(f.alice).freeze(f.addr);
    await governBatch(f.account, [f.alice, f.bob], [call(f.freezeAddr, f.freeze.interface.encodeFunctionData("lift"))]);
    expect((await f.freeze.votes(f.addr)).count).to.equal(0n);
  });

  it("a parent vault that signs for a child vault can vote through its own proposal", async function () {
    const f = await loadFixture(baseFixture);
    const parent = await createAccount(f.factory, [f.alice.address, f.bob.address], [SignerType.KEY, SignerType.KEY], 2, 1, ethers.id("parent"));
    const parentAddr = await parent.getAddress();
    const child = await createAccount(f.factory, [parentAddr, f.carol.address], [SignerType.CONTRACT, SignerType.KEY], 1, 1, ethers.id("child"));
    const childAddr = await child.getAddress();
    await governBatch(child, [f.carol], [await selfCall(child, "configureFreeze", [config({ threshold: 1 })])]);
    await governBatch(parent, [f.alice, f.bob], [call(f.freezeAddr, f.freeze.interface.encodeFunctionData("freeze", [childAddr]))]);
    expect(await f.freeze.isFrozen(childAddr)).to.equal(true);
  });

  it("the AI guard is wired to the freeze guard", async function () {
    const { aiGuard, freezeAddr } = await loadFixture(baseFixture);
    expect(await aiGuard.freezeGuard()).to.equal(freezeAddr);
  });
});
