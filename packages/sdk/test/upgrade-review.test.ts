// Autha LVT-07, the off-chain half. The contract now gives any upgrade-carrying proposal a delay
// floor; these tests pin the three things the SDK promises on top of it:
//   1. every preset puts BOTH upgrade selectors on its settings-delay list, at the longest delay
//      the preset configures (leaving them off was the finding);
//   2. decoding an upgrade is a danger warning, not a line of prose;
//   3. reviewing a pending upgrade checks the chain: is the implementation published in the
//      registry the vault will actually be using when the call runs, and does it keep the vault's
//      guards and signature oracle? [setImplementationRegistry(0), upgradeTo(evil)] — the exact
//      LVT-H8 batch — must read as "nothing vouches for this code", not as safe-looking calldata.
import { Contract, ContractFactory, Interface } from "ethers";
import { describe, expect, it } from "vitest";
import {
  ADMIN_SELECTORS,
  Registry,
  SECURITY_PRESETS,
  adminCalls,
  buildReview,
  checkPendingUpgrades,
  decodeCall,
  presetSetupCalls,
  reviewDraft,
} from "../src";
import { SignerType } from "../src";
import { account, addresses, artifact, createVault, deployer, keys, provider } from "./helpers";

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

  it("the honest LVT-H8 batch is not reported as refused by the registry (Autha LVT-10)", async () => {
    // Per-call simulation checks each self-call against the CURRENT settings, so the upgradeTo
    // in [setImplementationRegistry(0), upgradeTo(x)] used to report "failed:
    // UnknownImplementation" — read as "the registry will stop this" — while on chain the first
    // call clears the registry and the upgrade runs. A later self-call whose check fails after
    // an earlier self-call is now reported as not run, with a note, never as a prediction.
    const { vault } = await createVault(keys(1, 2), 1);
    const admin = adminCalls(vault.address);
    const next = await deployImplementation();
    const review = await reviewDraft(
      vault,
      [admin.setImplementationRegistry("0x0000000000000000000000000000000000000000"), admin.upgradeTo(next)],
      { registry: new Registry(provider) },
    );
    expect(review.simulation.status).not.toBe("failed");
    expect(review.simulation.result?.notes.join(" ")).toContain("not predictive");
    // The danger still comes from the checks that CAN answer, which is where it belongs:
    expect(review.warnings.map((w) => w.code)).toContain("upgrade-no-registry");
  });

  it("an upgradeTo with no earlier self-call keeps its predictive refusal", async () => {
    // The downgrade above is only for results an earlier self-call may invalidate. Alone,
    // "the registry refuses this unpublished implementation" is exactly what will happen.
    const { vault } = await createVault(keys(1, 2), 1);
    const next = await deployImplementation(); // not published
    const review = await reviewDraft(vault, [adminCalls(vault.address).upgradeTo(next)], {
      registry: new Registry(provider),
    });
    expect(review.simulation.status).toBe("failed");
  });

  it("an NFT contract as a level-1 agent target is refused by the review (Autha LVT-08)", async () => {
    // Level 1 promises the agent's caps measure the target. For an NFT that promise is false —
    // the spend decoder would charge the token ID as an amount — so the SDK refuses the
    // configuration (the contract cannot afford an ERC-165 probe under EIP-170, which makes the
    // review the gatekeeper; documented in docs/AGENT_INTEGRATION.md).
    const agentSigner = account(7).address;
    const { vault } = await createVault(
      [...keys(1, 2), { address: agentSigner, type: SignerType.AGENT }],
      1,
    );
    const review = await reviewDraft(vault, [adminCalls(vault.address).setAgentTarget(agentSigner, addresses.nft, 1)], {
      registry: new Registry(provider),
    });
    const w = review.warnings.find((x) => x.code === "erc721-agent-target");
    expect(w?.level).toBe("danger");
    expect(review.blocked).toBe(true);
    // Level 2 is not this refusal: it is the existing, explicit "caps do not bound this target"
    // opt-in, with its own danger warning.
    const level2 = await reviewDraft(vault, [adminCalls(vault.address).setAgentTarget(agentSigner, addresses.nft, 2)], {
      registry: new Registry(provider),
    });
    expect(level2.warnings.find((x) => x.code === "agent-opaque-target")?.level).toBe("danger");
    expect(level2.warnings.some((x) => x.code === "erc721-agent-target")).toBe(false);
    expect(level2.blocked).toBe(false);
  });

  it("a same-batch swap to a self-made registry is danger, never 'published' (Autha LVT-12)", async () => {
    // Autha's LVT-H11: deploy your own registry, publish whatever you like in it, and install
    // it in the same proposal as the upgrade. The review used to ask THAT registry whether the
    // implementation is published and report the yes as reassurance. The only registry whose
    // answer is evidence is the chain's release registry — here unknown (dev chain), so the
    // reference falls back to the registry the vault already had.
    const { vault } = await createVault(keys(1, 2), 1);
    const admin = adminCalls(vault.address);
    const { abi, bytecode } = artifact("proxy/VaultImplementationRegistry.sol/VaultImplementationRegistry.json");
    const ownRegistry = await new ContractFactory(abi as never, bytecode, deployer).deploy(deployer.address);
    await ownRegistry.waitForDeployment();
    const next = await deployImplementation();
    await (await new Contract(await ownRegistry.getAddress(), abi as never, deployer).getFunction("publish")(next, "mimic")).wait();
    const review = await reviewDraft(
      vault,
      [admin.setImplementationRegistry(await ownRegistry.getAddress()), admin.upgradeTo(next)],
      { registry: new Registry(provider) },
    );
    const codes = review.warnings.map((w) => w.code);
    expect(codes).toContain("upgrade-foreign-registry");
    expect(review.warnings.find((w) => w.code === "upgrade-foreign-registry")!.level).toBe("danger");
    expect(codes).not.toContain("upgrade-published");
    expect(codes).not.toContain("upgrade-guards-kept");
  });

  it("installing the registry the vault already enforces still reviews normally (LVT-12 control)", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const admin = adminCalls(vault.address);
    const review = await reviewDraft(
      vault,
      [admin.setImplementationRegistry(addresses.registry), admin.upgradeTo(addresses.implementation)],
      { registry: new Registry(provider) },
    );
    const codes = review.warnings.map((w) => w.code);
    expect(codes).not.toContain("upgrade-foreign-registry");
    expect(codes).toContain("upgrade-published");
  });

  it("a check that could not run is reported as unverified, never as nothing (Autha LVT-10)", async () => {
    // inspect.ts used to turn a thrown check into an empty list, so the review showed no
    // upgrade verification at all — indistinguishable from "nothing to verify".
    const { vault } = await createVault(keys(1, 2), 1);
    const review = await buildReview({
      snapshot: await vault.snapshot(),
      calls: [adminCalls(vault.address).upgradeTo(addresses.implementation)],
      registry: new Registry(provider),
      targets: new Map(),
      upgradeChecks: "unavailable",
    });
    const w = review.warnings.find((x) => x.code === "upgrade-check-unavailable");
    expect(w?.level).toBe("danger");
    expect(w?.message).toContain("UNVERIFIED");
    expect(review.warnings.map((x) => x.code)).not.toContain("upgrade-published");
  });
});
