// Drives scripts/audit-agent-selectors.mjs against a local chain carrying each deployed shape of
// the agent target allowlist.
//
// Why this exists: the LVT-01 fix removed `agentTargetAllowed` and widened `AgentTargetSet` from
// a bool to a level. The scanner read both from this repo's build artifacts, so pointing it at
// chain 9005 — which runs v1.0.1 — would have thrown on the view and matched none of v1.0.1's
// AgentTargetSet logs, reporting mainnet clean for the wrong reason. Autha's LVT-01 acceptance
// criterion rests on that scan's output, so the scan has to be the thing under test, not the
// thing assumed.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ContractFactory, HDNodeWallet, JsonRpcProvider, NonceManager, ZeroAddress, type ContractTransactionResponse, type InterfaceAbi, type Signer } from "ethers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEV_MNEMONIC, REPO_ROOT, loadArtifact, startLocalNode, type LocalNode } from "../src";

const FIXTURE = "contracts/test/AgentScanFixture.sol";
/** swapExactIn(address,uint256,address): a real router selector the spend decoder cannot read. */
const OPAQUE = "0x7d3d6522";
const AGENT = "0x1111111111111111111111111111111111111111";
const ROUTER = "0x2222222222222222222222222222222222222222";
const SIGNER_TYPE_AGENT = 3;

// enabled, canPropose, canApprove, canExecute, requireAIAssessment, minHumanCosigners,
// maxTxPerDay, validAfter, validUntil
const PERMISSION = [true, true, false, false, false, 0, 0, 0, 0] as const;

let node: LocalNode;
let provider: JsonRpcProvider;
// One deployer, wrapped so back-to-back deployments do not each read the same nonce.
let deployer: Signer;
const dir = mkdtempSync(path.join(tmpdir(), "litho-agent-scan-"));

interface Report {
  chainId: number;
  headBlock: number;
  factories: { factory: string; record: string; deployBlock: number; vaultsCreated: number }[];
  vaultsCreated: number;
  findings: {
    vault: string;
    agent: string;
    build: string;
    lvt01Open: boolean;
    opaqueSelectors: string[];
    holdsTransferFrom: boolean;
    allowedTargets: string[];
    targetLevels: Record<string, number>;
    targetsWithoutAccountWideLimit: string[];
    targetsAnOpaqueCallCouldReach: string[];
    meetsFullPrecondition: boolean;
  }[];
}

/** What the fixtures expose; the deployed object is dynamic, so give it the shape it has. */
interface Fixture {
  getAddress(): Promise<string>;
  addSigner(signer: string, signerType: number): Promise<ContractTransactionResponse>;
  setAgentPermission(agent: string, permission: readonly (boolean | number)[]): Promise<ContractTransactionResponse>;
  setAgentSelector(agent: string, selector: string, allowed: boolean): Promise<ContractTransactionResponse>;
  /** A bool on the v1.0.1 fixture, a level on the LVT-01 one. */
  setAgentTarget(agent: string, target: string, allowed: boolean | number): Promise<ContractTransactionResponse>;
  setAssetLimit(asset: string, maxPerTx: bigint, maxPerDay: bigint): Promise<ContractTransactionResponse>;
  announce(account: string, signers: string[], signerTypes: number[]): Promise<ContractTransactionResponse>;
}

async function deploy(name: string): Promise<Fixture> {
  const artifact = loadArtifact(FIXTURE, name);
  const contract = await new ContractFactory(artifact.abi as InterfaceAbi, artifact.bytecode, deployer).deploy();
  await contract.waitForDeployment();
  return contract as unknown as Fixture;
}

/** Runs the scanner as the operator would, and returns its exit code and parsed report. */
function scan(factory: string, deployBlock: number, extraEnv: Record<string, string> = {}) {
  const recordPath = path.join(dir, "record.json");
  const out = path.join(dir, "agent-scan.json");
  writeFileSync(recordPath, JSON.stringify({ chainId: 31337, deployBlock, contracts: { factory: { address: factory } } }));
  let status = 0;
  let stdout = "";
  try {
    stdout = execFileSync("node", ["scripts/audit-agent-selectors.mjs", "--json", out], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, LITHO_RPC_URL: node.url, DEPLOYMENT_RECORD: recordPath, ...extraEnv },
    });
  } catch (error) {
    const e = error as { status: number; stdout: string; stderr: string };
    status = e.status;
    stdout = `${e.stdout ?? ""}${e.stderr ?? ""}`;
  }
  return { status, stdout, report: JSON.parse(readFileSync(out, "utf8")) as Report };
}

