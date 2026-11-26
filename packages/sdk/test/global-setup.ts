import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Contract, ContractFactory, JsonRpcProvider, Wallet } from "ethers";
import type { TestProject } from "vitest/node";

const here = path.dirname(fileURLToPath(import.meta.url));
const contractsDir = path.resolve(here, "../../contracts");
export const PORT = 8546;
export const MNEMONIC = "test test test test test test test test test test test junk";

function artifact(file: string) {
  const json = JSON.parse(readFileSync(path.join(contractsDir, "artifacts/contracts", file), "utf8"));
  return { abi: json.abi, bytecode: json.bytecode as string };
}

let node: ChildProcess | undefined;

async function waitForNode(url: string, timeoutMs = 60_000) {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() - start > timeoutMs) throw new Error("Hardhat node did not start");
    await new Promise((r) => setTimeout(r, 250));
  }
}

export default async function setup(project: TestProject) {
  const url = `http://127.0.0.1:${PORT}`;
  // `shell` on Windows: npx is npx.cmd, and since the CVE-2024-27980 fix Node
  // refuses to spawn a .cmd without a shell. Every argument below is a literal,
  // so concatenation by the shell carries nothing a caller could influence.
  node = spawn("npx", ["hardhat", "node", "--port", String(PORT)], { shell: process.platform === "win32", cwd: contractsDir, stdio: "ignore" });
  await waitForNode(url);

  const provider = new JsonRpcProvider(url, undefined, { staticNetwork: true, batchMaxCount: 1 });
  const deployer = Wallet.fromPhrase(MNEMONIC).connect(provider);
  let nonce = await provider.getTransactionCount(deployer.address);
  const deploy = async (file: string, args: unknown[] = []) => {
    const { abi, bytecode } = artifact(file);
    const contract = await new ContractFactory(abi, bytecode, deployer).deploy(...args, { nonce: nonce++ });
    await contract.waitForDeployment();
    return contract.getAddress();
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
  // Vaults are created pinned to the registry, as in production, so this release's implementation
  // has to be published or nothing could be created against it.
  const registry = await deploy("proxy/VaultImplementationRegistry.sol/VaultImplementationRegistry.json", [
    deployer.address,
  ]);
  const registryAbi = artifact("proxy/VaultImplementationRegistry.sol/VaultImplementationRegistry.json").abi;
  await (
    await new Contract(registry, registryAbi, deployer).publish!(implementation, "test", { nonce: nonce++ })
  ).wait();
  const factory = await deploy("LithoVaultFactory.sol/LithoVaultFactory.json", [implementation, registry]);
  const lens = await deploy("LithoVaultLens.sol/LithoVaultLens.json");
  const token = await deploy("test/Mocks.sol/MockToken.json");
  const token1363 = await deploy("test/Mocks.sol/MockToken1363.json");
  const nft = await deploy("test/Mocks.sol/MockNFT.json");
  const multi = await deploy("test/Mocks.sol/MockMultiToken.json");
  const recorder = await deploy("test/Mocks.sol/CallRecorder.json");

  project.provide("rpcUrl", url);
  project.provide("addresses", { freezeGuard, aiGuard, recoveryGuard, spendOracle, signatureOracle, implementation, registry, factory, lens, token, token1363, nft, multi, recorder });
  provider.destroy();

  return () => {
    node?.kill("SIGTERM");
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    rpcUrl: string;
    addresses: {
      freezeGuard: string;
      aiGuard: string;
      recoveryGuard: string;
      signatureOracle: string;
      registry: string;
      spendOracle: string;
      implementation: string;
      factory: string;
      lens: string;
      token: string;
      token1363: string;
      nft: string;
      multi: string;
      recorder: string;
    };
  }
}
