import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Contract, HDNodeWallet, JsonRpcProvider, TypedDataEncoder, Wallet, id, parseEther } from "ethers";
import {
  APPROVAL_TYPES,
  LithoVault,
  LithoVaultAccountAbi,
  SignatureOracleAbi,
  SignerType,
  VaultFactory,
  approvalTypedData,
  callBuilders,
  decodeError,
  proposalIdFromReceipt,
  revertDataOf,
} from "@litho-vault/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEV_MNEMONIC,
  approvalProblems,
  approvedCommitProblem,
  deploySystem,
  requireMainnetApproval,
  renderAddressesDoc,
  renderSdkModule,
  runRehearsal,
  startLocalNode,
  verifyDeployment,
  writeRecord,
  type DeploymentRecord,
  type LocalNode,
  type NetworkTarget,
  type RehearsalReport,
} from "../src";
import { targetFromEnv } from "../src/network";

// A failed rehearsal reports step numbers; the reason is a note on the step. Assert on the reasons
// so a failure in CI says what broke instead of just which number.
const reasons = (report: RehearsalReport) =>
  report.failed.map((n) => `step ${n} (${report.state.steps[n]!.title}): ${report.state.steps[n]!.notes.filter((x) => x.startsWith("\u2718")).join("; ")}`);

