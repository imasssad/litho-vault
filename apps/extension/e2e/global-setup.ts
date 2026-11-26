import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ContractFactory, JsonRpcProvider, Wallet, ZeroAddress } from "ethers";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const contractsDir = path.join(root, "packages/contracts");
const extDir = path.resolve(here, "..");
const RPC_PORT = 8548;
const MNEMONIC = "test test test test test test test test test test test junk";
export const APP_ORIGIN = "http://127.0.0.1:4174";

function artifact(file: string) {
  const json = JSON.parse(readFileSync(path.join(contractsDir, "artifacts/contracts", file), "utf8"));
  return { abi: json.abi, bytecode: json.bytecode as string };
}

export default async function globalSetup() {
  const rpcUrl = `http://127.0.0.1:${RPC_PORT}`;
  // `shell` on Windows: npx is npx.cmd, and since the CVE-2024-27980 fix Node
  // refuses to spawn a .cmd without a shell. Every argument below is a literal,
  // so concatenation by the shell carries nothing a caller could influence.
  const node = spawn("npx", ["hardhat", "node", "--port", String(RPC_PORT)], { shell: process.platform === "win32", cwd: contractsDir, stdio: "ignore" });
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      if (res.ok) break;
    } catch {
      if (i > 240) throw new Error("node did not start");
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const provider = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true, cacheTimeout: -1 });
  const deployer = Wallet.fromPhrase(MNEMONIC).connect(provider);
  let nonce = await provider.getTransactionCount(deployer.address);
  const deploy = async (file: string, args: unknown[] = []) => {
    const { abi, bytecode } = artifact(file);
    const c = await new ContractFactory(abi, bytecode, deployer).deploy(...args, { nonce: nonce++ });
    await c.waitForDeployment();
    return c.getAddress();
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
  const factory = await deploy("LithoVaultFactory.sol/LithoVaultFactory.json", [implementation, ZeroAddress]);
  provider.destroy();

  const env = {
    ...process.env,
    VITE_CHAIN_ID: "31337",
    VITE_CHAIN_NAME: "Local test chain",
    VITE_RPC_URL: rpcUrl,
    VITE_FACTORY: factory,
    VITE_AI_GUARD: aiGuard,
    VITE_RECOVERY_GUARD: recoveryGuard,
    VITE_DEPLOY_BLOCK: "0",
    VITE_THANOS_APP_ORIGIN: APP_ORIGIN,
  };
  execFileSync("npx", ["vite", "build"], { shell: process.platform === "win32", cwd: extDir, env, stdio: "inherit" });
  execFileSync("node", ["scripts/manifest.mjs"], { cwd: extDir, env, stdio: "inherit" });
  writeFileSync(path.join(here, ".state.json"), JSON.stringify({ rpcUrl, factory }));
  // Stand-ins for the Thanos web app (4174, the allowed origin) and an unrelated site (4175).
  const servers = [4174, 4175].map((port) =>
    createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><title>Site ${port}</title><p>site ${port}</p>`);
    }).listen(port, "127.0.0.1"),
  );
  return async () => {
    servers.forEach((s) => s.close());
    node.kill("SIGTERM");
  };
}