/**
 * Runs the scanner over a deployments directory, as it runs on chain 9005 — several records, no
 * DEPLOYMENT_RECORD. Record order on disk is deliberately not deploy-block order: the scan sorts.
 */
function scanAll(records: { factory: string; deployBlock: number }[]) {
  const recordsDir = mkdtempSync(path.join(tmpdir(), "litho-agent-scan-records-"));
  records.forEach((r, i) => {
    writeFileSync(
      path.join(recordsDir, i === 0 ? "mainnet-9005.json" : `mainnet-9005-v1.${i}.0.json`),
      JSON.stringify({ chainId: 31337, deployBlock: r.deployBlock, contracts: { factory: { address: r.factory } } }),
    );
  });
  const out = path.join(recordsDir, "agent-scan.json");
  let status = 0;
  let stdout = "";
  try {
    stdout = execFileSync("node", ["scripts/audit-agent-selectors.mjs", "--json", out], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, LITHO_RPC_URL: node.url, DEPLOYMENTS_DIR: recordsDir, DEPLOYMENT_RECORD: "" },
    });
  } catch (error) {
    const e = error as { status: number; stdout: string; stderr: string };
    status = e.status;
    stdout = `${e.stdout ?? ""}${e.stderr ?? ""}`;
  }
  return { status, stdout, report: JSON.parse(readFileSync(out, "utf8")) as Report };
}

beforeAll(async () => {
  node = await startLocalNode(8549);
  provider = new JsonRpcProvider(node.url, undefined, { staticNetwork: true });
  deployer = new NonceManager(HDNodeWallet.fromPhrase(DEV_MNEMONIC, undefined, "m/44'/60'/0'/0/0").connect(provider));
}, 120_000);

afterAll(() => node?.stop());

