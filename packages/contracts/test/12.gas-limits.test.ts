import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import type { HDNodeWallet } from "ethers";
import {
  NATIVE,
  SignerType,
  ZERO_HASH,
  call,
  createAccount,
  deploySystem,
  governBatch,
  proposeAndApprove,
  selfCall,
  signApproval,
} from "./helpers";

/**
 * Worst-case sizes: 50 signers, 64-call batches, 16 limited tokens and full signature bundles.
 * Gas must stay far below a typical 30M block gas limit. Numbers are printed for the report.
 * Lithosphere's actual block gas limit should be confirmed during the mainnet rehearsal.
 */
const BLOCK_BUDGET = 15_000_000n; // half of a 30M block

describe("12 · Gas limits at maximum sizes", function () {
  this.timeout(300_000);

  async function bigFixture() {
    const system = await deploySystem();
    const [deployer, ...rest] = await ethers.getSigners();
    const extra: HDNodeWallet[] = [];
    for (let i = 0; i < 50 - rest.slice(0, 10).length; i++) {
      const w = ethers.Wallet.createRandom().connect(ethers.provider);
      extra.push(w);
    }
    const onChain = rest.slice(0, 10);
    const signers = [...onChain.map((s) => s.address), ...extra.map((w) => w.address)];
    const account = await createAccount(system.factory, signers, signers.map(() => SignerType.KEY), 26, 1, ethers.id("big"));
    await deployer.sendTransaction({ to: await account.getAddress(), value: ethers.parseEther("100") });
    const recorder = await (await ethers.getContractFactory("CallRecorder")).deploy();
    return { ...system, account, onChain, extra, recorder, deployer };
  }

  async function gasOf(tx: Promise<{ wait(): Promise<{ gasUsed: bigint } | null> }>) {
    return (await (await tx).wait())!.gasUsed;
  }

  it("50 signers, 64-call batch: propose, 26 approvals by signature, execute", async function () {
    const { account, onChain, extra, recorder, deployer } = await loadFixture(bigFixture);
    const r = await recorder.getAddress();
    const calls = Array.from({ length: 64 }, (_, i) => call(r, recorder.interface.encodeFunctionData("record", [i]), 1n));
    const proposeGas = await gasOf(account.connect(onChain[0]).propose(calls, 0, 0, ZERO_HASH));
    const id = await account.proposalCount();

    const approvers = [...onChain.slice(1), ...extra.slice(0, 16)];
    const bundle = [];
    for (const s of approvers) bundle.push({ signer: s.address, signature: await signApproval(s, account, id) });
    bundle.sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1));
    const execGas = await gasOf(account.connect(deployer).executeWithSignatures(id, bundle));

    console.log(`      propose 64 calls: ${proposeGas} gas; 25 signatures + execute 64 calls with 50 signers: ${execGas} gas`);
    expect(await recorder.count()).to.equal(64n);
    expect(proposeGas).to.be.lessThan(BLOCK_BUDGET);
    expect(execGas).to.be.lessThan(BLOCK_BUDGET);
  });

  it("execution with 16 limited tokens and a native limit stays bounded", async function () {
    const { account, onChain, extra, recorder } = await loadFixture(bigFixture);
    const quorum = onChain.slice(0, 10);
    // Quorum of 26 is needed; use on-chain signers plus signatures from generated wallets.
    const tokens = [];
    for (let i = 0; i < 16; i++) tokens.push(await (await ethers.getContractFactory("MockToken")).deploy());
    const limitCalls = [
      ...(await Promise.all(tokens.map(async (t) => selfCall(account, "setAssetLimit", [await t.getAddress(), 10n ** 30n, 10n ** 30n])))),
      await selfCall(account, "setAssetLimit", [NATIVE, 10n ** 30n, 10n ** 30n]),
    ];
    const setId = await proposeAndApprove(account, quorum[0], limitCalls);
    const sigs = [];
    for (const s of [...quorum.slice(1), ...extra.slice(0, 16)]) sigs.push({ signer: s.address, signature: await signApproval(s, account, setId) });
    sigs.sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1));
    await account.executeWithSignatures(setId, sigs);
    expect((await account.limitedAssets()).length).to.equal(16);

    const r = await recorder.getAddress();
    const id = await proposeAndApprove(account, quorum[0], [call(r, recorder.interface.encodeFunctionData("record", [1]), 5n)]);
    const sigs2 = [];
    for (const s of [...quorum.slice(1), ...extra.slice(0, 16)]) sigs2.push({ signer: s.address, signature: await signApproval(s, account, id) });
    sigs2.sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1));
    const gas = await gasOf(account.executeWithSignatures(id, sigs2));
    console.log(`      execute with 16 limited tokens + native limit, 50 signers: ${gas} gas`);
    expect(gas).to.be.lessThan(BLOCK_BUDGET);
    void governBatch;
  });

  it("typical 2-of-3 costs (for the product documentation)", async function () {
    const system = await loadFixture(deploySystem);
    const [deployer, a, b, c, frank] = await ethers.getSigners();
    const createGas = await gasOf(system.factory.createAccount([a.address, b.address, c.address], [1, 1, 1], 2, 1, ethers.id("typical")));
    const account = await createAccount(system.factory, [a.address, b.address, c.address], [1, 1, 1], 2, 1, ethers.id("typical-2"));
    await deployer.sendTransaction({ to: await account.getAddress(), value: 10n ** 18n });
    const proposeGas = await gasOf(account.connect(a).propose([call(frank.address, "0x", 1n)], 0, 0, ZERO_HASH));
    const approveGas = await gasOf(account.connect(b).approve(1));
    const executeGas = await gasOf(account.connect(a).execute(1));
    console.log(`      create account ${createGas}, propose ${proposeGas}, approve ${approveGas}, execute ${executeGas} gas`);
    expect(createGas).to.be.lessThan(1_000_000n);
  });
});
