import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ethers, network } from "hardhat";

// Deploys the shared guards, the account implementation, the factory and the read-only lens, then
// writes a deployment record.
// Mainnet (chain 9005) additionally requires CONFIRM_MAINNET=YES so it cannot happen by accident.
async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId === 9005n && process.env.CONFIRM_MAINNET !== "YES") {
    throw new Error("Refusing Lithosphere Mainnet deployment without CONFIRM_MAINNET=YES");
  }
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer account configured (set DEPLOYER_PRIVATE_KEY)");

  const deploy = async (name: string, args: unknown[] = []) => {
    const contract = await (await ethers.getContractFactory(name, deployer)).deploy(...args);
    const receipt = await contract.deploymentTransaction()!.wait();
    const address = await contract.getAddress();
    console.log(`${name} ${address} (tx ${receipt!.hash})`);
    return { address, tx: receipt!.hash, block: receipt!.blockNumber };
  };

  const freezeGuard = await deploy("FreezeGuard");
  const aiGuard = await deploy("AITransactionGuard", [freezeGuard.address]);
  const recoveryGuard = await deploy("RecoveryGuard");
  const spendOracle = await deploy("SpendOracle");
  const signatureOracle = await deploy("SignatureOracle");
  const implementation = await deploy("LithoVaultAccount", [
    aiGuard.address,
    recoveryGuard.address,
    spendOracle.address,
    signatureOracle.address,
  ]);
  const registry = await deploy("VaultImplementationRegistry", [await (await ethers.getSigners())[0]!.getAddress()]);
  const factory = await deploy("LithoVaultFactory", [implementation.address, registry.address]);
  const lens = await deploy("LithoVaultLens");

  const record = {
    network: network.name,
    chainId: Number(chainId),
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    contracts: { freezeGuard, aiGuard, recoveryGuard, spendOracle, implementation, factory, lens },
  };
  const dir = path.join(__dirname, "..", "deployments");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${network.name}-${chainId}${chainId === 31337n ? ".local" : ""}.json`);
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`Deployment record written to ${file}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
