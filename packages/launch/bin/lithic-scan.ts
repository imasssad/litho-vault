// Finds real Lithic (native LithoVM) token events on a chain and prints them with their
// transaction hashes. READ-ONLY: it sends no transaction and writes no file.
//
//   NETWORK=mainnet npm run lithic-scan -w @litho-vault/launch
//   TOKEN=0x…  NAME=Transfer  LIMIT=5  WINDOWS=60  npm run lithic-scan -w @litho-vault/launch
//
// Why this exists: a Lithic token has no EVM code, so there is no ERC-20 Transfer log to filter.
// A successful gateway call emits ONE `LithoNativeLab` log on the gateway whose data is raw UTF-8
// JSON, and neither the contract nor the event name is a topic. So the only filter a node accepts
// is "the gateway address, that one topic", and the caller decodes the JSON itself. This is the
// same path services/indexer takes; running it here produces the citable example a reader needs
// (a transaction hash on a public explorer) without having to trust our own indexer's database.
//
// It scans BACKWARDS from the head, because a recent transfer is the useful one and the window
// budget then bounds the work: nothing exists before LITHIC_ACTIVE_BLOCK, and the chain caps
// eth_getLogs at 10,000 blocks per request.
import {
  LAX_MAINNET,
  LITHIC_ACTIVE_BLOCK,
  LITHIC_GATEWAY,
  LITHO_NATIVE_LAB_TOPIC,
  parseGatewayLog,
  type LithicValue,
} from "@litho-vault/sdk";
import { connect, targetFromEnv } from "../src";

const target = targetFromEnv();
const token = (process.env.TOKEN?.trim() || LAX_MAINNET).toLowerCase();
const wantName = process.env.NAME?.trim() || "";
const limit = Number(process.env.LIMIT ?? 5);
const maxWindows = Number(process.env.WINDOWS ?? 60);
const windowSize = Math.min(Number(process.env.WINDOW ?? 10_000), 10_000);

/** LVAL carries no field names, so a value is shown by type and value, in declaration order. */
function show(v: LithicValue): string {
  return v.type === "bytes32" || v.type === "address" || v.type === "string" ? `${v.type}:${v.value}` : `${v.type}:${String(v.value)}`;
}

const provider = await connect(target);

/**
 * TX=0x... : ask the node about ONE transaction and print what it says, unformatted.
 *
 * The scan reported `blockNumber` 0 for five distinct transactions, which cannot be true. This
 * mode exists to settle whether the node says 0 or whether our reader loses the field, because
 * the fix is different in each case and `services/indexer` reads the same way. It uses
 * provider.send, so the strings below are the node's own JSON, not ethers' formatting of it.
 */
const inspect = process.env.TX?.trim();
if (inspect) {
  const receipt = (await provider.send("eth_getTransactionReceipt", [inspect])) as {
    blockNumber?: string;
    transactionIndex?: string;
    logs?: { blockNumber?: string; logIndex?: string; address?: string; topics?: string[] }[];
  } | null;
  console.log(`chain ${target.chainId} via ${target.rpcUrl}`);
  console.log(`eth_getTransactionReceipt ${inspect}`);
  if (!receipt) {
    console.log("  the node returned null: no such transaction");
    provider.destroy();
    process.exit(1);
  }
  console.log(`  receipt.blockNumber      ${receipt.blockNumber}  (decimal ${Number(receipt.blockNumber)})`);
  console.log(`  receipt.transactionIndex ${receipt.transactionIndex}`);
  console.log(`  receipt.logs             ${receipt.logs?.length ?? 0}`);
  for (const [i, log] of (receipt.logs ?? []).entries()) {
    console.log(`    log ${i}: blockNumber=${log.blockNumber} logIndex=${log.logIndex} address=${log.address}`);
  }
  // The same logs through eth_getLogs, the call the indexer and the scan both make. If the two
  // disagree, the field is lost in the filter path rather than in the chain's records.
  const at = Number(receipt.blockNumber);
  const viaFilter = (await provider.send("eth_getLogs", [
    { address: LITHIC_GATEWAY, topics: [LITHO_NATIVE_LAB_TOPIC], fromBlock: receipt.blockNumber, toBlock: receipt.blockNumber },
  ])) as { blockNumber?: string; logIndex?: string; transactionHash?: string }[];
  console.log(`eth_getLogs over block ${at} only: ${viaFilter.length} gateway log(s)`);
  for (const log of viaFilter) {
    console.log(`    blockNumber=${log.blockNumber} logIndex=${log.logIndex} tx=${log.transactionHash}`);
  }
  // And what ethers hands our code after formatting.
  const viaEthers = await provider.getLogs({ address: LITHIC_GATEWAY, topics: [LITHO_NATIVE_LAB_TOPIC], fromBlock: at, toBlock: at });
  console.log(`ethers getLogs over the same block: ${viaEthers.length}`);
  for (const log of viaEthers) {
    console.log(`    blockNumber=${log.blockNumber} index=${log.index} tx=${log.transactionHash}`);
  }
  provider.destroy();
  process.exit(0);
}

