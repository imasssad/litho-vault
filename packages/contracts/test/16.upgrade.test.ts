// The vault keeps ONE ADDRESS for life. That is the entire point of the proxy, so the first test
// here is the one that would make the change pointless if it failed: the address and the state are
// the same on both sides of an upgrade.
//
// Everything after it is a refusal. An implementation swap is the most powerful thing this
// contract can do -- it replaces the code that decides who may spend -- so each test below pins a
// case where it must NOT happen: without quorum, before the timelock, from outside, while frozen,
// to code nobody published, or against approvals given for the old version.
import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  DAY,
  baseFixture,
  call,
  govern,
  proposeAndApprove,
  selfCall,
} from "./helpers";

/** keccak256("eip1967.proxy.implementation") - 1 */
const ERC1967_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** The implementation a vault runs, read the way every ERC-1967 tool reads it. The account used
 * to expose an implementation() view; it was dropped for bytecode size (EIP-170), and the slot IS
 * the public interface, so the tests read what explorers and wallets read. */
async function implOf(account: { getAddress(): Promise<string> }): Promise<string> {
  const slot = await ethers.provider.getStorage(await account.getAddress(), ERC1967_SLOT);
  return ethers.getAddress(`0x${slot.slice(-40)}`);
}

describe("16 · Upgrades keep the vault's address", function () {
  /** A second, independently deployed implementation to move to: a new release, in effect. */
  async function fixture() {
    const f = await baseFixture();
    const next = await (
      await ethers.getContractFactory("LithoVaultAccount")
    ).deploy(
      await f.aiGuard.getAddress(),
      await f.recoveryGuard.getAddress(),
      await f.spendOracle.getAddress(),
      await f.signatureOracle.getAddress(),
    );
    const nextAddr = await next.getAddress();
    return { ...f, next, nextAddr };
  }

  /** Published, as the registry requires before any vault pinned to it will accept it. */
  async function publishedFixture() {
    const f = await fixture();
    await (await f.registry.publish(f.nextAddr, "v-next")).wait();
    return f;
  }

  it("keeps the address, the balance and the whole signer set across an upgrade", async function () {
    const { account, registry, alice, bob, carol, nextAddr } = await loadFixture(publishedFixture);
    const addressBefore = await account.getAddress();
    const balanceBefore = await ethers.provider.getBalance(addressBefore);
    const [signersBefore, typesBefore] = await account.getSigners();
    const thresholdBefore = await account.threshold();
    const implBefore = await implOf(account);
    expect(implBefore).to.not.equal(nextAddr);

    await govern(account, [alice, bob], "upgradeTo", [nextAddr]);

    // The thing users and integrators care about: nothing moved.
    expect(await account.getAddress()).to.equal(addressBefore);
    expect(await ethers.provider.getBalance(addressBefore)).to.equal(balanceBefore);
    const [signersAfter, typesAfter] = await account.getSigners();
    expect(signersAfter).to.deep.equal(signersBefore);
    expect(typesAfter).to.deep.equal(typesBefore);
    expect(await account.threshold()).to.equal(thresholdBefore);
    expect(signersAfter).to.deep.equal([alice.address, bob.address, carol.address]);

    // And the code underneath really did change, in the standard slot.
    expect(await implOf(account)).to.equal(nextAddr);
    expect(await registry.isPublishedImplementation(nextAddr)).to.equal(true);
  });

  it("still works after the upgrade: the vault can pay out as before", async function () {
    const { account, alice, bob, dave, nextAddr } = await loadFixture(publishedFixture);
    await govern(account, [alice, bob], "upgradeTo", [nextAddr]);

    const before = await ethers.provider.getBalance(dave.address);
    const id = await proposeAndApprove(account, alice, [call(dave.address, "0x", ethers.parseEther("1"))], [bob]);
    await (await account.connect(alice).execute(id)).wait();
    expect(await ethers.provider.getBalance(dave.address)).to.equal(before + ethers.parseEther("1"));
  });

  it("cannot be called from outside the vault, by anyone", async function () {
    const { account, alice, eve, nextAddr } = await loadFixture(publishedFixture);
    // Not a signer, and not even a signer with the full quorum behind them: the only route in is a
    // proposal, so a direct call is refused whoever makes it.
    await expect(account.connect(eve).upgradeTo(nextAddr)).to.be.revertedWithCustomError(account, "OnlySelf");
    await expect(account.connect(alice).upgradeTo(nextAddr)).to.be.revertedWithCustomError(account, "OnlySelf");
    await expect(account.connect(alice).setImplementationRegistry(eve.address)).to.be.revertedWithCustomError(
      account,
      "OnlySelf",
    );
  });

  it("refuses one approval short of the threshold", async function () {
    const { account, alice, nextAddr } = await loadFixture(publishedFixture);
    // Proposed and self-approved by alice alone, against a 2-of-3 vault.
    const id = await proposeAndApprove(account, alice, [await selfCall(account, "upgradeTo", [nextAddr])], []);
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "NotReady");
    expect(await implOf(account)).to.not.equal(nextAddr);
  });

  it("refuses to execute before its own timelock has run", async function () {
    const { account, alice, bob, nextAddr } = await loadFixture(publishedFixture);
    const selector = account.interface.getFunction("upgradeTo")!.selector;
    // A vault can give the upgrade a longer delay than any other admin call, and this proves the
    // per-selector delay actually governs it.
    await govern(account, [alice, bob], "setSelfCallDelay", [selector, 7 * DAY]);

    const id = await proposeAndApprove(account, alice, [await selfCall(account, "upgradeTo", [nextAddr])], [bob]);
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "TimelockActive");

    await ethers.provider.send("evm_increaseTime", [7 * DAY]);
    await (await account.connect(alice).execute(id)).wait();
    expect(await implOf(account)).to.equal(nextAddr);
  });

  it("refuses an implementation the registry has not published", async function () {
    const { account, alice, bob, nextAddr } = await loadFixture(fixture); // deliberately NOT published
    const id = await proposeAndApprove(account, alice, [await selfCall(account, "upgradeTo", [nextAddr])], [bob]);
    // The revert happens inside the self-call, which the account reports as a failed call.
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
    expect(await implOf(account)).to.not.equal(nextAddr);
  });

  it("refuses an address with no code; a re-upgrade to the current code is a harmless no-op", async function () {
    const { account, alice, bob, eve } = await loadFixture(publishedFixture);
    const toEoa = await proposeAndApprove(account, alice, [await selfCall(account, "upgradeTo", [eve.address])], [bob]);
    await expect(account.connect(alice).execute(toEoa)).to.be.revertedWithCustomError(account, "CallFailed");

    // The SameImplementation refusal was dropped for bytecode size: upgrading to the code the
    // vault already runs changes nothing but the epoch, which still voids pending approvals, so
    // nothing is lost by allowing it.
    const current = await implOf(account);
    const epochBefore = await account.configEpoch();
    const toSelf = await proposeAndApprove(account, alice, [await selfCall(account, "upgradeTo", [current])], [bob]);
    await (await account.connect(alice).execute(toSelf)).wait();
    expect(await implOf(account)).to.equal(current);
    expect(await account.configEpoch()).to.equal(epochBefore + 1n);
  });

  it("voids every proposal approved against the old code", async function () {
    const { account, alice, bob, dave, nextAddr } = await loadFixture(publishedFixture);
    // Fully approved and ready BEFORE the upgrade: reviewed against code that is about to be
    // replaced, so it must not simply execute afterwards.
    const pending = await proposeAndApprove(account, alice, [call(dave.address, "0x", ethers.parseEther("1"))], [bob]);
    const epochBefore = await account.configEpoch();

    await govern(account, [alice, bob], "upgradeTo", [nextAddr]);

    expect(await account.configEpoch()).to.equal(epochBefore + 1n);
    await expect(account.connect(alice).execute(pending)).to.be.revertedWithCustomError(account, "StaleProposal");
  });

  it("is refused while the vault is frozen, so the freeze-lift delay cannot be skipped", async function () {
    const f = await loadFixture(publishedFixture);
    const { account, freezeGuard, alice, bob, carol, nextAddr } = f;
    const addr = await account.getAddress();

    await govern(account, [alice, bob], "configureFreeze", [
      { enabled: true, threshold: 2, duration: 2 * DAY, cooldown: 7 * DAY },
    ]);
    await (await freezeGuard.connect(alice).freeze(addr)).wait();
    await (await freezeGuard.connect(bob).freeze(addr)).wait();
    expect(await freezeGuard.isFrozen(addr)).to.equal(true);

    // A freeze otherwise lets configuration self-calls through, which is deliberate -- the owners
    // must be able to rotate keys while frozen. The upgrade is the one that must not pass, because
    // it could replace the code that enforces the freeze.
    const id = await proposeAndApprove(account, alice, [await selfCall(account, "upgradeTo", [nextAddr])], [bob, carol]);
    await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
    expect(await implOf(account)).to.not.equal(nextAddr);
  });

  it("lets a vault leave the registry entirely, which is Safe's model", async function () {
    const { account, alice, bob, nextAddr } = await loadFixture(fixture); // next is NOT published
    expect(await account.implementationRegistry()).to.not.equal(ethers.ZeroAddress);

    // No party outside the signer set can pin this vault to a list, and none can stop it leaving.
    await govern(account, [alice, bob], "setImplementationRegistry", [ethers.ZeroAddress]);
    expect(await account.implementationRegistry()).to.equal(ethers.ZeroAddress);

    await govern(account, [alice, bob], "upgradeTo", [nextAddr]);
    expect(await implOf(account)).to.equal(nextAddr);
  });
});

