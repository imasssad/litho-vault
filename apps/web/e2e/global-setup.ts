import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Contract, ContractFactory, JsonRpcProvider, Wallet, ZeroAddress } from "ethers";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const contractsDir = path.join(root, "packages/contracts");
const webDir = path.resolve(here, "..");
export const RPC_PORT = 8547;
export const STATE_FILE = path.join(here, ".state.json");
const MNEMONIC = "test test test test test test test test test test test junk";
/** The real gateway address; the mock's code is planted here so nothing in the app changes. */
const LITHIC_GATEWAY = "0x000000000000000000000000000000000000f000";
/** A stand-in LAX. Any address will do: a Lithic token has no code of its own to deploy. */
const LAX_E2E = "0x00000000000000000000000000000000000000AA";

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
  // `shell` on Windows: npx is npx.cmd, and since the CVE-2024-27980 fix Node
  // refuses to spawn a .cmd without a shell. Every argument below is a literal,
  // so concatenation by the shell carries nothing a caller could influence.
  const node = spawn("npx", ["hardhat", "node", "--port", String(RPC_PORT)], { shell: process.platform === "win32", cwd: contractsDir, stdio: "ignore", detached: false });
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

  // ── The LithoVM ("Lithic") gateway ──────────────────────────────────────────
  // A Lithic token has no EVM code: the app reads it by eth_call-ing the gateway
  // precompile at 0x…f000. No local chain has that precompile, so every Lithic
  // row was invisible to these tests and shipped unexercised. Deploy the mock,
  // then copy its RUNTIME code to the real gateway address, so the app reaches it
  // through its ordinary path with nothing stubbed in the browser.
  const mock = await deploy("test/Mocks.sol/LithicGatewayMock.json");
  const runtime = await provider.send("eth_getCode", [mock, "latest"]);
  await provider.send("hardhat_setCode", [LITHIC_GATEWAY, runtime]);
  // Storage does NOT travel with the code, so the token and its balance are set
  // against the gateway address itself, now that it answers.
  const gateway = new Contract(
    LITHIC_GATEWAY,
    [
      "function setToken(address,string,string) external",
      "function setBalance(address,address,uint256) external",
    ],
    deployer,
  );
  // getFunction: ethers types a Contract's dynamic methods as possibly undefined.
  await (await gateway.getFunction("setToken")(LAX_E2E, "Lithosphere Algorithmic", "LAX", { nonce: nonce++ })).wait();
  provider.destroy();

  const env = {
    ...process.env,
    VITE_CHAIN_ID: "31337",
    VITE_CHAIN_NAME: "Local test chain",
    // The local chain declares no explorer, so without this the explorer link is never rendered
    // and no browser test can see it -- which is how an href pointing at the 0x form of an address
    // displayed as litho1 shipped. Nothing navigates here; it only has to exist to be asserted on.
    VITE_EXPLORER_URL: "https://explorer.example",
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
    // The ":lithic" suffix is what makes the app read this one through the gateway
    // rather than as an ERC-20 — see parseKnownTokens.
    VITE_KNOWN_TOKENS: [
      `${LAX_E2E}:LAX:18:lithic`,
      `${token}:MLEP:18`,
      // LAX is declared above as a Lithic token; listing it here too would draw it twice.
      ...["LITHO", "WLITHO", "JOT", "COLLE", "IMAGE", "FGPT", "MUSA", "AGII", "LITBTC", "QTT", "DGN", "BLDR", "DOGE"].map(
        (symbol, i) => `0x${(i + 1).toString(16).padStart(40, "0")}:${symbol}:18`,
      ),
    ].join(","),
  };
  execFileSync("npx", ["vite", "build", "--outDir", "dist-e2e", "--emptyOutDir"], { shell: process.platform === "win32", cwd: webDir, env, stdio: "inherit" });
  const preview = spawn("npx", ["vite", "preview", "--outDir", "dist-e2e", "--host", "127.0.0.1", "--port", "4173", "--strictPort"], { shell: process.platform === "win32", cwd: webDir, env, stdio: "ignore" });
  await waitFor("http://127.0.0.1:4173/");

  writeFileSync(STATE_FILE, JSON.stringify({ rpcUrl, factory, lens, aiGuard, recoveryGuard, token, recorder, lithicGateway: LITHIC_GATEWAY, lax: LAX_E2E }, null, 2));
  return async () => {
    preview.kill("SIGTERM");
    node.kill("SIGTERM");
  };
}
