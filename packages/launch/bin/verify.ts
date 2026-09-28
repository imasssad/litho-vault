// Verifies a deployment record against the chain and the local build; optionally submits the
// sources to an Etherscan-compatible explorer (EXPLORER_API_URL, EXPLORER_API_KEY).
//   NETWORK=mainnet npm run verify -w @litho-vault/launch
import { readFile } from "node:fs/promises";
import path from "node:path";
import { connect, deploymentsDir, formatChecks, recordPath, submitExplorerVerification, targetFromEnv, verifyDeployment, writeSourceBundles, type DeploymentRecord } from "../src";

const target = targetFromEnv();
const file = process.env.RECORD_FILE ?? recordPath(target);
const record = JSON.parse(await readFile(file, "utf8")) as DeploymentRecord;
const provider = await connect(target);
const checks = await verifyDeployment(provider, record);
const bundles = await writeSourceBundles(record, path.join(deploymentsDir(), "sources", `${target.label}-${target.chainId}`));
console.log(`Standard JSON inputs written for explorer verification:\n${bundles.map((b) => `  ${b}`).join("\n")}\n`);
if (process.env.EXPLORER_API_URL) {
  checks.push(...(await submitExplorerVerification(process.env.EXPLORER_API_URL, process.env.EXPLORER_API_KEY, record, console.log)));
}
console.log(formatChecks(checks));
provider.destroy();
if (checks.some((c) => !c.ok)) process.exit(1);
