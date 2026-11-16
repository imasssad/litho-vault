import { describe, expect, it } from "vitest";
import { isKnownFactory, knownDeployments } from "../src";
import { PUBLISHED_DEPLOYMENTS, PUBLISHED_DEPLOYMENT_HISTORY } from "../src/generated/deployments";
import { byChain, renderSdkModule } from "../../launch/src/publish";
import type { DeploymentRecord } from "../../launch/src";

/**
 * A chain carries more than one deployment while a migration is under way: the contracts have no
 * upgrade path, so a new version is a new factory and existing vaults stay with the one that made
 * them (MIGRATION_PLAN.md). These cover the part that can quietly go wrong — the old deployment
 * disappearing, which would make every vault created by it look like it came from somewhere
 * unknown, and would take it out of the indexer's sight.
 */
const record = (chainId: number, deployBlock: number, suffix: string): DeploymentRecord =>
  ({
    schema: 1,
    network: "mainnet",
    chainId,
    deployer: `0x${"d".repeat(40)}`,
    deployedAt: "2026-01-01T00:00:00Z",
    gitCommit: null,
    standard: "LEP100-15",
    build: { compiler: "0.8.36", settings: {}, buildInfoId: "x", sourcesSha256: "y", sourceCount: 1 },
    deployBlock,
    contracts: Object.fromEntries(
      ["freezeGuard", "aiGuard", "recoveryGuard", "spendOracle", "implementation", "factory", "lens"].map((k) => [
        k,
        { address: `0x${suffix.repeat(40).slice(0, 40)}`, transactionHash: "0x", codeHash: "0x" },
      ]),
    ),
  }) as unknown as DeploymentRecord;

describe("a chain can carry more than one deployment", () => {
  it("orders them newest first by the block the factory was deployed in, not by file name", () => {
    const older = record(9005, 100, "a");
    const newer = record(9005, 900, "b");
    const chains = byChain([older, newer]);
    expect(chains.get(9005)!.map((r) => r.deployBlock)).toEqual([900, 100]);
  });

  it("publishes the newest as current and keeps every one in the history", () => {
    const module = renderSdkModule([record(9005, 100, "a"), record(9005, 900, "b")]);
    // The current entry is the newer factory: that is what a new vault is created from.
    expect(module).toContain("PUBLISHED_DEPLOYMENTS");
    const current = module.slice(module.indexOf("PUBLISHED_DEPLOYMENTS"), module.indexOf("PUBLISHED_DEPLOYMENT_HISTORY"));
    expect(current).toContain("deployBlock: 900");
    expect(current).not.toContain("deployBlock: 100");
    // The history carries both, so the older factory is still one of ours.
    const history = module.slice(module.indexOf("PUBLISHED_DEPLOYMENT_HISTORY"));
    expect(history).toContain("deployBlock: 900");
    expect(history).toContain("deployBlock: 100");
  });

  it("the shipped history contains the current deployment, so nothing is published only as current", () => {
    for (const [chainId, current] of Object.entries(PUBLISHED_DEPLOYMENTS)) {
      const history = PUBLISHED_DEPLOYMENT_HISTORY[Number(chainId)] ?? [];
      expect(history.map((d) => d.factory)).toContain(current.factory);
    }
  });

  it("recognises every published factory on a chain, not only the current one", () => {
    const chainId = 9005;
    for (const deployment of knownDeployments(chainId)) {
      expect(isKnownFactory(chainId, deployment.factory)).toBe(true);
      expect(isKnownFactory(chainId, deployment.factory.toLowerCase())).toBe(true);
    }
    expect(isKnownFactory(chainId, `0x${"f".repeat(40)}`)).toBe(false);
  });

  it("knows nothing about a chain with no published deployment", () => {
    expect(knownDeployments(1)).toEqual([]);
    expect(isKnownFactory(1, `0x${"a".repeat(40)}`)).toBe(false);
  });
});
