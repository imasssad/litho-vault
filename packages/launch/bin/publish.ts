// Regenerates packages/sdk/src/generated/deployments.ts and docs/ADDRESSES.md from deployments/*.json.
import { ADDRESSES_DOC, SDK_DEPLOYMENTS_FILE, publish } from "../src";

const records = await publish();
console.log(`Published ${records.length} deployment(s):`);
for (const r of records) console.log(`  ${r.network} (chain ${r.chainId}): factory ${r.contracts.factory.address}`);
console.log(`Wrote ${SDK_DEPLOYMENTS_FILE}\nWrote ${ADDRESSES_DOC}`);