async function registryFixture() {
  const f = await baseFixture();
  const next = await (
    await ethers.getContractFactory("LithoVaultAccount")
  ).deploy(
    await f.aiGuard.getAddress(),
    await f.recoveryGuard.getAddress(),
    await f.spendOracle.getAddress(),
    await f.signatureOracle.getAddress(),
  );
  return { ...f, next, nextAddr: await next.getAddress() };
}

describe("16 · The implementation registry", function () {
  it("appends only, and only for its publisher", async function () {
    const { registry, implementation, nextAddr, alice, deployer } = await loadFixture(registryFixture);

    expect(await registry.publisher()).to.equal(deployer.address);
    await expect(registry.connect(alice).publish(nextAddr, "v")).to.be.revertedWithCustomError(
      registry,
      "NotPublisher",
    );

    await expect(registry.publish(nextAddr, "v-next"))
      .to.emit(registry, "ImplementationPublished")
      .withArgs(nextAddr, "v-next");
    await expect(registry.publish(nextAddr, "again")).to.be.revertedWithCustomError(registry, "AlreadyPublished");
    await expect(registry.publish(alice.address, "eoa")).to.be.revertedWithCustomError(registry, "NotAContract");

    // There is no function that removes one, so an implementation stays reachable forever.
    const removers = registry.interface.fragments
      .filter((frag) => frag.type === "function")
      .map((frag) => frag.format("sighash"))
      .filter((sig) => /remove|unpublish|revoke|disable|transfer/i.test(sig));
    expect(removers).to.deep.equal([]);

    expect(await registry.published()).to.deep.equal([await implementation.getAddress(), nextAddr]);
    expect(await registry.publishedCount()).to.equal(2n);
  });
});

