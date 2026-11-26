// bin/inventory.ts is the first step of a migration: it is where the list of vaults to move comes
// from. The app cannot supply that list -- it shows the vaults you signed for or imported, which on
// chain 9005 is three of the six that exist -- so if this tool is wrong, funds get left behind
// without anyone noticing.
//
// The chain it has to cope with is the awkward one: two factories, and every live vault created by
// the SUPERSEDED one. A tool that read the newest deployment record would find an empty chain and
// report it cheerfully.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HDNodeWallet, JsonRpcProvider, id, parseEther } from "ethers";
import { LithoVault, SignerType, VaultFactory, adminCalls, proposalIdFromReceipt } from "@litho-vault/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEV_MNEMONIC, REPO_ROOT, deploySystem, startLocalNode, writeRecord, type DeploymentRecord, type LocalNode, type NetworkTarget } from "../src";

let node: LocalNode;
let provider: JsonRpcProvider;
let target: NetworkTarget;
/** The superseded deployment: every vault below is created from this one. */
let first: DeploymentRecord;
/** The current deployment, which has created nothing -- chain 9005's shape today. */
let second: DeploymentRecord;
let dir: string;

const dev = (i: number) => HDNodeWallet.fromPhrase(DEV_MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(provider);

interface Report {
  chainId: number;
  headBlock: number;
  totalWei: string;
  factories: { factory: string; record: string; deployBlock: number }[];
  vaults: {
    address: string;
    litho: string;
    factory: string;
    balance: string;
    balanceWei: string;
    threshold: number;
    humans: number;
    agents: number;
    signers: { address: string; type: string }[];
    frozen: boolean;
    targetAllowlistEnabled: boolean;
    limitedAssets: string[];
  }[];
  unreadable: { address: string; why: string }[];
}

/** Runs the tool exactly as an operator would, over a deployments directory of its own. */
function inventory(records: string[]) {
  const dirOfRun = mkdtempSync(path.join(tmpdir(), "litho-inv-records-"));
  for (const r of records) {
    const name = path.basename(r);
    // copyFileSync, not `cp`: Windows has no cp, and execFileSync does not
    // go through a shell that could provide one.
    copyFileSync(r, path.join(dirOfRun, name));
  }
  const out = path.join(dirOfRun, "inventory.json");
  const stdout = execFileSync("npx", ["tsx", "bin/inventory.ts"], {
    shell: process.platform === "win32",
    cwd: path.join(REPO_ROOT, "packages/launch"),
    encoding: "utf8",
    env: { ...process.env, NETWORK: "local", RPC_URL: node.url, CHAIN_ID: "31337", DEPLOYMENTS_DIR: dirOfRun, OUT: out },
  });
  return { stdout, report: JSON.parse(readFileSync(out, "utf8")) as Report };
}

async function createVault(record: DeploymentRecord, signers: HDNodeWallet[], threshold: number, salt: string) {
  const factory = new VaultFactory(record.contracts.factory.address, provider, signers[0]!);
  const receipt = await (
    await factory.create({ signers: signers.map((s) => ({ address: s.address, type: SignerType.KEY })), threshold, minHumanApprovals: 1, salt: id(salt) })
  ).wait();
  return VaultFactory.createdFromReceipt(receipt).account;
}

beforeAll(async () => {
  node = await startLocalNode(8551);
  provider = new JsonRpcProvider(node.url, undefined, { staticNetwork: true, cacheTimeout: -1 });
  target = { label: "local", rpcUrl: node.url, chainId: 31337, local: true };
  dir = mkdtempSync(path.join(tmpdir(), "litho-inventory-"));

  first = await deploySystem(target, provider, dev(0));
  await writeRecord(target, first, path.join(dir, "local-31337.json"));

  second = await deploySystem(target, provider, dev(0));
  await writeRecord(target, second, path.join(dir, "local-31337-v2.0.0.json"));
}, 240_000);

afterAll(() => {
  provider?.destroy();
  node?.stop();
});

describe("the vault inventory", () => {
  it("finds every vault across both factories, with its live state", async () => {
    const a = await createVault(first, [dev(1), dev(2), dev(3)], 2, "inv-a");
    const b = await createVault(first, [dev(1), dev(4)], 1, "inv-b");
    await (await dev(0).sendTransaction({ to: a, value: parseEther("3") })).wait();
    await (await dev(0).sendTransaction({ to: b, value: parseEther("1.5") })).wait();

    const { stdout, report } = inventory([path.join(dir, "local-31337.json"), path.join(dir, "local-31337-v2.0.0.json")]);

    expect(report.factories).toHaveLength(2);
    expect(report.vaults).toHaveLength(2);
    expect(report.unreadable).toEqual([]);

    // Sorted by balance, so the biggest holding is the first thing an operator reads.
    const [big, small] = report.vaults;
    expect(big!.address).toBe(a);
    expect(big!.balance).toBe("3.0");
    expect(big!.threshold).toBe(2);
    expect(big!.humans).toBe(3);
    expect(big!.agents).toBe(0);
    expect(big!.frozen).toBe(false);
    expect(small!.address).toBe(b);
    expect(small!.balance).toBe("1.5");
    expect(small!.threshold).toBe(1);

    // Both were created by the superseded factory, and the tool says which one each came from.
    expect(big!.factory).toBe(first.contracts.factory.address);
    expect(small!.factory).toBe(first.contracts.factory.address);

    expect(report.totalWei).toBe(parseEther("4.5").toString());
    expect(big!.litho.startsWith("litho1")).toBe(true); // the form the app shows
    expect(stdout).toContain("2 vault(s), 4.5 LITHO in total");
  }, 240_000);

  it("reads live state, not how the vault was created", async () => {
    // A vault's signers and threshold change after creation. Reading the AccountCreated event --
    // the cheap way to build this list -- would describe a vault that no longer exists.
    const address = await createVault(first, [dev(1), dev(2)], 1, "inv-live");
    const vault = new LithoVault(address, { provider });
    const calls = [adminCalls(address).addSigner(dev(5).address, SignerType.KEY, 2)];
    const pid = proposalIdFromReceipt(await (await vault.withSigner(dev(1)).propose(calls)).wait());
    await (await vault.withSigner(dev(1)).execute(pid)).wait();

    const { report } = inventory([path.join(dir, "local-31337.json"), path.join(dir, "local-31337-v2.0.0.json")]);
    const row = report.vaults.find((v) => v.address === address)!;
    expect(row.humans).toBe(3); // two at creation, three now
    expect(row.threshold).toBe(2); // one at creation, two now
    expect(row.signers.map((s) => s.address)).toContain(dev(5).address);
  }, 240_000);

  it("finds nothing when only the newest record is read, which is why it reads them all", () => {
    // The negative control, and the reason this tool exists: chain 9005's current factory has
    // created no vaults, so a migration planned from the newest record alone would move nothing
    // and look like it had succeeded.
    const { report } = inventory([path.join(dir, "local-31337-v2.0.0.json")]);
    expect(report.factories).toHaveLength(1);
    expect(report.vaults).toEqual([]);
  }, 240_000);
});
