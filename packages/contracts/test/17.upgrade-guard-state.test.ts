// Does an upgrade carry a vault's protections with it?
//
// The guards are `immutable` in the implementation, and the per-vault settings they enforce -- AI
// config, recovery config, freeze config -- live in the GUARD contracts, keyed by account. Each
// release deploys fresh guards (see packages/launch/src/deploy.ts). So an upgrade to an
// implementation wired to new guards points the vault at contracts that have never heard of it.
//
// This file exists to find out what that does, rather than to assume.
import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { AIFailMode, AIMode, DAY, baseFixture, govern, selfCall } from "./helpers";

describe("17 · What an upgrade does to a vault's protections", function () {
  async function upgradedToFreshGuards() {
    const f = await baseFixture();
    const { account, alice, bob, registry } = f;
    const addr = await account.getAddress();

    // Settings a real vault would have. The freeze goes first and the AI mode is ADVISORY rather
    // than POLICY_GUARD: a fail-closed policy gate would require an attested assessment for every
    // later proposal, including the upgrade itself, so the test could not reach the thing it is
    // measuring. ADVISORY still records a configuration, which is all this needs.
    await govern(account, [alice, bob], "configureFreeze", [{ enabled: true, threshold: 2, duration: 2 * DAY, cooldown: 7 * DAY }]);
    await govern(account, [alice, bob], "setAIConfig", [
      { mode: AIMode.ADVISORY, failMode: AIFailMode.HUMAN_OVERRIDE, attester: f.dave.address, maxRiskScore: 60, moderateRisk: 30, highRisk: 70, moderateThreshold: 2, highThreshold: 3 },
    ]);

    const before = {
      ai: await f.aiGuard.configOf(addr),
      freeze: await f.freezeGuard.configOf(addr),
    };

    // A new release: fresh guards, a fresh implementation wired to them. This is what
    // deploySystem() produces every time it runs.
    const freezeGuard2 = await (await ethers.getContractFactory("FreezeGuard")).deploy();
    const aiGuard2 = await (await ethers.getContractFactory("AITransactionGuard")).deploy(await freezeGuard2.getAddress());
    const recoveryGuard2 = await (await ethers.getContractFactory("RecoveryGuard")).deploy();
    const next = await (await ethers.getContractFactory("LithoVaultAccount")).deploy(
      await aiGuard2.getAddress(),
      await recoveryGuard2.getAddress(),
      await f.spendOracle.getAddress(),
      await f.signatureOracle.getAddress(),
    );
    const nextAddr = await next.getAddress();
    await (await registry.publish(nextAddr, "v-next-guards")).wait();

    await govern(account, [alice, bob], "upgradeTo", [nextAddr]);
    return { ...f, addr, before, aiGuard2, freezeGuard2, nextAddr };
  }

  it("HAZARD: an upgrade to new guards silently drops the AI policy and the freeze", async function () {
    const f = await loadFixture(upgradedToFreshGuards);

    // What the vault had before the upgrade.
    expect(f.before.ai.mode).to.equal(AIMode.ADVISORY);
    expect(f.before.freeze.enabled).to.equal(true);

    // The vault now reads its settings from guards that have never seen this account, so every one
    // of them is back to the zero value. The AI gate is OFF and the emergency freeze is DISABLED,
    // and nothing on chain said so: the upgrade proposal read "take a new contract version".
    expect(await f.account.aiGuard()).to.equal(await f.aiGuard2.getAddress());
    const ai = await f.aiGuard2.configOf(f.addr);
    const freeze = await f.freezeGuard2.configOf(f.addr);
    expect(ai.mode).to.equal(AIMode.OFF);
    expect(freeze.enabled).to.equal(false);

    // The old guards still hold the real settings, for an account that no longer consults them.
    expect((await f.aiGuard.configOf(f.addr)).mode).to.equal(AIMode.ADVISORY);
    expect((await f.freezeGuard.configOf(f.addr)).enabled).to.equal(true);
  });

  it("the signer set, threshold and balance DO survive — the account's own storage is untouched", async function () {
    const f = await loadFixture(upgradedToFreshGuards);
    const [signers] = await f.account.getSigners();
    expect(signers).to.deep.equal([f.alice.address, f.bob.address, f.carol.address]);
    expect(await f.account.threshold()).to.equal(2n);
    expect(await ethers.provider.getBalance(f.addr)).to.equal(ethers.parseEther("10"));
  });

  it("an upgrade that keeps the same guards keeps every setting", async function () {
    // The safe case, for contrast: a new implementation wired to the SAME guards. Nothing is lost,
    // because the state was never in the implementation to begin with.
    const f = await loadFixture(baseFixture);
    const { account, alice, bob, registry } = f;
    const addr = await account.getAddress();
    await govern(account, [alice, bob], "configureFreeze", [{ enabled: true, threshold: 2, duration: 2 * DAY, cooldown: 7 * DAY }]);

    const next = await (await ethers.getContractFactory("LithoVaultAccount")).deploy(
      await f.aiGuard.getAddress(),
      await f.recoveryGuard.getAddress(),
      await f.spendOracle.getAddress(),
      await f.signatureOracle.getAddress(),
    );
    await (await registry.publish(await next.getAddress(), "v-same-guards")).wait();
    await govern(account, [alice, bob], "upgradeTo", [await next.getAddress()]);

    expect((await f.freezeGuard.configOf(addr)).enabled).to.equal(true);
  });
});