let node: LocalNode;
let provider: JsonRpcProvider;
let target: NetworkTarget;
let record: DeploymentRecord;
const dev = (i: number) => HDNodeWallet.fromPhrase(DEV_MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(provider);
const dir = process.env.LAUNCH_TEST_DIR ?? mkdtempSync(path.join(tmpdir(), "litho-launch-"));

beforeAll(async () => {
  node = await startLocalNode(8548);
  provider = new JsonRpcProvider(node.url, undefined, { staticNetwork: true, cacheTimeout: -1 });
  target = { label: "local", rpcUrl: node.url, chainId: 31337, local: true };
  record = await deploySystem(target, provider, dev(0));
});

afterAll(() => {
  provider?.destroy();
  node?.stop();
});

async function createVault(signers: HDNodeWallet[], threshold: number, salt: string) {
  const factory = new VaultFactory(record.contracts.factory.address, provider, signers[0]!);
  const receipt = await (
    await factory.create({ signers: signers.map((s) => ({ address: s.address, type: SignerType.KEY })), threshold, minHumanApprovals: 1, salt: id(salt) })
  ).wait();
  return new LithoVault(VaultFactory.createdFromReceipt(receipt).account, { provider });
}

describe("network target", () => {
  it("requires a chain ID off mainnet and refuses 9005 unless it is labelled mainnet", () => {
    expect(() => targetFromEnv({ NETWORK: "testnet", RPC_URL: "https://rpc.example" })).toThrow("CHAIN_ID");
    expect(() => targetFromEnv({ NETWORK: "testnet", RPC_URL: "https://rpc.example", CHAIN_ID: "9005" })).toThrow("mainnet");
    expect(targetFromEnv({ NETWORK: "mainnet" })).toMatchObject({ chainId: 9005, rpcUrl: "https://rpc-mainnet.litho.ai", local: false });
  });
});

describe("mainnet approval (docs/MAINNET_APPROVAL.md)", () => {
  const expected = {
    chainId: 9005,
    sourcesSha256: "a".repeat(64),
    commitProblem: (c: string) => (c === "c".repeat(40) ? null : `build.commit ${c} is not in this checkout's history`),
    deployer: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  };
  const record = () => ({
    schema: 1,
    chainId: 9005,
    build: { tag: "v1.0.1", commit: "c".repeat(40), sourcesSha256: "a".repeat(64) },
    audit: { auditor: "Auditor", external: true, report: "audit/final.pdf", reportSha256: "b".repeat(64), openFindings: 0, acceptedRisks: [], acceptedBy: "Lithosphere Foundation", acceptedOn: "2026-11-02" },
    deployer: { address: "0x5fbdb2315678afecb367f032d93f642f64180aa3", fundedBy: "Lithosphere Foundation treasury" },
    deploymentPlan: { document: "docs/LAUNCH_RUNBOOK.md, docs/KEY_CEREMONY.md", approvedOn: "2026-11-03" },
    initialSettings: { ownerOrAdmin: "none" },
    approvals: [
      { role: "chain owner", name: "Lithosphere Foundation", approvedOn: "2026-11-03", reference: "signed message" },
      { role: "technical approver", name: "Technical approver", approvedOn: "2026-11-03", reference: "signed message" },
    ],
  });

  it("approves only the exact build, commit and deployer, with an accepted audit and both approvers", () => {
    expect(approvalProblems(record(), expected)).toEqual([]);
    const other = record();
    other.build.sourcesSha256 = "d".repeat(64);
    other.audit.openFindings = 1 as 0;
    other.deployer.address = "0x0000000000000000000000000000000000000001";
    other.approvals = other.approvals.filter((a) => a.role !== "technical approver");
    other.initialSettings.ownerOrAdmin = "multisig" as "none";
    const problems = approvalProblems(other, expected).join("\n");
    expect(problems).toMatch(/sourcesSha256 is d+; this build is a+/);
    expect(problems).toMatch(/openFindings must be 0/);
    expect(problems).toMatch(/this run's deployer is/);
    expect(problems).toMatch(/no entry for the technical approver/);
    expect(problems).toMatch(/ownerOrAdmin must be "none"/);
    expect(approvalProblems(null, expected)).toEqual(["The approval record is not a JSON object"]);
    expect(approvalProblems({ ...record(), build: { ...record().build, commit: "e".repeat(40) } }, expected).join()).toMatch(/e+ is not in this checkout's history/);
    expect(approvalProblems({ ...record(), build: { ...record().build, commit: "v1.0.1" } }, expected).join()).toMatch(/full 40-character hash/);
  });

  it("an internal review needs audit.external named false and the decision recorded as an accepted risk", () => {
    const internal = record();
    delete (internal.audit as { external?: boolean }).external;
    expect(approvalProblems(internal, expected).join()).toMatch(/audit\.external: true only for/);

    const unexplained = { ...record(), audit: { ...record().audit, external: false, acceptedRisks: [] } };
    expect(approvalProblems(unexplained, expected).join()).toMatch(/audit\.acceptedRisks:.*must be named here/);

    const explained = { ...record(), audit: { ...record().audit, external: false, acceptedRisks: ["No external audit before launch; internal review accepted as a risk"] } };
    expect(approvalProblems(explained, expected)).toEqual([]);
  });

  it("approves a later checkout of the approved commit only while the contract sources are unchanged", () => {
    // The record is committed after the commit it approves, so the deployed checkout is a descendant.
    const repo = mkdtempSync(path.join(tmpdir(), "approval-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q");
    mkdirSync(path.join(repo, "packages/contracts/contracts"), { recursive: true });
    writeFileSync(path.join(repo, "packages/contracts/contracts/A.sol"), "contract A {}\n");
    git("add", "-A");
    git("commit", "-qm", "audited");
    const approved = git("rev-parse", "HEAD");
    mkdirSync(path.join(repo, "deployments/approvals"), { recursive: true });
    writeFileSync(path.join(repo, "deployments/approvals/mainnet-9005.json"), "{}\n");
    git("add", "-A");
    git("commit", "-qm", "approval record");
    expect(approvedCommitProblem(approved, repo)).toBeNull();
    expect(approvedCommitProblem("f".repeat(40), repo)).toMatch(/not in this checkout's history/);
    writeFileSync(path.join(repo, "packages/contracts/contracts/A.sol"), "contract A { uint x; }\n");
    git("commit", "-qam", "contract change");
    expect(approvedCommitProblem(approved, repo)).toMatch(/contract sources changed after the approved commit/);
    rmSync(repo, { recursive: true, force: true });
  });

  it("is required on chain 9005 only; preparation never authorises a mainnet deployment by itself", () => {
    // Independent of the record committed in this repository: a missing file, then one for another build.
    const dir = mkdtempSync(path.join(tmpdir(), "approval-file-"));
    const file = path.join(dir, "mainnet-9005.json");
    expect(() => requireMainnetApproval({ chainId: 9005 }, expected, file)).toThrow(/no approval record at .*mainnet-9005\.json/);
    writeFileSync(file, JSON.stringify({ ...record(), deployer: { ...record().deployer, address: "0x0000000000000000000000000000000000000002" } }));
    expect(() => requireMainnetApproval({ chainId: 9005 }, expected, file)).toThrow(/does not approve this deployment[\s\S]*this run's deployer/);
    writeFileSync(file, JSON.stringify(record()));
    expect(() => requireMainnetApproval({ chainId: 9005 }, expected, file)).not.toThrow();
    expect(() => requireMainnetApproval({ chainId: 900523 }, expected, file)).not.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("deployment verification", () => {
  it("passes for a fresh deployment", async () => {
    const checks = await verifyDeployment(provider, record);
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks.map((c) => c.name)).toEqual(
      expect.arrayContaining(["LithoVaultFactory: bytecode matches build", "factory → implementation", "implementation is locked", "implementation → AI guard"]),
    );
  });

  it("fails when an address points at different code", async () => {
    const swapped: DeploymentRecord = structuredClone(record);
    swapped.contracts.factory = { ...record.contracts.lens, name: "LithoVaultFactory" };
    const failed = (await verifyDeployment(provider, swapped)).filter((c) => !c.ok).map((c) => c.name);
    expect(failed).toContain("LithoVaultFactory: bytecode matches build");
    expect(failed).toContain("factory → implementation");
  });

  it("fails when the implementation is wired to other guards", async () => {
    // A second, independent deployment: its implementation points at its own guards.
    const other = await deploySystem(target, provider, dev(0));
    const mixed: DeploymentRecord = structuredClone(record);
    mixed.contracts.implementation = other.contracts.implementation;
    const failed = (await verifyDeployment(provider, mixed)).filter((c) => !c.ok).map((c) => c.name);
    expect(failed).toEqual(expect.arrayContaining(["implementation → AI guard", "implementation → recovery guard", "factory → implementation"]));
  });
});

describe("chain and domain separation (Tasklist §3)", () => {
  it("the vault's EIP-712 domain binds this chain and this vault", async () => {
    const vault = await createVault([dev(1), dev(2)], 2, "domain");
    // ERC-5267 lives on SignatureOracle now, not on the vault: the account ran out of EIP-170 room
    // when it gained upgradeTo, so the digest machinery moved out. A caller still needs only the
    // vault address, because the vault names its own oracle.
    const account = new Contract(vault.address, LithoVaultAccountAbi as never, provider);
    const oracle = new Contract(
      await account.getFunction("signatureOracle").staticCall(),
      SignatureOracleAbi as never,
      provider,
    );
    const domain = await oracle.getFunction("eip712Domain").staticCall(vault.address);
    expect(domain.name).toBe("LithoVault");
    expect(domain.version).toBe("1");
    expect(domain.chainId).toBe(31337n);
    expect(domain.verifyingContract).toBe(vault.address);
  });

  it("an approval signed for one vault, or for another chain, is rejected", async () => {
    const [a, b] = [dev(1), dev(2)];
    const v1 = await createVault([a, b], 2, "sep-1");
    const v2 = await createVault([a, b], 2, "sep-2");
    await (await dev(0).sendTransaction({ to: v1.address, value: parseEther("1") })).wait();
    await (await dev(0).sendTransaction({ to: v2.address, value: parseEther("1") })).wait();
    const calls = [callBuilders.native(Wallet.createRandom().address, 1n)];
    // The same proposal (ID 1, same calls) on both vaults.
    const p1 = proposalIdFromReceipt(await (await v1.withSigner(a).propose(calls)).wait());
    const p2 = proposalIdFromReceipt(await (await v2.withSigner(a).propose(calls)).wait());
    expect(p1).toBe(p2);

    const sigForV1 = await v1.withSigner(b).signApproval(p1);
    const reject = async (vault: LithoVault, pid: bigint, sig: { signer: string; signature: string }) => {
      try {
        await new Contract(vault.address, LithoVaultAccountAbi as never, dev(0)).getFunction("approveWithSignatures").staticCall(pid, [sig]);
        return "accepted";
      } catch (error) {
        return decodeError(revertDataOf(error))?.name;
      }
    };
    expect(await reject(v2, p2, sigForV1)).toBe("InvalidSignature");

    const proposal = await v1.proposal(p1);
    const typed = approvalTypedData(9005, v1.address, proposal, await v1.proposalCalls(p1));
    const otherChain = await b.signTypedData(typed.domain, { Call: APPROVAL_TYPES.Call!, Approval: APPROVAL_TYPES.Approval! }, typed.message);
    expect(TypedDataEncoder.hash(typed.domain, typed.types, typed.message)).not.toBe((await v1.proposalDetails(p1)).digest);
    expect(await reject(v1, p1, { signer: b.address, signature: otherChain })).toBe("InvalidSignature");

    expect(await reject(v1, p1, sigForV1)).toBe("accepted");
  });

  it("LITHO and LEP100 transfers in and out of a vault", async () => {
    const [a, b] = [dev(1), dev(2)];
    const vault = await createVault([a, b], 1, "transfers");
    await (await dev(0).sendTransaction({ to: vault.address, value: parseEther("2") })).wait();
    expect(await provider.getBalance(vault.address)).toBe(parseEther("2"));

    const art = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../contracts/artifacts/contracts/test/Mocks.sol/MockToken.json"), "utf8"));
    const { ContractFactory } = await import("ethers");
    const token = (await new ContractFactory(art.abi, art.bytecode, dev(0)).deploy()) as Contract;
    await token.waitForDeployment();
    await (await token.getFunction("mint")(dev(0).address, 1000n)).wait();
    await (await token.getFunction("transfer")(vault.address, 400n)).wait();

    const to = Wallet.createRandom().address;
    const calls = [callBuilders.native(to, parseEther("0.5")), callBuilders.tokenTransfer(await token.getAddress(), to, 150n)];
    const pid = proposalIdFromReceipt(await (await vault.withSigner(a).propose(calls)).wait());
    await (await vault.withSigner(a).execute(pid)).wait();
    expect(await provider.getBalance(to)).toBe(parseEther("0.5"));
    expect(await token.getFunction("balanceOf")(to)).toBe(150n);
    expect(await token.getFunction("balanceOf")(vault.address)).toBe(250n);
  });
});

describe("publishing", () => {
  it("renders the SDK module and the addresses page", async () => {
    const published = { ...record, network: "testnet", chainId: 700777 };
    const mod = renderSdkModule([published]);
    expect(mod).toContain(`700777: {`);
    expect(mod).toContain(`factory: "${record.contracts.factory.address}"`);
    const doc = renderAddressesDoc([published], () => "https://explorer.example");
    expect(doc).toContain(`https://explorer.example/address/${record.contracts.factory.address}`);
    expect(doc).toContain(record.contracts.implementation.codeHash);
    const file = await writeRecord(target, record, path.join(dir, "record.json"));
    expect(JSON.parse(readFileSync(file, "utf8")).contracts.factory.address).toBe(record.contracts.factory.address);
  });
});

describe("launch rehearsal (Tasklist §13)", () => {
  it("runs steps 1–15 and leaves step 16 for the manual platform checks", async () => {
    const report = await runRehearsal({
      target,
      provider,
      actors: { deployer: dev(0), signers: [dev(11), dev(12), dev(13)], newSigner: dev(14), guardians: [dev(15), dev(16)] },
      recordFile: path.join(dir, "rehearsal-deployment.json"),
      stateFile: path.join(dir, "rehearsal-state.json"),
      reportFile: path.join(dir, "rehearsal.md"),
      fundWei: parseEther("1"),
      amountWei: parseEther("0.1"),
      gasFloorWei: parseEther("1"),
      timelockSeconds: 60,
      maxInlineWaitSeconds: 60,
      tokenAmount: 10n ** 18n,
    });
    const statuses = Object.values(report.state.steps).map((s) => s.status);
    expect(reasons(report)).toEqual([]);
    expect(statuses.slice(0, 15)).toEqual(Array(15).fill("pass"));
    expect(statuses[15]).toBe("manual");
    const md = readFileSync(path.join(dir, "rehearsal.md"), "utf8");
    expect(md).toContain("| 14 | Test recovery | ✅ pass |");

    // With every platform signed off, a rerun completes step 16 without repeating anything.
    const txsBefore = Object.values(report.state.steps).reduce((n, s) => n + s.txs.length, 0);
    const again = await runRehearsal({
      target,
      provider,
      actors: { deployer: dev(0), signers: [dev(11), dev(12), dev(13)], newSigner: dev(14), guardians: [dev(15), dev(16)] },
      recordFile: path.join(dir, "rehearsal-deployment.json"),
      stateFile: path.join(dir, "rehearsal-state.json"),
      reportFile: path.join(dir, "rehearsal.md"),
      fundWei: parseEther("1"),
      amountWei: parseEther("0.1"),
      gasFloorWei: parseEther("1"),
      timelockSeconds: 60,
      maxInlineWaitSeconds: 60,
      tokenAmount: 10n ** 18n,
      platformResults: Object.fromEntries(["web", "extension", "windows", "macos", "ios", "android"].map((p) => [p, "pass"])),
    });
    expect(again.complete).toBe(true);
    expect(Object.values(again.state.steps).reduce((n, s) => n + s.txs.length, 0)).toBe(txsBefore);
  });

  it("pauses with a resume time instead of waiting a day on a live network", async () => {
    const live = { ...target, local: false };
    const stateFile = path.join(dir, "live-state.json");
    const base = {
      target: live,
      provider,
      actors: { deployer: dev(0), signers: [dev(21), dev(22), dev(23)] as [HDNodeWallet, HDNodeWallet, HDNodeWallet], newSigner: dev(24), guardians: [dev(25), dev(26)] as [HDNodeWallet, HDNodeWallet] },
      recordFile: path.join(dir, "rehearsal-deployment.json"),
      stateFile,
      reportFile: path.join(dir, "live.md"),
      fundWei: parseEther("1"),
      amountWei: parseEther("0.1"),
      gasFloorWei: parseEther("1"),
      timelockSeconds: 2,
      maxInlineWaitSeconds: 30,
      tokenAmount: 10n ** 18n,
    };
    // Hardhat mines only on demand; a live chain keeps producing blocks, so time moves while waiting.
    await provider.send("evm_setIntervalMining", [1_000]);
    const first = await runRehearsal(base);
    expect(reasons(first)).toEqual([]);
    expect(first.state.steps[14]!.status).toBe("waiting");
    expect(first.resumeAfter).toBeDefined();
    // A day later (simulated), the same command resumes at step 14.
    await provider.send("evm_increaseTime", [86_401]);
    await provider.send("evm_mine", []);
    const second = await runRehearsal(base);
    expect(reasons(second)).toEqual([]);
    expect(second.state.steps[14]!.status).toBe("pass");
    expect(second.state.steps[15]!.status).toBe("pass");
    await provider.send("evm_setIntervalMining", [0]);
  }, 400_000);
});
