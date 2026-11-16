import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256 } from "ethers";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTRACTS_DIR = path.resolve(here, "../../contracts");
export const REPO_ROOT = path.resolve(here, "../../..");

/** The system contracts deployed once per release, in deployment order. */
export const SYSTEM_CONTRACTS = {
  freezeGuard: { name: "FreezeGuard", source: "contracts/guards/FreezeGuard.sol" },
  aiGuard: { name: "AITransactionGuard", source: "contracts/guards/AITransactionGuard.sol" },
  recoveryGuard: { name: "RecoveryGuard", source: "contracts/guards/RecoveryGuard.sol" },
  spendOracle: { name: "SpendOracle", source: "contracts/helpers/SpendOracle.sol" },
  signatureOracle: { name: "SignatureOracle", source: "contracts/helpers/SignatureOracle.sol" },
  implementation: { name: "LithoVaultAccount", source: "contracts/LithoVaultAccount.sol" },
  registry: { name: "VaultImplementationRegistry", source: "contracts/proxy/VaultImplementationRegistry.sol" },
  factory: { name: "LithoVaultFactory", source: "contracts/LithoVaultFactory.sol" },
  lens: { name: "LithoVaultLens", source: "contracts/LithoVaultLens.sol" },
} as const;

/**
 * The vault proxy. NOT in SYSTEM_CONTRACTS because it is never deployed once: the factory deploys
 * one per vault, so there is no singleton address to record. Its artifact is still needed, for
 * explorer verification of every vault address and to compute predicted addresses.
 */
export const VAULT_PROXY = { name: "LithoVaultProxy", source: "contracts/proxy/LithoVaultProxy.sol" } as const;
export type SystemContract = keyof typeof SYSTEM_CONTRACTS;

export interface Artifact {
  contractName: string;
  sourceName: string;
  abi: unknown[];
  bytecode: string;
  deployedBytecode: string;
}

interface BuildInfo {
  id: string;
  solcVersion: string;
  solcLongVersion: string;
  input: { language: string; sources: Record<string, { content: string }>; settings: Record<string, unknown> };
  output: {
    contracts: Record<string, Record<string, { evm: { deployedBytecode: { immutableReferences?: Record<string, { start: number; length: number }[]> } } }>>;
    sources?: Record<string, { ast?: unknown }>;
  };
}

function artifactPath(source: string, name: string) {
  return path.join(CONTRACTS_DIR, "artifacts", source, `${name}.json`);
}

export function loadArtifact(source: string, name: string): Artifact {
  try {
    return JSON.parse(readFileSync(artifactPath(source, name), "utf8")) as Artifact;
  } catch {
    throw new Error(`Missing artifact for ${name}. Run \`npm run compile -w @litho-vault/contracts\` first.`);
  }
}

export function loadBuildInfo(source: string, name: string): BuildInfo {
  const dbg = JSON.parse(readFileSync(artifactPath(source, name).replace(/\.json$/, ".dbg.json"), "utf8")) as { buildInfo: string };
  return JSON.parse(readFileSync(path.resolve(path.dirname(artifactPath(source, name)), dbg.buildInfo), "utf8")) as BuildInfo;
}

/** Byte ranges (in the runtime code) that the constructor fills with immutable values. */
export function immutableRanges(source: string, name: string): { start: number; length: number }[] {
  const info = loadBuildInfo(source, name);
  const refs = info.output.contracts[source]?.[name]?.evm.deployedBytecode.immutableReferences ?? {};
  return Object.values(refs).flat();
}

/** Each immutable by variable name, with the byte ranges of the runtime code that hold its value. */
export function immutableSlots(source: string, name: string): { name: string; ranges: { start: number; length: number }[] }[] {
  const info = loadBuildInfo(source, name);
  const refs = info.output.contracts[source]?.[name]?.evm.deployedBytecode.immutableReferences ?? {};
  const names = new Map<number, string>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const n = node as { nodeType?: string; id?: number; name?: string };
    if (n.nodeType === "VariableDeclaration" && n.id !== undefined && String(n.id) in refs) names.set(n.id, n.name ?? "");
    for (const child of Object.values(node)) walk(child);
  };
  for (const s of Object.values(info.output.sources ?? {})) walk(s.ast);
  return Object.entries(refs).map(([id, ranges]) => ({ name: names.get(Number(id)) ?? `#${id}`, ranges }));
}

/**
 * Compiler identity and a hash of the exact sources of a build, so a deployment record says
 * which code produced it and an auditor can rebuild it.
 */
export function buildFingerprint(source: string, name: string) {
  const info = loadBuildInfo(source, name);
  const sources = Object.keys(info.input.sources).sort();
  const hash = createHash("sha256");
  for (const s of sources) hash.update(s).update("\0").update(info.input.sources[s]!.content).update("\0");
  return {
    compiler: info.solcLongVersion,
    settings: { ...info.input.settings, outputSelection: undefined },
    buildInfoId: info.id,
    sourcesSha256: hash.digest("hex"),
    sourceCount: sources.length,
  };
}

/** Standard JSON input for a contract's build: what explorers accept for source verification. */
export function standardJsonInput(source: string, name: string) {
  const info = loadBuildInfo(source, name);
  return { compilerVersion: `v${info.solcLongVersion}`, contract: `${source}:${name}`, input: info.input };
}

/** Replaces immutable ranges with zeros so on-chain code can be compared to the artifact. */
export function maskImmutables(code: string, ranges: { start: number; length: number }[]): string {
  const bytes = Buffer.from(code.replace(/^0x/, ""), "hex");
  for (const r of ranges) bytes.fill(0, r.start, r.start + r.length);
  return `0x${bytes.toString("hex")}`;
}

export function codeHash(code: string) {
  return keccak256(code);
}
