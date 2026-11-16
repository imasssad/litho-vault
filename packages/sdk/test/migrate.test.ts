import { ContractFactory, Wallet, ZeroAddress, id, parseEther } from "ethers";
import { describe, expect, it } from "vitest";
import {
  AIMode,
  LithoVault,
  NATIVE_ASSET,
  SignerType,
  VaultFactory,
  adminCalls,
  callBuilders,
  proxyImplementation,
  describeError,
  describeMigration,
  freezeCalls,
  planMigration,
  proposalIdFromReceipt,
  toLithoAddress,
  verifyMigration,
  type Call,
} from "../src";
import { account, addresses, artifact, createVault, deployer, increaseTime, keys, mock, provider } from "./helpers";

const alice = account(1);
const bob = account(2);
const agent = account(5);
const guardian = account(6);

/** A second, independent deployment standing in for a future contract version. */
async function deployNextVersion() {
  const deploy = async (file: string, args: unknown[] = []) => {
    const { abi, bytecode } = artifact(file);
    const c = await new ContractFactory(abi as never, bytecode, deployer).deploy(...args);
    await c.waitForDeployment();
    return c.getAddress();
  };
  const freezeGuard = await deploy("guards/FreezeGuard.sol/FreezeGuard.json");
  const aiGuard = await deploy("guards/AITransactionGuard.sol/AITransactionGuard.json", [freezeGuard]);
  const recoveryGuard = await deploy("guards/RecoveryGuard.sol/RecoveryGuard.json");
  const spendOracle = await deploy("helpers/SpendOracle.sol/SpendOracle.json");
  const signatureOracle = await deploy("helpers/SignatureOracle.sol/SignatureOracle.json");
  const implementation = await deploy("LithoVaultAccount.sol/LithoVaultAccount.json", [
    aiGuard,
    recoveryGuard,
    spendOracle,
    signatureOracle,
  ]);
  // No registry: this stands in for a release whose vaults accept any implementation their signers
  // approve, which keeps the migration planner under test rather than the registry.
  const factory = await deploy("LithoVaultFactory.sol/LithoVaultFactory.json", [implementation, ZeroAddress]);
  return { factory: new VaultFactory(factory, provider, deployer), implementation };
}

/** Propose with alice, approve with bob, wait out the timelock, execute. */
async function run(vault: LithoVault, calls: Call[]) {
  const pid = proposalIdFromReceipt(await (await vault.withSigner(alice).propose(calls)).wait());
  await (await vault.withSigner(bob).approve(pid)).wait();
  const { proposal } = await vault.proposalDetails(pid);
  const now = BigInt((await provider.getBlock("latest"))!.timestamp);
  if (proposal.executableAt > now) await increaseTime(Number(proposal.executableAt - now) + 1);
  await (await vault.withSigner(bob).execute(pid)).wait();
}

