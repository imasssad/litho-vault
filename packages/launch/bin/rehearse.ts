// The Tasklist §13 launch rehearsal. Resumable: rerun the same command to continue after a wait.
//
//   Local (starts its own Hardhat node, uses the public development keys):
//     npm run rehearse -w @litho-vault/launch
//   Testnet / mainnet:
//     NETWORK=testnet RPC_URL=… CHAIN_ID=… DEPLOYER_PRIVATE_KEY=… SIGNER_KEYS=a,b,c NEW_SIGNER_KEY=d \
//     GUARDIAN_KEYS=g1,g2 [LEP100_TOKEN=0x…] [RECIPIENT=0x…] npm run rehearse -w @litho-vault/launch
//   Platform results for step 16 (after testing each app against the rehearsal vault):
//     PLATFORM_RESULTS=web=pass,extension=pass,windows=pass,macos=pass,ios=pass,android=pass
import { rmSync } from "node:fs";
import path from "node:path";
import { HDNodeWallet, parseEther } from "ethers";
import {
  DEV_MNEMONIC,
  REPO_ROOT,
  connect,
  recordPath,
  requireMainnetConfirmation,
  runRehearsal,
  startLocalNode,
  targetFromEnv,
  walletFromKey,
  walletsFromKeys,
  type RehearsalActors,
} from "../src";

const env = process.env;
let target = targetFromEnv();
const node = target.local && !env.RPC_URL ? await startLocalNode(Number(env.LOCAL_PORT ?? 8547)) : null;
if (node) target = { ...target, rpcUrl: node.url };
requireMainnetConfirmation(target);
const provider = await connect(target);

let actors: RehearsalActors;
if (target.local) {
  const dev = (i: number) => HDNodeWallet.fromPhrase(DEV_MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(provider);
  actors = { deployer: dev(0), signers: [dev(1), dev(2), dev(3)], newSigner: dev(4), guardians: [dev(5), dev(6)] };
} else {
  const [a, b, c] = walletsFromKeys(env.SIGNER_KEYS, 3, provider, "SIGNER_KEYS");
  const [g1, g2] = walletsFromKeys(env.GUARDIAN_KEYS, 2, provider, "GUARDIAN_KEYS");
  actors = {
    deployer: walletFromKey(env.DEPLOYER_PRIVATE_KEY, provider, "the deployer"),
    signers: [a!, b!, c!],
    newSigner: walletFromKey(env.NEW_SIGNER_KEY, provider, "NEW_SIGNER_KEY"),
    guardians: [g1!, g2!],
  };
  const addresses = [actors.deployer, ...actors.signers, actors.newSigner, ...actors.guardians].map((w) => w.address.toLowerCase());
  if (new Set(addresses).size !== addresses.length) throw new Error("Every rehearsal key must be different (independent signers)");
}

const platformResults = Object.fromEntries(
  (env.PLATFORM_RESULTS ?? "")
    .split(",")
    .filter(Boolean)
    .map((kv) => kv.split("=").map((x) => x.trim()) as [string, string]),
);
const name = `${target.label}-${target.chainId}`;
const local = target.local;
const stateFile = path.join(REPO_ROOT, "deployments", "rehearsal", `${name}.state.json`);
const localRecord = path.join(REPO_ROOT, "deployments", "rehearsal", `${name}.deployment.json`);
if (node) {
  // A fresh local chain: earlier local state cannot be resumed.
  rmSync(stateFile, { force: true });
  rmSync(localRecord, { force: true });
}
const report = await runRehearsal({
  target,
  provider,
  actors,
  recordFile: local ? localRecord : recordPath(target),
  stateFile,
  reportFile: path.join(REPO_ROOT, "docs", "rehearsal", `${name}.md`),
  fundWei: parseEther(env.FUND_LITHO ?? (local ? "1" : "0.05")),
  amountWei: parseEther(env.AMOUNT_LITHO ?? (local ? "0.1" : "0.001")),
  gasFloorWei: parseEther(env.GAS_FLOOR_LITHO ?? (local ? "1" : "0.05")),
  timelockSeconds: Number(env.TIMELOCK_SECONDS ?? 120),
  maxInlineWaitSeconds: Number(env.MAX_INLINE_WAIT_SECONDS ?? 900),
  recipient: env.RECIPIENT,
  token: env.LEP100_TOKEN,
  tokenAmount: BigInt(env.TOKEN_AMOUNT ?? "1000000000000000000"),
  platformResults,
  log: console.log,
});
provider.destroy();
node?.stop();

const counts = Object.values(report.state.steps).reduce<Record<string, number>>((acc, s) => ({ ...acc, [s.status]: (acc[s.status] ?? 0) + 1 }), {});
console.log(`\nResult: ${JSON.stringify(counts)}`);
if (report.failed.length) process.exit(1);
if (report.resumeAfter) {
  console.log(`Waiting: rerun after ${report.resumeAfter} to continue.`);
  process.exit(75);
}
