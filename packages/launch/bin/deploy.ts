// Deploys the system contracts and writes deployments/<network>-<chainId>.json.
//   NETWORK=testnet RPC_URL=… CHAIN_ID=… DEPLOYER_PRIVATE_KEY=… npm run deploy -w @litho-vault/launch
//   NETWORK=mainnet CONFIRM_MAINNET=YES DEPLOYER_PRIVATE_KEY=… npm run deploy -w @litho-vault/launch
// Mainnet also needs deployments/approvals/mainnet-9005.json approving this build and deployer.
import { existsSync } from "node:fs";
import { formatEther, parseEther } from "ethers";
import {
  SYSTEM_CONTRACTS,
  approvedCommitProblem,
  buildFingerprint,
  connect,
  deploySystem,
  formatChecks,
  recordPath,
  releaseVersion,
  requireMainnetApproval,
  requireMainnetConfirmation,
  targetFromEnv,
  verifyDeployment,
  versionedRecordPath,
  walletFromKey,
  writeRecord,
} from "../src";

const target = targetFromEnv();
requireMainnetConfirmation(target);
// A chain can carry more than one deployment: the contracts have no upgrade path, so a new version
// is a new factory, and the old one stays listed while vaults migrate (MIGRATION_PLAN.md). The
// first deployment on a chain keeps the plain name; later ones are recorded per release, so this
// never overwrites the record of a system that is still holding funds.
const first = recordPath(target);
const version = releaseVersion();
const file = existsSync(first) ? versionedRecordPath(target, version) : first;
if (existsSync(file) && process.env.OVERWRITE_RECORD !== "YES") {
  throw new Error(`${file} exists. Archive it (or set OVERWRITE_RECORD=YES) before deploying again`);
}
if (file !== first) {
  console.log(`${first} already records a deployment on this chain; this one is recorded as ${file}`);
  console.log("Both stay published: vaults created by the earlier factory go on working until their signers migrate them.");
}
const provider = await connect(target);
const deployer = walletFromKey(process.env.DEPLOYER_PRIVATE_KEY, provider, "the deployer");
console.log(`Deploying to ${target.label} (chain ${target.chainId}) from ${deployer.address}`);
// Mainnet only: the committed approval record must approve this exact build and this deployer
// (docs/MAINNET_APPROVAL.md). Nothing is sent before this check.
const { name, source } = SYSTEM_CONTRACTS.implementation;
requireMainnetApproval(target, { sourcesSha256: buildFingerprint(source, name).sourcesSha256, commitProblem: (c) => approvedCommitProblem(c), deployer: deployer.address });
// Deploying the five contracts costs well under 0.1 LITHO at normal gas prices; stop before the
// first transaction rather than half way through.
const minimum = parseEther(process.env.MIN_DEPLOYER_BALANCE ?? "0.05");
const balance = await provider.getBalance(deployer.address);
console.log(`Deployer balance: ${formatEther(balance)} LITHO`);
if (balance < minimum) {
  console.error(`Fund ${deployer.address} with at least ${formatEther(minimum)} LITHO on chain ${target.chainId}, then run again.`);
  provider.destroy();
  process.exit(2);
}
const record = await deploySystem(target, provider, deployer, console.log);
await writeRecord(target, record, file);
console.log(`Record written to ${file}\n`);
const checks = await verifyDeployment(provider, record);
console.log(formatChecks(checks));
provider.destroy();
if (checks.some((c) => !c.ok)) process.exit(1);
