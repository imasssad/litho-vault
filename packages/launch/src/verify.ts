import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { AbiCoder, Contract, ZeroAddress, TypedDataEncoder, getAddress, hexlify, keccak256, toBeHex, toUtf8Bytes, zeroPadValue, type Provider } from "ethers";
import { SYSTEM_CONTRACTS, codeHash, immutableRanges, immutableSlots, loadArtifact, maskImmutables, standardJsonInput, type SystemContract } from "./artifacts";
import type { DeploymentRecord } from "./deploy";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const ACCOUNT_ABI = [
  "function aiGuard() view returns (address)",
  "function recoveryGuard() view returns (address)",
  "function spendOracle() view returns (address)",
  "function standard() pure returns (string)",
  "function standardVersion() pure returns (uint32)",
  "function initialize(address[] signers, uint8[] types, uint256 threshold, uint256 minHumanApprovals)",
];
const FACTORY_ABI = ["function implementation() view returns (address)"];
const AI_GUARD_ABI = ["function freezeGuard() view returns (address)"];

/** The EIP-712 domains the contracts sign or verify under (OpenZeppelin EIP712 immutables). */
const EIP712_DOMAINS: Partial<Record<SystemContract, { name: string; version: string }>> = {
  aiGuard: { name: "LithoVault AI Guard", version: "1" },
  // The account no longer inherits OpenZeppelin's EIP712 -- SignatureOracle builds the domain from
  // the same constants instead -- so it has none of the cached-domain immutables. A record from
  // before that change still does, which is why this is keyed per contract and kept lenient below.
  implementation: { name: "LithoVault", version: "1" },
};

/** OpenZeppelin ShortString: the UTF-8 bytes left-aligned, the length in the last byte. */
function shortString(text: string): string {
  const bytes = toUtf8Bytes(text);
  if (bytes.length > 31) throw new Error(`"${text}" does not fit a ShortString`);
  const word = new Uint8Array(32);
  word.set(bytes);
  word[31] = bytes.length;
  return hexlify(word);
}

/** The value every immutable must hold, as a 32-byte word, derived from the record. */
function expectedImmutables(key: SystemContract, record: DeploymentRecord): Record<string, string> {
  const address = record.contracts[key].address;
  const word = (a: string) => zeroPadValue(a, 32);
  const expected: Record<string, string> = {};
  const domain = EIP712_DOMAINS[key];
  if (domain) {
    expected._cachedThis = word(address);
    expected._cachedChainId = toBeHex(record.chainId, 32);
    expected._hashedName = keccak256(toUtf8Bytes(domain.name));
    expected._hashedVersion = keccak256(toUtf8Bytes(domain.version));
    expected._cachedDomainSeparator = TypedDataEncoder.hashDomain({ ...domain, chainId: record.chainId, verifyingContract: address });
    expected._name = shortString(domain.name);
    expected._version = shortString(domain.version);
  }
  if (key === "implementation") {
    expected.aiGuard = word(record.contracts.aiGuard.address);
    expected.recoveryGuard = word(record.contracts.recoveryGuard.address);
    // Same as publish: a record from before the spend oracle has no entry to expect. The signature
    // oracle is the same case one release later -- v1.0.1 and v1.2.0 predate it.
    if (record.contracts.spendOracle) expected.spendOracle = word(record.contracts.spendOracle.address);
    if (record.contracts.signatureOracle) expected.signatureOracle = word(record.contracts.signatureOracle.address);
  }
  if (key === "aiGuard" && record.contracts.freezeGuard) expected.freezeGuard = word(record.contracts.freezeGuard.address);
  if (key === "factory") {
    expected.implementation = word(record.contracts.implementation.address);
    // A factory from before the proxy has no registry immutable at all; one that has it may have
    // been deployed with address(0), meaning its vaults accept any implementation their signers
    // approve. Both are recorded faithfully rather than assumed.
    if (record.contracts.registry) expected.implementationRegistry = word(record.contracts.registry.address);
  }
  // The publisher is the deployer: it can only append to the list, and a vault's signers can
  // repoint or clear the registry, so this key cannot upgrade, block or reach any vault.
  if (key === "registry") expected.publisher = word(record.deployer);
  return expected;
}

