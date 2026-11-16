// Verifies a deployment record against the chain and the local build; optionally submits the
// sources to an Etherscan-compatible explorer (EXPLORER_API_URL, EXPLORER_API_KEY).
//   NETWORK=mainnet npm run verify -w @litho-vault/launch
import { readFile } from "node:fs/promises";
import path from "node:path";
import { connect, deploymentsDir, formatChecks, newestRecordPath, submitExplorerVerification, targetFromEnv, verifyDeployment, writeSourceBundles, type DeploymentRecord } from "../src";

const target = targetFromEnv();
// The newest record on this chain, not the fixed name: after a release the fixed name is the
// previous deployment's, and verifying that instead of the one just made would report PASS about
// the wrong system. RECORD_FILE still pins a specific one.
const file = process.env.RECORD_FILE ?? newestRecordPath(target);
console.log(`Verifying ${file}`);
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
