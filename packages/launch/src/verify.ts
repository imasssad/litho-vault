import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { AbiCoder, Contract, getAddress, type Provider } from "ethers";
import { SYSTEM_CONTRACTS, codeHash, immutableRanges, loadArtifact, maskImmutables, standardJsonInput, type SystemContract } from "./artifacts";
import type { DeploymentRecord } from "./deploy";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const ACCOUNT_ABI = [
  "function aiGuard() view returns (address)",
  "function recoveryGuard() view returns (address)",
  "function standard() pure returns (string)",
  "function standardVersion() pure returns (uint32)",
  "function initialize(address[] signers, uint8[] types, uint256 threshold, uint256 minHumanApprovals)",
];
const FACTORY_ABI = ["function implementation() view returns (address)"];

/**
 * Verifies a deployment against the local build:
 * - every contract has code, and its hash equals the one recorded at deployment;
 * - the runtime code equals the compiled artifact byte for byte, apart from immutable slots;
 * - the immutables hold the expected addresses (implementation → guards, factory → implementation);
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
  }

  const c = record.contracts;
  if (c.implementation && c.factory && c.aiGuard && c.recoveryGuard) {
    const account = new Contract(c.implementation.address, ACCOUNT_ABI, provider);
    const factory = new Contract(c.factory.address, FACTORY_ABI, provider);
    // A wrong address may not implement these functions at all: that is a failed check, not a crash.
    const read = (c: Contract, fn: string) => c.getFunction(fn).staticCall().catch(() => "unreadable");
    const [ai, rec, impl, standard, version] = await Promise.all([
      read(account, "aiGuard"),
      read(account, "recoveryGuard"),
      read(factory, "implementation"),
      read(account, "standard"),
      read(account, "standardVersion"),
    ]);
    const same = (a: unknown, b: string) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && getAddress(a) === getAddress(b);
    check("implementation → AI guard", same(ai, c.aiGuard.address), String(ai));
    check("implementation → recovery guard", same(rec, c.recoveryGuard.address), String(rec));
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
      c.implementation.constructorArgs.join() === [c.aiGuard.address, c.recoveryGuard.address].join() && c.factory.constructorArgs.join() === c.implementation.address,
      coder.encode(["address", "address"], [c.aiGuard.address, c.recoveryGuard.address]),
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
