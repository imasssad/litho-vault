// Prints the build fingerprint (compiler, settings, SHA-256 of the exact sources) and the runtime
// code hash of each system contract, without deploying. The auditor records these for the audited
// tag; the deployment record must show the same sourcesSha256.
import { SYSTEM_CONTRACTS, buildFingerprint, codeHash, loadArtifact, type SystemContract } from "../src";

const { name, source } = SYSTEM_CONTRACTS.implementation;
const fp = buildFingerprint(source, name);
console.log(`compiler        ${fp.compiler}`);
console.log(`settings        ${JSON.stringify(fp.settings)}`);
console.log(`sources         ${fp.sourceCount} files, sha256 ${fp.sourcesSha256}`);
console.log("runtime code (keccak256 of the build's deployedBytecode; immutables are zero here)");
for (const key of Object.keys(SYSTEM_CONTRACTS) as SystemContract[]) {
  const c = SYSTEM_CONTRACTS[key];
  console.log(`  ${c.name.padEnd(20)} ${codeHash(loadArtifact(c.source, c.name).deployedBytecode)}`);
}
