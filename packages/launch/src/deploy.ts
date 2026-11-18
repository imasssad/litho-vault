import { readFileSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Contract, ContractFactory, getAddress, type Provider, type Signer } from "ethers";
import { REPO_ROOT, SYSTEM_CONTRACTS, buildFingerprint, codeHash, loadArtifact, type SystemContract } from "./artifacts";
import type { NetworkTarget } from "./network";

export interface DeployedContract {
  name: string;
  address: string;
  tx: string;
  block: number;
  /** keccak256 of the runtime code read back from the chain after deployment. */
  codeHash: string;
  constructorArgs: string[];
}

export interface DeploymentRecord {
  schema: 1;
  network: string;
  chainId: number;
  deployer: string;
  deployedAt: string;
  gitCommit: string | null;
  standard: "LEP100-15";
  build: ReturnType<typeof buildFingerprint>;
  contracts: Record<SystemContract, DeployedContract>;
  /** The factory's deployment block; history scans start here. */
  deployBlock: number;
}

export function deploymentsDir() {
  // Overridable so a test can drive the real deploy script without writing into the repository's
  // own records, which describe systems that are live.
  return process.env.DEPLOYMENTS_DIR ?? path.join(REPO_ROOT, "deployments");
}

export function recordPath(target: Pick<NetworkTarget, "label" | "chainId">) {
  return path.join(deploymentsDir(), `${target.label}-${target.chainId}.json`);
}

/**
 * Where a second (or third) deployment on the same chain is recorded.
 *
 * A chain holds more than one deployment for as long as a migration takes: the system contracts
 * have no upgrade path, so a new version is a new factory, and MIGRATION_PLAN.md says to keep the
 * old factory listed because existing vaults go on using it until their signers move. Records are
 * therefore per deployment, not per chain, and every one of them is published — a vault created by
 * last year's factory is still a vault this app knows.
 *
 * The first deployment on a chain keeps the plain `<label>-<chainId>.json` name, so nothing that
 * already points at it has to change.
 */
export function versionedRecordPath(target: Pick<NetworkTarget, "label" | "chainId">, version: string) {
  const safe = version.trim().replace(/[^A-Za-z0-9._-]/g, "-");
  if (!safe) throw new Error("A versioned deployment record needs a version");
  return path.join(deploymentsDir(), `${target.label}-${target.chainId}-${safe}.json`);
}

/**
 * The newest deployment record for a chain, or the canonical one when there is only the first.
 *
 * Since a chain can carry several deployments, the file a step wants is rarely the fixed
 * `<label>-<chainId>.json`: that name belongs to the *first* deployment on the chain, which after a
 * release is the old one. Verifying or publishing the deployment that was just made means the
 * newest record, chosen by the block its factory went in, not by the file name.
 */
export function newestRecordPath(target: Pick<NetworkTarget, "label" | "chainId">): string {
  const dir = deploymentsDir();
  const prefix = `${target.label}-${target.chainId}`;
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((f) => f === `${prefix}.json` || f.startsWith(`${prefix}-`));
  } catch {
    return recordPath(target);
  }
  const candidates = names
    .filter((f) => f.endsWith(".json"))
    .map((f) => path.join(dir, f))
    .map((file) => {
      try {
        return { file, deployBlock: Number(JSON.parse(readFileSync(file, "utf8")).deployBlock ?? -1) };
      } catch {
        return { file, deployBlock: -1 };
      }
    })
    .sort((a, b) => b.deployBlock - a.deployBlock);
  return candidates[0]?.file ?? recordPath(target);
}

/** The release this deployment is, for naming its record: the tag in CI, else the commit. */
export function releaseVersion(): string {
  const fromEnv = process.env.RELEASE_TAG || process.env.GITHUB_REF_NAME;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  return gitCommit()?.slice(0, 12) ?? new Date().toISOString().slice(0, 10);
}

