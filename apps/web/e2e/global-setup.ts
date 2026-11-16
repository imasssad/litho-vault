import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ContractFactory, JsonRpcProvider, Wallet, ZeroAddress } from "ethers";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const contractsDir = path.join(root, "packages/contracts");
const webDir = path.resolve(here, "..");
export const RPC_PORT = 8547;
export const STATE_FILE = path.join(here, ".state.json");
const MNEMONIC = "test test test test test test test test test test test junk";

async function waitFor(url: string, body?: string) {
  for (let i = 0; i < 240; i++) {
    try {
      const res = await fetch(url, body ? { method: "POST", headers: { "content-type": "application/json" }, body } : undefined);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function artifact(file: string) {
  const json = JSON.parse(readFileSync(path.join(contractsDir, "artifacts/contracts", file), "utf8"));
  return { abi: json.abi, bytecode: json.bytecode as string };
}

export default async function globalSetup() {
  const rpcUrl = `http://127.0.0.1:${RPC_PORT}`;
  const node = spawn("npx", ["hardhat", "node", "--port", String(RPC_PORT)], { cwd: contractsDir, stdio: "ignore", detached: false });
  await waitFor(rpcUrl, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }));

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
  // No registry on the e2e chain: these vaults accept any implementation their signers approve, so
  // the browser tests exercise the app rather than the publication step.
  const factory = await deploy("LithoVaultFactory.sol/LithoVaultFactory.json", [implementation, ZeroAddress]);
  const lens = await deploy("LithoVaultLens.sol/LithoVaultLens.json");
  const token = await deploy("test/Mocks.sol/MockToken.json");
  const recorder = await deploy("test/Mocks.sol/CallRecorder.json");
  provider.destroy();

  const env = {
    ...process.env,
    VITE_CHAIN_ID: "31337",
    VITE_CHAIN_NAME: "Local test chain",
    VITE_RPC_URL: rpcUrl,
    VITE_FACTORY: factory,
    VITE_LENS: lens,
    VITE_AI_GUARD: aiGuard,
    VITE_RECOVERY_GUARD: recoveryGuard,
    VITE_DEPLOY_BLOCK: "0",
    // MLEP is the real deployed test token. The rest are label-only entries, one per symbol the
    // app binds a coin mark to plus the two it deliberately does not (BLDR, DOGE), so the logo
    // test can see every mark rendered on one screen. Known tokens are a naming list: nothing
    // reads these addresses on chain.
    VITE_KNOWN_TOKENS: [
      `${token}:MLEP:18`,
      ...["LITHO", "WLITHO", "JOT", "LAX", "COLLE", "IMAGE", "FGPT", "MUSA", "AGII", "LITBTC", "QTT", "BLDR", "DOGE"].map(
        (symbol, i) => `0x${(i + 1).toString(16).padStart(40, "0")}:${symbol}:18`,
      ),
    ].join(","),
  };
  execFileSync("npx", ["vite", "build", "--outDir", "dist-e2e", "--emptyOutDir"], { cwd: webDir, env, stdio: "inherit" });
  const preview = spawn("npx", ["vite", "preview", "--outDir", "dist-e2e", "--host", "127.0.0.1", "--port", "4173", "--strictPort"], { cwd: webDir, env, stdio: "ignore" });
  await waitFor("http://127.0.0.1:4173/");

  writeFileSync(STATE_FILE, JSON.stringify({ rpcUrl, factory, lens, aiGuard, recoveryGuard, token, recorder }, null, 2));
  return async () => {
    preview.kill("SIGTERM");
    node.kill("SIGTERM");
  };
}
