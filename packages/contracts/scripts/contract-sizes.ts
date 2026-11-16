import { artifacts } from "hardhat";

// Fails when a deployable contract exceeds the EIP-170 runtime size limit (24,576 bytes).
const LIMIT = 24_576;
const CONTRACTS = [
  "LithoVaultAccount",
  "LithoVaultFactory",
  "LithoVaultProxy",
  "VaultImplementationRegistry",
  "AITransactionGuard",
  "RecoveryGuard",
  "FreezeGuard",
  "SpendOracle",
  "SignatureOracle",
  "LithoVaultLens",
];

async function main() {
  let failed = false;
  for (const name of CONTRACTS) {
    const artifact = await artifacts.readArtifact(name);
    const size = (artifact.deployedBytecode.length - 2) / 2;
    const ok = size <= LIMIT;
    failed ||= !ok;
    console.log(`${name.padEnd(22)} ${String(size).padStart(6)} bytes  ${ok ? "ok" : "OVER LIMIT"}  (${LIMIT - size} bytes headroom)`);
  }
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
