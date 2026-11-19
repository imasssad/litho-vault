// Autha LVT-07, the off-chain half. The contract now gives any upgrade-carrying proposal a delay
// floor; these tests pin the three things the SDK promises on top of it:
//   1. every preset puts BOTH upgrade selectors on its settings-delay list, at the longest delay
//      the preset configures (leaving them off was the finding);
//   2. decoding an upgrade is a danger warning, not a line of prose;
//   3. reviewing a pending upgrade checks the chain: is the implementation published in the
//      registry the vault will actually be using when the call runs, and does it keep the vault's
//      guards and signature oracle? [setImplementationRegistry(0), upgradeTo(evil)] — the exact
//      LVT-H8 batch — must read as "nothing vouches for this code", not as safe-looking calldata.
import { ContractFactory, Interface } from "ethers";
import { describe, expect, it } from "vitest";
import {
  ADMIN_SELECTORS,
  Registry,
  SECURITY_PRESETS,
  adminCalls,
  checkPendingUpgrades,
  decodeCall,
  presetSetupCalls,
  reviewDraft,
} from "../src";
import { addresses, artifact, createVault, deployer, keys, provider } from "./helpers";

const SELF_CALL_DELAY = new Interface(["function setSelfCallDelay(bytes4 selector, uint64 delay)"]);

/** A second, real implementation: same bytecode, wired to the given helper addresses. */
async function deployImplementation(overrides: Partial<Record<"signatureOracle", string>> = {}) {
  const { abi, bytecode } = artifact("LithoVaultAccount.sol/LithoVaultAccount.json");
  const contract = await new ContractFactory(abi as never, bytecode, deployer).deploy(
    addresses.aiGuard,
    addresses.recoveryGuard,
    addresses.spendOracle,
    overrides.signatureOracle ?? addresses.signatureOracle,
  );
  await contract.waitForDeployment();
  return contract.getAddress();
}

describe("presets delay the upgrade selectors (Autha LVT-07)", () => {
  it.each(Object.values(SECURITY_PRESETS))("$id sets both upgrade delays to its longest settings delay", (preset) => {
    const vault = "0x1111111111111111111111111111111111111111";
    const calls = presetSetupCalls(vault, preset, keys(1, 2, 3), {
      aiAttester: "0x2222222222222222222222222222222222222222",
    });
    const delaysSet = new Map(
      calls
        .filter((c) => c.data.startsWith(ADMIN_SELECTORS.setSelfCallDelay))
        .map((c) => {
          const [selector, delay] = SELF_CALL_DELAY.decodeFunctionData("setSelfCallDelay", c.data);
          return [String(selector).toLowerCase(), BigInt(delay as bigint)] as const;
        }),
    );
    const longest = BigInt(Math.max(preset.adminDelay, preset.signerChangeDelay));
    expect(delaysSet.get(ADMIN_SELECTORS.upgradeTo.toLowerCase())).toBe(longest);
    expect(delaysSet.get(ADMIN_SELECTORS.setImplementationRegistry.toLowerCase())).toBe(longest);
    // And nothing on the list gets a longer delay than the upgrade: replacing the code replaces
    // every rule, so no single rule change may be slower than replacing them all.
    for (const [, delay] of delaysSet) expect(delay <= longest).toBe(true);
  });
});

describe("decoding an upgrade is a danger warning", () => {
  it("upgradeTo and the registry opt-out each carry their own danger", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const admin = adminCalls(vault.address);
    const ctx = { vault: vault.address, registry: new Registry(provider) };

    const upgrade = await decodeCall(admin.upgradeTo(addresses.implementation), 0, ctx);
    expect(upgrade.warnings.find((w) => w.code === "vault-upgrade")?.level).toBe("danger");

    const optOut = await decodeCall(admin.setImplementationRegistry("0x0000000000000000000000000000000000000000"), 0, ctx);
    expect(optOut.warnings.find((w) => w.code === "registry-opt-out")?.level).toBe("danger");

    // Choosing a (non-zero) registry is a change to weigh, not an alarm.
    const change = await decodeCall(admin.setImplementationRegistry(addresses.registry), 0, ctx);
    expect(change.warnings.find((w) => w.code === "registry-change")?.level).toBe("warning");
  });
});