/**
 * Verifies a deployment against the local build:
 * - every contract has code, and its hash equals the one recorded at deployment;
 * - the runtime code equals the compiled artifact byte for byte, apart from immutable slots;
 * - every immutable holds its expected value: guard and implementation addresses, and the EIP-712
 *   domain (name, version, chain, address and cached separator) signatures are checked against;
 * - the implementation reports LEP100-15 and cannot be initialized (it is locked).
 */
export async function verifyDeployment(provider: Provider, record: DeploymentRecord): Promise<Check[]> {
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const network = await provider.getNetwork();
  check("chain", Number(network.chainId) === record.chainId, `RPC chain ${network.chainId}, record chain ${record.chainId}`);

  for (const key of Object.keys(SYSTEM_CONTRACTS) as SystemContract[]) {
    const { name, source } = SYSTEM_CONTRACTS[key];
    const entry = record.contracts[key];
    if (!entry) {
      check(`${name}: recorded`, false, "missing from the deployment record");
      continue;
    }
    const code = await provider.getCode(entry.address);
    if (code === "0x") {
      check(`${name}: code`, false, `no code at ${entry.address}`);
      continue;
    }
    check(`${name}: code hash`, codeHash(code) === entry.codeHash, `${codeHash(code)} (recorded ${entry.codeHash})`);
    const artifact = loadArtifact(source, name);
    const ranges = immutableRanges(source, name);
    const matches = code.length === artifact.deployedBytecode.length && maskImmutables(code, ranges) === maskImmutables(artifact.deployedBytecode, ranges);
    check(`${name}: bytecode matches build`, matches, matches ? `${(code.length - 2) / 2} bytes, ${ranges.length} immutable slot(s) masked` : "on-chain runtime code differs from the compiled artifact");
    if (matches) {
      // The masked bytes are checked too: an immutable without an expected value fails.
      const expected = expectedImmutables(key, record);
      const slots = immutableSlots(source, name);
      const valueAt = (r: { start: number; length: number }) => `0x${code.slice(2 + r.start * 2, 2 + (r.start + r.length) * 2)}`.toLowerCase();
      const wrong = slots.filter((slot) => slot.ranges.some((r) => valueAt(r) !== expected[slot.name]?.toLowerCase())).map((slot) => slot.name);
      check(`${name}: immutables`, wrong.length === 0, wrong.length ? `unexpected value in ${wrong.join(", ")}` : `${slots.map((slot) => slot.name).join(", ") || "none"}`);
    }
  }

  const c = record.contracts;
  if (c.aiGuard && c.freezeGuard) {
    const ai = new Contract(c.aiGuard.address, AI_GUARD_ABI, provider);
    const freeze = await ai.getFunction("freezeGuard").staticCall().catch(() => "unreadable");
    const ok = typeof freeze === "string" && /^0x[0-9a-fA-F]{40}$/.test(freeze) && getAddress(freeze) === getAddress(c.freezeGuard.address);
    check("AI guard → freeze guard", ok, String(freeze));
    check("AI guard constructor argument recorded", c.aiGuard.constructorArgs.join() === c.freezeGuard.address, c.aiGuard.constructorArgs.join());
  }
  if (c.implementation && c.factory && c.aiGuard && c.recoveryGuard && c.spendOracle) {
    const account = new Contract(c.implementation.address, ACCOUNT_ABI, provider);
    const factory = new Contract(c.factory.address, FACTORY_ABI, provider);
    // A wrong address may not implement these functions at all: that is a failed check, not a crash.
    const read = (c: Contract, fn: string) => c.getFunction(fn).staticCall().catch(() => "unreadable");
    const [ai, rec, oracle, impl, standard, version] = await Promise.all([
      read(account, "aiGuard"),
      read(account, "recoveryGuard"),
      read(account, "spendOracle"),
      read(factory, "implementation"),
      read(account, "standard"),
      read(account, "standardVersion"),
    ]);
    const same = (a: unknown, b: string) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && getAddress(a) === getAddress(b);
    check("implementation → AI guard", same(ai, c.aiGuard.address), String(ai));
    check("implementation → recovery guard", same(rec, c.recoveryGuard.address), String(rec));
    check("implementation → spend oracle", same(oracle, c.spendOracle.address), String(oracle));
    check("factory → implementation", same(impl, c.implementation.address), String(impl));
    check("standard", standard === "LEP100-15" && Number(version) === 1, `${standard} v${version}`);
    let locked = false;
    try {
      await account.getFunction("initialize").staticCall([c.aiGuard.address], [1], 1, 1);
    } catch {
      locked = true;
    }
    check("implementation is locked", locked, locked ? "initialize() reverts" : "initialize() succeeded on the implementation");
    const coder = AbiCoder.defaultAbiCoder();
    check(
      "constructor arguments recorded",
      c.implementation.constructorArgs.join() ===
        [c.aiGuard.address, c.recoveryGuard.address, c.spendOracle.address, c.signatureOracle?.address]
          .filter(Boolean)
          .join()
        && c.factory.constructorArgs.join() === [c.implementation.address, c.registry?.address].filter(Boolean).join()
        && (!c.registry || c.registry.constructorArgs.join() === record.deployer),
      coder.encode(
        ["address", "address", "address", "address"],
        [c.aiGuard.address, c.recoveryGuard.address, c.spendOracle.address, c.signatureOracle?.address ?? ZeroAddress],
      ),
    );
  }
  return checks;
}