describe("migration to a new contract version", () => {
  it("plans, copies every setting, moves every asset, verifies and retires the old vault", async () => {
    const fromBlock = await provider.getBlockNumber();
    const signers = [...keys(1, 2, 3), { address: agent.address, type: SignerType.AGENT }, { address: guardian.address, type: SignerType.RECOVERY }];
    const { vault: old } = await createVault(signers, 2, 1, parseEther("3"));
    const token = mock("MockToken", addresses.token);
    const nft = mock("MockNFT", addresses.nft);
    const multi = mock("MockMultiToken", addresses.multi);
    await (await token.getFunction("mint")(old.address, parseEther("1000"))).wait();
    await (await nft.getFunction("mint")(old.address, 7n)).wait();
    await (await multi.getFunction("mint")(old.address, 1n, 5n)).wait();

    // The old vault's settings: limits below its balances, an allow list that does not include the
    // NFT contracts or the new vault, an agent, AI, recovery, the emergency freeze and timelocks.
    const a = adminCalls(old.address);
    const snap0 = await old.snapshot();
    const denied = Wallet.createRandom().address;
    await run(old, [
      freezeCalls(old.address, snap0.freezeGuard).configure({ enabled: true, threshold: 2, duration: 86_400n, cooldown: 3_600n }),
      a.setAssetLimit(NATIVE_ASSET, parseEther("1"), parseEther("2")),
      a.setAssetLimit(addresses.token, 0n, parseEther("500")),
      a.setTargetAllowed(addresses.token, true),
      a.setTargetAllowed(addresses.recorder, true),
      a.setTargetDenied(denied, true),
      a.setTargetAllowlistEnabled(true),
      a.setAgentPermission(agent.address, { enabled: true, canPropose: true, canApprove: false, canExecute: false, requireAIAssessment: false, minHumanCosigners: 1, maxTxPerDay: 3, validAfter: 0n, validUntil: 0n }),
      a.setAgentTarget(agent.address, addresses.recorder, true),
      a.setAgentSelector(agent.address, "0x12345678", true),
      a.setAgentAssetLimit(agent.address, NATIVE_ASSET, 10n, 20n),
      a.setAIConfig({ mode: AIMode.ADVISORY, failMode: 0, attester: Wallet.createRandom().address, maxRiskScore: 9000, moderateRisk: 3000, highRisk: 7000, moderateThreshold: 2, highThreshold: 3 }),
      a.configureRecovery({ enabled: true, threshold: 1, delay: 86_400n, window: 86_400n }),
      a.setSelfCallDelay("setTargetAllowed", 3_600n),
    ]);
    // An allow-list entry later removed again must not be copied.
    await run(old, [a.setTargetAllowed(addresses.recorder, false)]);

    const next = await deployNextVersion();
    expect(await proxyImplementation(old.address, provider)).toBe(addresses.implementation);
    const plan = await planMigration(old, provider, {
      factory: next.factory,
      creator: deployer.address,
      salt: id("migration-1") as `0x${string}`,
      fromBlock,
      assets: { tokens: [addresses.token], nfts: [{ token: addresses.nft, tokenId: 7n }], multiTokens: [{ token: addresses.multi, id: 1n }] },
    });
    expect(plan.blockers).toEqual([]);
    expect(plan.balances.map((b) => b.kind)).toEqual(["native", "erc20", "erc721", "erc1155"]);
    expect(plan.steps.map((s) => s.title.split(":")[0])).toEqual([
      "Prepare the old vault",
      "Copy the settings to the new vault",
      "Move the assets to the new vault",
      "Retire the old vault",
    ]);
    const [prepare, settings, move, retire] = plan.steps as [any, any, any, any];
    expect(prepare.delay).toBe(3_600n); // setTargetAllowed is timelocked on the old vault
    expect(prepare.calls).toHaveLength(5); // allow the new vault, the NFT and the multi-token; lift both limits
    expect(describeMigration(plan)).toContain(`Expected address: ${plan.target}`);

    // The move cannot run before the prepare step: limits and the allow list stop it.
    await expect(old.withSigner(alice).propose(move.calls)).rejects.toSatisfy((e) => /not on the vault's allow list|allow list/i.test(describeError(e)));

    await run(old, prepare.calls);
    const created = VaultFactory.createdFromReceipt(await (await next.factory.create(plan.create)).wait());
    expect(created.account).toBe(plan.target);
    const fresh = new LithoVault(plan.target, { provider });
    await run(fresh, settings.calls);
    await run(old, move.calls);

    const result = await verifyMigration(old, fresh, provider, plan);
    expect(result.differences).toEqual([]);
    expect(result.left).toEqual([]);
    expect(result.complete).toBe(true);
    expect(await provider.getBalance(plan.target)).toBe(parseEther("3"));
    expect(await token.getFunction("balanceOf")(plan.target)).toBe(parseEther("1000"));
    expect(await nft.getFunction("ownerOf")(7n)).toBe(plan.target);
    expect((await fresh.snapshot()).freeze.config).toMatchObject({ enabled: true, threshold: 2 });

    // Retired: nothing can be sent to another contract or account any more; agents are revoked.
    await run(old, retire.calls);
    await expect(old.withSigner(alice).propose([callBuilders.native(Wallet.createRandom().address, 1n)])).rejects.toThrow();
    expect((await old.snapshot()).agents[0]!.permission.enabled).toBe(false);
  });

  it("reports blockers: a frozen vault and an address already taken", async () => {
    const { vault } = await createVault(keys(1, 2), 1, 1, parseEther("1"));
    const next = await deployNextVersion();
    const snap = await vault.snapshot();
    const pid = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([freezeCalls(vault.address, snap.freezeGuard).configure({ enabled: true, threshold: 1, duration: 3_600n, cooldown: 0n })])).wait());
    await (await vault.withSigner(alice).execute(pid)).wait();
    const freezer = new (await import("../src")).FreezeGuardClient(snap.freezeGuard, provider, alice);
    await (await freezer.vote(vault.address)).wait();
    const salt = id("taken") as `0x${string}`;
    const first = await planMigration(vault, provider, { factory: next.factory, creator: deployer.address, salt });
    expect(first.blockers).toEqual(["The old vault is frozen: nothing can leave it until the freeze ends or is lifted."]);
    await (await next.factory.create(first.create)).wait();
    const second = await planMigration(vault, provider, { factory: next.factory, creator: deployer.address, salt });
    expect(second.blockers).toContain(`A contract already exists at ${toLithoAddress(first.target)}: use another salt.`);
  });
});