describe("checkPendingUpgrades asks the chain, not the proposal", () => {
  it("an unpublished implementation that keeps the guards: not published, guards equal", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const next = await deployImplementation();
    const checks = await checkPendingUpgrades(vault.address, [adminCalls(vault.address).upgradeTo(next)], provider);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.registry?.toLowerCase()).toBe(addresses.registry.toLowerCase());
    expect(checks[0]!.published).toBe(false);
    expect(checks[0]!.guardChange?.changed).toEqual([]);
  });

  it("a different signature oracle is reported by name", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const { abi, bytecode } = artifact("helpers/SignatureOracle.sol/SignatureOracle.json");
    const otherOracle = await new ContractFactory(abi as never, bytecode, deployer).deploy();
    const next = await deployImplementation({ signatureOracle: await otherOracle.getAddress() });
    const [check] = await checkPendingUpgrades(vault.address, [adminCalls(vault.address).upgradeTo(next)], provider);
    expect(check!.guardChange?.changed).toEqual(["signatureOracle"]);
  });

  it("LVT-H8's batch: the registry opt-out BEFORE the upgrade means nothing vouches for the code", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const admin = adminCalls(vault.address);
    const next = await deployImplementation();
    const [check] = await checkPendingUpgrades(
      vault.address,
      [admin.setImplementationRegistry("0x0000000000000000000000000000000000000000"), admin.upgradeTo(next)],
      provider,
    );
    // The calls run in order, so the upgrade is checked against the registry as the batch leaves
    // it — null — not against the registry the vault had when the proposal was made.
    expect(check!.registry).toBe(null);
    expect(check!.published).toBe(null);
  });

  it("the same two calls in the other order are checked against the current registry", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const admin = adminCalls(vault.address);
    const next = await deployImplementation();
    const [check] = await checkPendingUpgrades(
      vault.address,
      [admin.upgradeTo(next), admin.setImplementationRegistry("0x0000000000000000000000000000000000000000")],
      provider,
    );
    expect(check!.registry?.toLowerCase()).toBe(addresses.registry.toLowerCase());
    expect(check!.published).toBe(false);
  });

  it("a batch with no upgrade asks nothing", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const checks = await checkPendingUpgrades(vault.address, [adminCalls(vault.address).setDefaultDelay(60)], provider);
    expect(checks).toEqual([]);
  });
});

describe("the review shows it (Autha's re-test criterion)", () => {
  it("a pending LVT-H8 batch reviews as danger on every count, and needs acknowledgement", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const admin = adminCalls(vault.address);
    const next = await deployImplementation();
    const review = await reviewDraft(
      vault,
      [admin.setImplementationRegistry("0x0000000000000000000000000000000000000000"), admin.upgradeTo(next)],
      { registry: new Registry(provider) },
    );
    const codes = review.warnings.map((w) => w.code);
    expect(codes).toContain("vault-upgrade"); // the decoded calldata itself
    expect(codes).toContain("registry-opt-out"); // the opt-out riding in the same batch
    expect(codes).toContain("upgrade-no-registry"); // the on-chain consequence, in order
    expect(review.warnings.find((w) => w.code === "upgrade-no-registry")!.level).toBe("danger");
    expect(review.requiresAcknowledgement).toBe(true);
  });

  it("a published upgrade that keeps the guards reviews as informative, not alarming", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    // The one implementation the test registry has published is the one vaults already run; a
    // re-upgrade to it is the cleanest published case there is.
    const review = await reviewDraft(vault, [adminCalls(vault.address).upgradeTo(addresses.implementation)], {
      registry: new Registry(provider),
    });
    const byCode = new Map(review.warnings.map((w) => [w.code, w]));
    expect(byCode.get("upgrade-published")?.level).toBe("info");
    expect(byCode.get("upgrade-guards-kept")?.level).toBe("info");
    expect(byCode.has("upgrade-not-published")).toBe(false);
    expect(byCode.has("upgrade-guard-change")).toBe(false);
    // Still an upgrade: the calldata danger stands whatever the chain says.
    expect(byCode.get("vault-upgrade")?.level).toBe("danger");
  });
});