const head = await provider.getBlockNumber();
const floor = Math.max(LITHIC_ACTIVE_BLOCK, Number(process.env.FROM ?? LITHIC_ACTIVE_BLOCK));
console.log(`chain ${target.chainId} via ${target.rpcUrl}`);
console.log(`head ${head}, gateway live from ${LITHIC_ACTIVE_BLOCK}, scanning back to ${floor}`);
console.log(`token ${token}${wantName ? `, event ${wantName}` : ""}, want ${limit} example(s), at most ${maxWindows} window(s) of ${windowSize}\n`);

let found = 0;
let windows = 0;
let scannedFrom = head;
let rawShown = false;

for (let to = head; to >= floor && found < limit && windows < maxWindows; to -= windowSize) {
  const from = Math.max(floor, to - windowSize + 1);
  windows++;
  scannedFrom = from;
  let logs: { transactionHash: string; blockNumber: number; index: number; address: string; topics: readonly string[]; data: string }[];
  try {
    logs = (await provider.getLogs({ address: LITHIC_GATEWAY, topics: [LITHO_NATIVE_LAB_TOPIC], fromBlock: from, toBlock: to })) as never;
  } catch (error) {
    console.log(`  blocks ${from}-${to}: getLogs failed (${(error as Error).message})`);
    continue;
  }
  if (!logs.length) continue;
  for (const log of logs) {
    const contents = parseGatewayLog(log);
    if (!contents) continue;
    for (const [i, event] of contents.events.entries()) {
      if (event.contract.toLowerCase() !== token) continue;
      if (wantName && event.name !== wantName) continue;
      found++;
      console.log(`#${found}  ${event.name}  block ${log.blockNumber}  log ${log.index}  event ${i}`);
      console.log(`      tx     ${log.transactionHash}`);
      console.log(`      token  ${event.contract}`);
      console.log(`      values ${event.values.map(show).join("  ")}`);
      // The wire evidence, once: this is what an indexer actually reads for a deposit.
      if (!rawShown) {
        rawShown = true;
        console.log(`      --- the log this was decoded from (what an indexer reads) ---`);
        console.log(`      address ${log.address}`);
        console.log(`      topics  ${log.topics.join(", ")}`);
        console.log(`      data    ${Buffer.from(log.data.slice(2), "hex").toString("utf8").slice(0, 1200)}`);
      }
      console.log();
      if (found >= limit) break;
    }
    if (found >= limit) break;
  }
}

provider.destroy();
console.log(`scanned blocks ${scannedFrom}-${head} in ${windows} window(s): ${found} matching event(s)`);
if (!found) {
  console.log("No matching event in the range scanned. That is not proof none exists: raise WINDOWS or set FROM/NAME.");
  process.exitCode = 1;
}
