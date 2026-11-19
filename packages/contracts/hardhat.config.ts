import "@nomicfoundation/hardhat-toolbox";
import { subtask, type HardhatUserConfig } from "hardhat/config";
import { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } from "hardhat/builtin-tasks/task-names";
import path from "node:path";

const SOLC_VERSION = "0.8.36";

// Compile with the solc-js build pinned in package.json instead of downloading a
// native compiler at build time. Builds are reproducible offline and in CI.
subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, async (args: { solcVersion: string }, _hre, runSuper) => {
  if (args.solcVersion !== SOLC_VERSION) return runSuper();
  return {
    compilerPath: path.join(path.dirname(require.resolve("solc/package.json")), "soljson.js"),
    isSolcJs: true,
    version: SOLC_VERSION,
    longVersion: require("solc/package.json").version,
  };
});

const deployerKey = process.env.DEPLOYER_PRIVATE_KEY;

const config: HardhatUserConfig = {
  solidity: {
    version: SOLC_VERSION,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
      // Paris keeps the bytecode free of PUSH0/MCOPY/transient storage so it runs on any
      // post-merge EVM, including Lithosphere's EVM environment.
      evmVersion: "paris",
      // storageLayout feeds test/19.storage-layout.test.ts (the append-only discipline the
      // upgrade design depends on). Output only: it does not change the compiled bytecode.
      outputSelection: { "*": { "*": ["storageLayout"] } },
    },
  },
  networks: {
    hardhat: {
      chainId: 31337,
    },
    lithosphere: {
      url: process.env.LITHO_RPC_URL ?? "https://rpc-mainnet.litho.ai",
      chainId: 9005,
      accounts: deployerKey ? [deployerKey] : [],
    },
    // Any Lithosphere testnet or staging chain: set LITHO_TESTNET_RPC_URL and LITHO_TESTNET_CHAIN_ID.
    lithoTestnet: {
      url: process.env.LITHO_TESTNET_RPC_URL ?? "http://127.0.0.1:8545",
      chainId: Number(process.env.LITHO_TESTNET_CHAIN_ID ?? 31337),
      accounts: deployerKey ? [deployerKey] : [],
    },
  },
  // `npx hardhat verify --network lithosphere <address> <args>` submits sources to LithoScan's
  // Etherscan-compatible API. The launch package's verify script does the same for all contracts.
  etherscan: {
    apiKey: { lithosphere: process.env.EXPLORER_API_KEY ?? "none" },
    customChains: [
      {
        network: "lithosphere",
        chainId: 9005,
        urls: { apiURL: process.env.EXPLORER_API_URL ?? "https://lithoscan.ai/api", browserURL: "https://lithoscan.ai" },
      },
    ],
  },
  sourcify: { enabled: false },
  mocha: { timeout: 120_000 },
  gasReporter: { enabled: process.env.REPORT_GAS === "1" },
};

export default config;