export function gitCommit(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

/**
 * Deploys the AI guard, the recovery guard, the account implementation (wired to both guards),
 * the factory (pointing at the implementation) and the lens. Each contract's runtime code is
 * read back and hashed into the record.
 */
/**
 * Guards that hold PER-VAULT STATE, and must therefore be carried from release to release.
 *
 * The AI, recovery and freeze settings of every vault live in these contracts, keyed by account,
 * and the guard addresses are `immutable` in the implementation. So a release that deploys fresh
 * ones points every upgraded vault at contracts that have never heard of it: the AI gate reads back
 * OFF and the emergency freeze reads back DISABLED, silently, on an upgrade whose proposal said
 * only "take a new contract version".
 *
 * Reusing them is what makes an ordinary upgrade safe. A release that genuinely has to replace one
 * sets REDEPLOY_GUARDS=1 and must then re-apply every vault's settings on the new guard -- see
 * docs/UPGRADEABLE_PROXY_DESIGN.md. The stateless helpers (SpendOracle, SignatureOracle) are not
 * listed: they hold nothing, so replacing them loses nothing, and LVT-01 was a SpendOracle fix.
 *
 * Proven by packages/contracts/test/17.upgrade-guard-state.test.ts.
 */
export const STATEFUL_GUARDS: SystemContract[] = ["freezeGuard", "aiGuard", "recoveryGuard"];

export interface DeployOptions {
  /** Already-deployed contracts to adopt instead of deploying, keyed as in SYSTEM_CONTRACTS. */
  reuse?: Partial<Record<SystemContract, DeployedContract>>;
}

export async function deploySystem(target: NetworkTarget, provider: Provider, deployer: Signer, log: (m: string) => void = () => {}, options: DeployOptions = {}): Promise<DeploymentRecord> {
  const deployed = {} as Record<SystemContract, DeployedContract>;
  const deploy = async (key: SystemContract, args: string[] = []) => {
    const { name, source } = SYSTEM_CONTRACTS[key];
    // Adopt a previous release's contract when asked to, so per-vault state stays reachable.
    const kept = options.reuse?.[key];
    if (kept) {
      const keptCode = await provider.getCode(kept.address);
      if (keptCode === "0x") throw new Error(`${name} reuse failed: no code at ${kept.address}`);
      if (codeHash(keptCode) !== kept.codeHash) {
        throw new Error(`${name} reuse failed: code at ${kept.address} does not match the recorded hash`);
      }
      deployed[key] = kept;
      log(`${name.padEnd(20)} ${kept.address}  reused from an earlier release`);
      return kept.address;
    }
    const artifact = loadArtifact(source, name);
    const contract = await new ContractFactory(artifact.abi as never, artifact.bytecode, deployer).deploy(...args);
    const receipt = await contract.deploymentTransaction()!.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${name} deployment failed`);
    const address = getAddress(await contract.getAddress());
    const code = await provider.getCode(address);
    if (code === "0x") throw new Error(`${name} has no code at ${address}`);
    deployed[key] = { name, address, tx: receipt.hash, block: receipt.blockNumber, codeHash: codeHash(code), constructorArgs: args };
    log(`${name.padEnd(20)} ${address}  tx ${receipt.hash}`);
    return address;
  };
  const freezeGuard = await deploy("freezeGuard");
  const aiGuard = await deploy("aiGuard", [freezeGuard]);
  const recoveryGuard = await deploy("recoveryGuard");
  const spendOracle = await deploy("spendOracle");
  const signatureOracle = await deploy("signatureOracle");
  const implementation = await deploy("implementation", [aiGuard, recoveryGuard, spendOracle, signatureOracle]);

  // The registry's publisher is the deployer. It can only ever append, and a vault's signers can
  // repoint or clear it, so this key cannot upgrade, block or reach any vault (see the registry's
  // own doc comment and docs/UPGRADEABLE_PROXY_DESIGN.md §4).
  const deployerAddress = getAddress(await deployer.getAddress());
  const registry = await deploy("registry", [deployerAddress]);

  // Publish this release's implementation, or no vault pinned to the registry could ever take it.
  const registryAbi = loadArtifact(SYSTEM_CONTRACTS.registry.source, SYSTEM_CONTRACTS.registry.name).abi;
  const publishTx = await new Contract(registry, registryAbi as never, deployer).publish!(implementation, releaseVersion());
  const publishReceipt = await publishTx.wait();
  if (!publishReceipt || publishReceipt.status !== 1) throw new Error("Publishing the implementation failed");
  log(`registry.publish      ${implementation}  tx ${publishReceipt.hash}`);

  await deploy("factory", [implementation, registry]);
  await deploy("lens");
  return {
    schema: 1,
    network: target.label,
    chainId: target.chainId,
    deployer: getAddress(await deployer.getAddress()),
    deployedAt: new Date().toISOString(),
    gitCommit: gitCommit(),
    standard: "LEP100-15",
    build: buildFingerprint(SYSTEM_CONTRACTS.implementation.source, SYSTEM_CONTRACTS.implementation.name),
    contracts: deployed,
    deployBlock: deployed.factory.block,
  };
}

export async function writeRecord(target: NetworkTarget, record: DeploymentRecord, file = recordPath(target)) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}