describe("the mainnet agent scan reads whichever build is deployed", () => {
  it("finds the LV-01 precondition on a v1.0.1 account, whose allowlist is a bool", async () => {
    const account = await deploy("AgentScanLegacyAccount");
    const address = await account.getAddress();
    const factory = await deploy("AgentScanFactory");
    const block = await provider.getBlockNumber();
    // Created first, then configured, as a real vault is: the scan only reads logs from the
    // creation block on, so a fixture that configures first would hide them from it.
    const receipt = await (await factory.announce(address, [AGENT], [SIGNER_TYPE_AGENT])).wait();
    await (await account.addSigner(AGENT, SIGNER_TYPE_AGENT)).wait();
    await (await account.setAgentPermission(AGENT, PERMISSION)).wait();
    await (await account.setAgentSelector(AGENT, OPAQUE, true)).wait();
    await (await account.setAgentTarget(AGENT, ROUTER, true)).wait();

    const { status, stdout, report } = scan(await factory.getAddress(), block);
    expect(stdout).toContain("v1.0.1");
    expect(report.chainId).toBe(31337);
    expect(report.headBlock).toBeGreaterThanOrEqual(receipt!.blockNumber);
    expect(report.findings).toHaveLength(1);
    const [finding] = report.findings;
    expect(finding!.vault.toLowerCase()).toBe(address.toLowerCase());
    expect(finding!.opaqueSelectors).toEqual([OPAQUE]);
    expect(finding!.allowedTargets.map((t) => t.toLowerCase())).toEqual([ROUTER]);
    expect(finding!.targetsAnOpaqueCallCouldReach.map((t) => t.toLowerCase())).toEqual([ROUTER]);
    expect(finding!.meetsFullPrecondition).toBe(true);
    expect(status).toBe(1); // a vault meets the precondition
  }, 180_000);

  it("a v1.2.0 (level, no twin rule) vault is at risk even at level 1: both LVT-01 paths are open", async () => {
    // Autha O-12: the scan's first rule reported only level-2 targets on level-shaped builds,
    // which called v1.2.0 vaults safe while a level-1 agent that can approve carries a
    // human-proposed attack to quorum (LVT-H6).
    const v120 = await deploy("AgentScanLevelAccount");
    const factory = await deploy("AgentScanFactory");
    const block = await provider.getBlockNumber();
    await (await factory.announce(await v120.getAddress(), [AGENT], [SIGNER_TYPE_AGENT])).wait();
    await (await v120.addSigner(AGENT, SIGNER_TYPE_AGENT)).wait();
    await (await v120.setAgentPermission(AGENT, PERMISSION)).wait();
    await (await v120.setAgentSelector(AGENT, OPAQUE, true)).wait();
    await (await v120.setAgentTarget(AGENT, ROUTER, 1)).wait();

    const { status, stdout, report } = scan(await factory.getAddress(), block);
    expect(stdout).toContain("LVT-01 open");
    expect(report.findings).toHaveLength(1);
    const [finding] = report.findings;
    expect(finding!.lvt01Open).toBe(true);
    expect(finding!.targetsAnOpaqueCallCouldReach.map((t) => t.toLowerCase())).toEqual([ROUTER]);
    expect(finding!.meetsFullPrecondition).toBe(true);
    expect(status).toBe(1);
  }, 180_000);

  it("on the twin-rule build, flags a level-2 target and not a level-1 one the account refuses", async () => {
    const atRisk = await deploy("AgentScanTwinRuleAccount");
    const refused = await deploy("AgentScanTwinRuleAccount");
    const factory = await deploy("AgentScanFactory");
    const block = await provider.getBlockNumber();
    await (await factory.announce(await atRisk.getAddress(), [AGENT], [SIGNER_TYPE_AGENT])).wait();
    await (await factory.announce(await refused.getAddress(), [AGENT], [SIGNER_TYPE_AGENT])).wait();
    for (const [account, level] of [
      [atRisk, 2],
      [refused, 1],
    ] as const) {
      await (await account.addSigner(AGENT, SIGNER_TYPE_AGENT)).wait();
      await (await account.setAgentPermission(AGENT, PERMISSION)).wait();
      await (await account.setAgentSelector(AGENT, OPAQUE, true)).wait();
      await (await account.setAgentTarget(AGENT, ROUTER, level)).wait();
    }

    const { status, stdout, report } = scan(await factory.getAddress(), block);
    expect(stdout).toContain("twin-rule");
    expect(report.findings).toHaveLength(2);
    const byVault = new Map(report.findings.map((f) => [f.vault.toLowerCase(), f]));

    const risky = byVault.get((await atRisk.getAddress()).toLowerCase())!;
    expect(risky.lvt01Open).toBe(false);
    expect(risky.targetLevels[ROUTER] ?? risky.targetLevels[ROUTER.toLowerCase()]).toBe(2);
    expect(risky.targetsAnOpaqueCallCouldReach.map((t) => t.toLowerCase())).toEqual([ROUTER]);
    expect(risky.meetsFullPrecondition).toBe(true);

    // Level 1 allows only calls the account can account for, and on THIS build the rule holds at
    // the propose door and the approval door alike, so the opaque call cannot run. It is
    // reported, because the selector is still sitting there, but not as a vault whose funds an
    // opaque call can reach.
    const safe = byVault.get((await refused.getAddress()).toLowerCase())!;
    expect(safe.targetsWithoutAccountWideLimit.map((t) => t.toLowerCase())).toEqual([ROUTER]);
    expect(safe.targetsAnOpaqueCallCouldReach).toEqual([]);
    expect(safe.meetsFullPrecondition).toBe(false);
    expect(status).toBe(1); // one of the two does meet it
  }, 180_000);

  it("the LVT-08/LVT-11 shapes: transferFrom is a finding everywhere, reachable only off the fixed rule", async () => {
    // transferFrom sits in the scanner's ACCOUNTABLE map, which is why its first rule skipped
    // agents holding nothing else — Autha O-12's note that the scanner missed LVT-08's shapes.
    // On a deployed twin-rule build the LVT-11 rule holds (transferFrom is out of the level-1
    // set entirely), so a level-1 grant of it is a latent misconfiguration, not reachable
    // exposure; level 2 is the explicit opt-in and reachable as ever.
    const TRANSFER_FROM = "0x23b872dd";
    const account = await deploy("AgentScanTwinRuleAccount");
    const factory = await deploy("AgentScanFactory");
    const block = await provider.getBlockNumber();
    await (await factory.announce(await account.getAddress(), [AGENT], [SIGNER_TYPE_AGENT])).wait();
    await (await account.addSigner(AGENT, SIGNER_TYPE_AGENT)).wait();
    await (await account.setAgentPermission(AGENT, PERMISSION)).wait();
    await (await account.setAgentSelector(AGENT, TRANSFER_FROM, true)).wait();
    await (await account.setAgentTarget(AGENT, ROUTER, 1)).wait();

    const latent = scan(await factory.getAddress(), block);
    expect(latent.report.findings).toHaveLength(1);
    expect(latent.report.findings[0]!.opaqueSelectors).toEqual([]);
    expect(latent.report.findings[0]!.holdsTransferFrom).toBe(true);
    expect(latent.report.findings[0]!.targetsAnOpaqueCallCouldReach).toEqual([]);
    expect(latent.report.findings[0]!.meetsFullPrecondition).toBe(false);
    expect(latent.status).toBe(0);

    // Raised to level 2, the same grant is the reviewed opt-in, and reachable.
    await (await account.setAgentTarget(AGENT, ROUTER, 2)).wait();
    const risky = scan(await factory.getAddress(), block);
    expect(risky.report.findings[0]!.targetsAnOpaqueCallCouldReach.map((t) => t.toLowerCase())).toEqual([ROUTER.toLowerCase()]);
    expect(risky.report.findings[0]!.meetsFullPrecondition).toBe(true);
    expect(risky.status).toBe(1);
  }, 180_000);

  it("an account-wide asset limit does NOT take the target out of reach on an open build", async () => {
    // Autha O-12, the other half: a limit measures outflow during the batch, so an opaque
    // allowance on the limited token measures zero and the spender drains later (LVT-H7). The
    // first version of this test asserted the opposite and was the rule's blind spot.
    const legacy = await deploy("AgentScanLegacyAccount");
    const factory = await deploy("AgentScanFactory");
    const block = await provider.getBlockNumber();
    await (await factory.announce(await legacy.getAddress(), [AGENT], [SIGNER_TYPE_AGENT])).wait();
    await (await legacy.addSigner(AGENT, SIGNER_TYPE_AGENT)).wait();
    await (await legacy.setAgentPermission(AGENT, PERMISSION)).wait();
    await (await legacy.setAgentSelector(AGENT, OPAQUE, true)).wait();
    await (await legacy.setAgentTarget(AGENT, ROUTER, true)).wait();
    await (await legacy.setAssetLimit(ROUTER, 1n, 1n)).wait();

    const { status, report } = scan(await factory.getAddress(), block);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]!.targetsWithoutAccountWideLimit).toEqual([]);
    expect(report.findings[0]!.targetsAnOpaqueCallCouldReach.map((t) => t.toLowerCase())).toEqual([ROUTER]);
    expect(report.findings[0]!.meetsFullPrecondition).toBe(true);
    expect(status).toBe(1);
  }, 180_000);

  it("stops with exit 2 rather than reporting a clean scan it could not perform", async () => {
    // An account that answers neither view: a clean exit has to mean the chain was read.
    const factory = await deploy("AgentScanFactory");
    const block = await provider.getBlockNumber();
    await (await factory.announce(await factory.getAddress(), [AGENT], [SIGNER_TYPE_AGENT])).wait();
    const recordPath = path.join(dir, "bad-record.json");
    writeFileSync(recordPath, JSON.stringify({ chainId: 31337, deployBlock: block, contracts: { factory: { address: await factory.getAddress() } } }));
    let status = 0;
    let stderr = "";
    try {
      execFileSync("node", ["scripts/audit-agent-selectors.mjs"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, LITHO_RPC_URL: node.url, DEPLOYMENT_RECORD: recordPath },
      });
    } catch (error) {
      const e = error as { status: number; stderr: string };
      status = e.status;
      stderr = e.stderr ?? "";
    }
    expect(status).toBe(2);
    expect(stderr).toContain("scan did not complete");
  }, 180_000);

  it("scans every factory the chain carries, not just the newest record", async () => {
    // Chain 9005 carries two factories: v1.0.1's, which created the vault that is live today, and
    // v1.2.0's, which is current. The vault is reachable only through the superseded one, so a
    // scan that read the newest record alone would walk a factory that has created nothing and
    // report the chain clean -- the same mistake as verifying one deployment and printing PASS
    // for another.
    const account = await deploy("AgentScanLegacyAccount");
    const address = await account.getAddress();
    const superseded = await deploy("AgentScanFactory");
    const supersededBlock = await provider.getBlockNumber();
    await (await superseded.announce(address, [AGENT], [SIGNER_TYPE_AGENT])).wait();
    await (await account.addSigner(AGENT, SIGNER_TYPE_AGENT)).wait();
    await (await account.setAgentPermission(AGENT, PERMISSION)).wait();
    await (await account.setAgentSelector(AGENT, OPAQUE, true)).wait();
    await (await account.setAgentTarget(AGENT, ROUTER, true)).wait();

    // The current factory, deployed after it, has created nothing.
    const current = await deploy("AgentScanFactory");
    const currentBlock = await provider.getBlockNumber();

    // Negative control: the newest record on its own sees no vault and exits clean.
    const newest = scanAll([{ factory: await current.getAddress(), deployBlock: currentBlock }]);
    expect(newest.report.vaultsCreated).toBe(0);
    expect(newest.report.findings).toEqual([]);
    expect(newest.status).toBe(0);

    // Both records: the superseded factory's vault is read, and it meets the precondition.
    const both = scanAll([
      { factory: await superseded.getAddress(), deployBlock: supersededBlock },
      { factory: await current.getAddress(), deployBlock: currentBlock },
    ]);
    expect(both.report.factories).toHaveLength(2);
    // By address, not by position. This read the array positionally and expected [1, 0], which
    // holds only while the superseded factory sorts first -- and the sort key is the deploy block,
    // which ties when a chain under load mines both factories into one block. On a tie the order
    // fell through to readdir, the two flipped, and the test failed having found exactly what it
    // was looking for. The scan now breaks ties by address; this no longer depends on it either.
    const created = new Map(both.report.factories.map((f) => [f.factory.toLowerCase(), f.vaultsCreated]));
    expect(created.get((await superseded.getAddress()).toLowerCase())).toBe(1);
    expect(created.get((await current.getAddress()).toLowerCase())).toBe(0);
    expect(both.report.findings).toHaveLength(1);
    expect(both.report.findings[0]!.vault.toLowerCase()).toBe(address.toLowerCase());
    expect(both.report.findings[0]!.meetsFullPrecondition).toBe(true);
    expect(both.status).toBe(1);
  }, 180_000);

  it("collects every log when the span is walked one block at a time", async () => {
    // The narrowing itself is covered in log-range.test.ts, against a node that refuses wide
    // spans. This is the other half: the real scanner, reading a chain a block at a time, still
    // sees the selector and the target it would otherwise report as absent.
    const account = await deploy("AgentScanLegacyAccount");
    const address = await account.getAddress();
    const factory = await deploy("AgentScanFactory");
    const block = await provider.getBlockNumber();
    await (await factory.announce(address, [AGENT], [SIGNER_TYPE_AGENT])).wait();
    await (await account.addSigner(AGENT, SIGNER_TYPE_AGENT)).wait();
    await (await account.setAgentPermission(AGENT, PERMISSION)).wait();
    await (await account.setAgentSelector(AGENT, OPAQUE, true)).wait();
    await (await account.setAgentTarget(AGENT, ROUTER, true)).wait();

    const { status, report } = scan(await factory.getAddress(), block, { LOG_CHUNK: "1" });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]!.opaqueSelectors).toEqual([OPAQUE]);
    expect(report.findings[0]!.allowedTargets.map((t) => t.toLowerCase())).toEqual([ROUTER]);
    expect(report.findings[0]!.meetsFullPrecondition).toBe(true);
    expect(status).toBe(1);
  }, 180_000);

  it("refuses to scan a chain the deployment record is not for", async () => {
    const recordPath = path.join(dir, "wrong-chain.json");
    writeFileSync(recordPath, JSON.stringify({ chainId: 9005, deployBlock: 0, contracts: { factory: { address: ZeroAddress } } }));
    let status = 0;
    let stderr = "";
    try {
      execFileSync("node", ["scripts/audit-agent-selectors.mjs"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, LITHO_RPC_URL: node.url, DEPLOYMENT_RECORD: recordPath },
      });
    } catch (error) {
      const e = error as { status: number; stderr: string };
      status = e.status;
      stderr = e.stderr ?? "";
    }
    expect(status).toBe(2);
    expect(stderr).toContain("deployment record wrong-chain.json is chain 9005");
  }, 180_000);
});
