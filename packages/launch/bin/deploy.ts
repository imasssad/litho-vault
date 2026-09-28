// Deploys the system contracts and writes deployments/<network>-<chainId>.json.
//   NETWORK=testnet RPC_URL=… CHAIN_ID=… DEPLOYER_PRIVATE_KEY=… npm run deploy -w @litho-vault/launch
//   NETWORK=mainnet CONFIRM_MAINNET=YES DEPLOYER_PRIVATE_KEY=… npm run deploy -w @litho-vault/launch
import { existsSync } from "node:fs";
import { connect, deploySystem, formatChecks, recordPath, requireMainnetConfirmation, targetFromEnv, verifyDeployment, walletFromKey, writeRecord } from "../src";

const target = targetFromEnv();
requireMainnetConfirmation(target);
const file = recordPath(target);
if (existsSync(file) && process.env.OVERWRITE_RECORD !== "YES") {
  throw new Error(`${file} exists. Archive it (or set OVERWRITE_RECORD=YES) before deploying again`);
}
const provider = await connect(target);
const deployer = walletFromKey(process.env.DEPLOYER_PRIVATE_KEY, provider, "the deployer");
console.log(`Deploying to ${target.label} (chain ${target.chainId}) from ${deployer.address}`);
const record = await deploySystem(target, provider, deployer, console.log);
await writeRecord(target, record, file);
console.log(`Record written to ${file}\n`);
const checks = await verifyDeployment(provider, record);
console.log(formatChecks(checks));
provider.destroy();
if (checks.some((c) => !c.ok)) process.exit(1);