/** Writes the standard JSON input of each contract, for explorer verification or an auditor's rebuild. */
export async function writeSourceBundles(record: DeploymentRecord, dir: string) {
  await mkdir(dir, { recursive: true });
  const files: string[] = [];
  const coder = AbiCoder.defaultAbiCoder();
  for (const key of Object.keys(SYSTEM_CONTRACTS) as SystemContract[]) {
    const { name, source } = SYSTEM_CONTRACTS[key];
    const entry = record.contracts[key];
    // A record from an earlier release does not have every contract this build knows about:
    // v1.0.1 predates SpendOracle. Bundle what the record actually holds rather than throwing,
    // so an older deployment can still be verified and its sources resubmitted.
    if (!entry) continue;
    const args = entry.constructorArgs.length ? coder.encode(entry.constructorArgs.map(() => "address"), entry.constructorArgs) : "0x";
    const file = path.join(dir, `${name}.standard-input.json`);
    await writeFile(file, `${JSON.stringify({ address: entry.address, ...standardJsonInput(source, name), constructorArguments: args }, null, 2)}\n`);
    files.push(file);
  }
  return files;
}

/**
 * Submits source verification to an Etherscan-compatible explorer API (Blockscout and Etherscan
 * both accept this), then polls for the result.
 */
export async function submitExplorerVerification(apiUrl: string, apiKey: string | undefined, record: DeploymentRecord, log: (m: string) => void = () => {}): Promise<Check[]> {
  const checks: Check[] = [];
  const coder = AbiCoder.defaultAbiCoder();
  for (const key of Object.keys(SYSTEM_CONTRACTS) as SystemContract[]) {
    const { name, source } = SYSTEM_CONTRACTS[key];
    const entry = record.contracts[key];
    const std = standardJsonInput(source, name);
    const args = entry.constructorArgs.length ? coder.encode(entry.constructorArgs.map(() => "address"), entry.constructorArgs).slice(2) : "";
    const form = new URLSearchParams({
      module: "contract",
      action: "verifysourcecode",
      contractaddress: entry.address,
      sourceCode: JSON.stringify(std.input),
      codeformat: "solidity-standard-json-input",
      contractname: std.contract,
      compilerversion: std.compilerVersion,
      constructorArguements: args,
      ...(apiKey ? { apikey: apiKey } : {}),
    });
    try {
      const res = await fetch(apiUrl, { method: "POST", body: form, signal: AbortSignal.timeout(60_000) });
      const body = (await res.json()) as { status: string; result: string; message?: string };
      if (body.status !== "1") {
        const already = /already verified/i.test(body.result);
        checks.push({ name: `${name}: explorer source`, ok: already, detail: body.result });
        continue;
      }
      const guid = body.result;
      let result = "Pending in queue";
      for (let i = 0; i < 30 && /pending/i.test(result); i++) {
        await new Promise((r) => setTimeout(r, 5_000));
        const q = new URLSearchParams({ module: "contract", action: "checkverifystatus", guid, ...(apiKey ? { apikey: apiKey } : {}) });
        result = ((await (await fetch(`${apiUrl}?${q}`)).json()) as { result: string }).result;
      }
      const ok = /pass|verified/i.test(result);
      log(`${name}: ${result}`);
      checks.push({ name: `${name}: explorer source`, ok, detail: result });
    } catch (error) {
      checks.push({ name: `${name}: explorer source`, ok: false, detail: (error as Error).message });
    }
  }
  return checks;
}

export function formatChecks(checks: Check[]) {
  return checks.map((c) => `${c.ok ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`).join("\n");
}