describe("16 · The proxy itself", function () {
  it("delegates a plain transfer so the vault still records a deposit", async function () {
    const { account, deployer } = await loadFixture(baseFixture);
    const addr = await account.getAddress();
    // The proxy defines no receive(): an empty-calldata transfer must fall through to the
    // implementation's own receive(), or deposits would stop being recorded.
    await expect(deployer.sendTransaction({ to: addr, value: ethers.parseEther("2") }))
      .to.emit(account, "Deposit")
      .withArgs(deployer.address, ethers.parseEther("2"));
  });

  it("has no owner, admin or upgrade entry point of its own", async function () {
    const { account } = await loadFixture(baseFixture);
    const proxy = await ethers.getContractFactory("LithoVaultProxy");
    const names = proxy.interface.fragments.filter((f) => f.type === "function").map((f) => f.format("sighash"));
    // Nothing to call: no ProxyAdmin, no owner(), no upgradeTo on the proxy. The only code that
    // can write the slot is the implementation's own onlySelf path.
    expect(names).to.deep.equal([]);
    expect(await implOf(account)).to.not.equal(ethers.ZeroAddress);
  });

  it("refuses to be deployed pointing at an address with no code", async function () {
    const [signer] = await ethers.getSigners();
    const Proxy = await ethers.getContractFactory("LithoVaultProxy");
    await expect(Proxy.deploy(signer!.address)).to.be.revertedWithCustomError(Proxy, "InvalidImplementation");
  });
});
