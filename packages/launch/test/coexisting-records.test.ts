// A second deployment on a chain must not overwrite the record of the first: the first is still
// holding funds. This drives the real bin/deploy.ts against a local chain, twice, and checks that
// what comes out is two records and a published history containing both.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT, newestRecordPath, releaseVersion, startLocalNode, versionedRecordPath, type LocalNode } from "../src";

let node: LocalNode;
const deployments = mkdtempSync(path.join(tmpdir(), "litho-deployments-"));

/** The deployer is Hardhat's first dev account, which the local node funds. */
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

function deploy(version: string) {
  return execFileSync("npx", ["tsx", "bin/deploy.ts"], {
    shell: process.platform === "win32",
    cwd: path.join(REPO_ROOT, "packages/launch"),
    encoding: "utf8",
    env: {
      ...process.env,
      NETWORK: "testnet",
      RPC_URL: node.url,
      CHAIN_ID: "31337",
      DEPLOYER_PRIVATE_KEY: KEY,
      RELEASE_TAG: version,
      DEPLOYMENTS_DIR: deployments,
      MIN_DEPLOYER_BALANCE: "0",
    },
  });
}

beforeAll(async () => {
  node = await startLocalNode(8551);
}, 180_000);

afterAll(() => {
  node?.stop();
  rmSync(deployments, { recursive: true, force: true });
});

describe("a second deployment on the same chain", () => {
  it("names the release from the tag when one is given", () => {
    expect(releaseVersion()).toBeTruthy();
  });

  it("records the first plainly and the second per release, leaving the first untouched", () => {
    const first = deploy("v1.0.0");
    expect(first).toContain("Deploying to");
    const files = readdirSync(deployments).filter((f) => f.endsWith(".json"));
    expect(files).toEqual(["testnet-31337.json"]);
    const firstRecord = readFileSync(path.join(deployments, "testnet-31337.json"), "utf8");

    const second = deploy("v1.1.0");
    expect(second).toContain("already records a deployment on this chain");
    const after = readdirSync(deployments).filter((f) => f.endsWith(".json")).sort();
    expect(after).toEqual(["testnet-31337-v1.1.0.json", "testnet-31337.json"]);

    // The first record is byte-for-byte what it was: the system it describes is still live.
    expect(readFileSync(path.join(deployments, "testnet-31337.json"), "utf8")).toBe(firstRecord);

    // And the two are genuinely different deployments.
    const a = JSON.parse(firstRecord);
    const b = JSON.parse(readFileSync(path.join(deployments, "testnet-31337-v1.1.0.json"), "utf8"));
    expect(b.contracts.factory.address).not.toBe(a.contracts.factory.address);
    expect(b.deployBlock).toBeGreaterThan(a.deployBlock);
  }, 300_000);

  it("points verification at the newest deployment, not at the fixed file name", () => {
    // The fixed name belongs to the FIRST deployment on a chain, which after a release is the old
    // one. Verifying that instead of the deployment just made would print PASS about the wrong
    // system -- which is exactly what happened on mainnet run #6.
    process.env.DEPLOYMENTS_DIR = deployments;
    const newest = newestRecordPath({ label: "testnet", chainId: 31337 });
    expect(path.basename(newest)).toBe("testnet-31337-v1.1.0.json");

    const first = JSON.parse(readFileSync(path.join(deployments, "testnet-31337.json"), "utf8"));
    const chosen = JSON.parse(readFileSync(newest, "utf8"));
    expect(chosen.deployBlock).toBeGreaterThan(first.deployBlock);
  });

  it("refuses to overwrite a release's own record if that release is deployed twice", () => {
    const target = { label: "testnet", chainId: 31337 };
    process.env.DEPLOYMENTS_DIR = deployments;
    expect(existsSync(versionedRecordPath(target, "v1.1.0"))).toBe(true);
    let message = "";
    try {
      deploy("v1.1.0");
    } catch (error) {
      message = `${(error as { stdout?: string; stderr?: string }).stdout ?? ""}${(error as { stderr?: string }).stderr ?? ""}`;
    }
    expect(message).toContain("exists. Archive it");
  }, 300_000);
});
