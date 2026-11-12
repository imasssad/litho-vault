import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ContractFactory, getAddress, type Provider, type Signer } from "ethers";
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
  return path.join(REPO_ROOT, "deployments");
}

export function recordPath(target: Pick<NetworkTarget, "label" | "chainId">) {
  return path.join(deploymentsDir(), `${target.label}-${target.chainId}.json`);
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
export async function deploySystem(target: NetworkTarget, provider: Provider, deployer: Signer, log: (m: string) => void = () => {}): Promise<DeploymentRecord> {
  const deployed = {} as Record<SystemContract, DeployedContract>;
  const deploy = async (key: SystemContract, args: string[] = []) => {
    const { name, source } = SYSTEM_CONTRACTS[key];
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
  const implementation = await deploy("implementation", [aiGuard, recoveryGuard, spendOracle]);
  await deploy("factory", [implementation]);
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
