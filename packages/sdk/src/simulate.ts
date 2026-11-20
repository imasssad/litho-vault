import { JsonRpcProvider, getAddress, type Provider } from "ethers";
import { BATCH_SIMULATOR_RUNTIME, accountInterface, simulatorInterface } from "./abi";
import { isSelfCall } from "./calls";
import { NATIVE_ASSET } from "./constants";
import { decodeError, revertDataOf, type DecodedError } from "./errors";
import type { Address, Call, Hex } from "./types";

export type CallOutcome = "ok" | "failed" | "skipped" | "not-run";

export interface CallSimulation {
  index: number;
  outcome: CallOutcome;
  gasUsed: bigint | null;
  returnData: Hex | null;
  error: DecodedError | null;
}

export interface BalanceChange {
  asset: Address;
  before: bigint;
  after: bigint;
  /** after − before; negative means the vault lost this asset. */
  delta: bigint;
}

export type SimulationMethod = "execute" | "batch" | "per-call" | "unavailable";

export interface SimulationResult {
  method: SimulationMethod;
  success: boolean;
  calls: CallSimulation[];
  balanceChanges: BalanceChange[];
  /** Gas used by the calls themselves (excludes the vault's own checks). */
  gasUsed: bigint | null;
  error: DecodedError | null;
  notes: string[];
}

function isJsonRpc(provider: Provider): provider is JsonRpcProvider {
  return typeof (provider as JsonRpcProvider).send === "function";
}

/**
 * Runs a batch as the vault would, without sending anything:
 * 1. With a state-override `eth_call`, the BatchSimulator's code is placed at the vault's address,
 *    so calls run in order, as the vault, against its real balances. Balance changes of LITHO and
 *    the given tokens are measured.
 * 2. Configuration self-calls cannot run in that mode; each is checked with `eth_call` from the
 *    vault to itself, which passes the `onlySelf` check and validates the new settings.
 * 3. If the node does not support state overrides, each call is simulated on its own (later calls
 *    that depend on earlier ones may then show false failures, which is noted).
 */
export async function simulateCalls(
  provider: Provider,
  vault: Address,
  calls: readonly Call[],
  tokens: readonly Address[] = [],
): Promise<SimulationResult> {
  const notes: string[] = [];
  const results: CallSimulation[] = calls.map((_, index) => ({
    index,
    outcome: "not-run",
    gasUsed: null,
    returnData: null,
    error: null,
  }));
  let balanceChanges: BalanceChange[] = [];
  let method: SimulationMethod = "unavailable";

  const external = calls.some((c) => !isSelfCall(vault, c));
  if (external && isJsonRpc(provider)) {
    try {
      const data = simulatorInterface.encodeFunctionData("simulate", [
        calls.map((c) => ({ target: c.target, value: c.value, data: c.data })),
        tokens,
      ]);
      const raw: string = await provider.send("eth_call", [
        { to: vault, data },
        "latest",
        { [vault]: { code: BATCH_SIMULATOR_RUNTIME } },
      ]);
      const [callResults, before, after] = simulatorInterface.decodeFunctionResult("simulate", raw);
      method = "batch";
      (callResults as { status: bigint; gasUsed: bigint; returnData: string }[]).forEach((r, i) => {
        const status = Number(r.status);
        results[i] = {
          index: i,
          outcome: status === 0 ? "ok" : status === 1 ? "failed" : status === 2 ? "skipped" : "not-run",
          gasUsed: status <= 1 ? BigInt(r.gasUsed) : null,
          returnData: status <= 1 ? r.returnData : null,
          error: status === 1 ? decodeError(r.returnData) ?? { name: "Revert", args: [], message: "Reverted without a reason" } : null,
        };
      });
      const assets = [NATIVE_ASSET, ...tokens];
      balanceChanges = assets.map((asset, i) => ({
        asset: getAddress(asset),
        before: BigInt(before[i]),
        after: BigInt(after[i]),
        delta: BigInt(after[i]) - BigInt(before[i]),
      }));
    } catch (error) {
      notes.push(`Batch simulation unavailable on this node (${(error as Error).message.slice(0, 120)}); simulating calls one by one`);
    }
  }

  if (method !== "batch") {
    method = "per-call";
    if (calls.length > 1 && external) notes.push("Calls were simulated independently; a call that depends on an earlier call in the batch may show a false failure");
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      if (isSelfCall(vault, c)) continue;
      results[i] = await singleCall(provider, vault, c, i);
    }
  }

  // Configuration changes: run each as the vault calling itself.
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i]!;
    if (!isSelfCall(vault, c)) continue;
    const firstFailure = results.findIndex((r, j) => j < i && r.outcome === "failed");
    if (method === "batch" && firstFailure !== -1) continue;
    results[i] = await singleCall(provider, vault, c, i);
    // A failed self-call PRECEDED by another self-call is not a prediction (Autha LVT-10): the
    // vault will have applied the earlier change before this one runs, and this per-call check
    // did not. The honest LVT-H8 batch is the live case — [setImplementationRegistry(0),
    // upgradeTo(x)] showed "failed: UnknownImplementation", which read as "the registry will
    // stop this" while on chain the first call clears the registry and the upgrade RUNS. A
    // false "this will fail" is worse than no answer, so the answer is withheld, never a pass.
    if (results[i]!.outcome === "failed" && calls.slice(0, i).some((e) => isSelfCall(vault, e))) {
      notes.push(
        `Call #${i + 1} failed when checked against the CURRENT settings, but configuration changes earlier in this batch will have been applied by the time it runs on chain; this result is not predictive and is reported as not run`,
      );
      results[i] = { index: i, outcome: "not-run", gasUsed: null, returnData: null, error: null };
    }
  }
  if (calls.some((c) => isSelfCall(vault, c))) {
    notes.push("Configuration changes were checked against the current settings; changes earlier in the same batch are not applied first");
  }

  const firstFailed = results.find((r) => r.outcome === "failed");
  const gas = results.reduce<bigint | null>((sum, r) => (r.gasUsed === null ? sum : (sum ?? 0n) + r.gasUsed), null);
  return {
    method,
    success: !firstFailed,
    calls: results,
    balanceChanges,
    gasUsed: gas,
    error: firstFailed?.error ?? null,
    notes,
  };
}

async function singleCall(provider: Provider, vault: Address, c: Call, index: number): Promise<CallSimulation> {
  const tx = { from: vault, to: c.target, data: c.data, value: c.value };
  try {
    const [returnData, gasUsed] = await Promise.all([
      provider.call(tx),
      provider.estimateGas(tx).catch(() => null),
    ]);
    return { index, outcome: "ok", gasUsed, returnData, error: null };
  } catch (error) {
    const data = revertDataOf(error);
    return {
      index,
      outcome: "failed",
      gasUsed: null,
      returnData: data,
      error: decodeError(data) ?? { name: "Revert", args: [], message: (error as Error).message.slice(0, 200) },
    };
  }
}

/**
 * Definitive check for a proposal that is ready: `eth_call` of `execute(id)` from a signer runs the
 * vault's real code, including approvals, timelock, AI gate, policy and budgets.
 */
export async function simulateExecution(provider: Provider, vault: Address, id: bigint, from: Address): Promise<SimulationResult> {
  const data = accountInterface.encodeFunctionData("execute", [id]);
  try {
    const [, gas] = await Promise.all([
      provider.call({ from, to: vault, data }),
      provider.estimateGas({ from, to: vault, data }).catch(() => null),
    ]);
    return { method: "execute", success: true, calls: [], balanceChanges: [], gasUsed: gas, error: null, notes: [] };
  } catch (error) {
    const decoded = decodeError(revertDataOf(error));
    return {
      method: "execute",
      success: false,
      calls: [],
      balanceChanges: [],
      gasUsed: null,
      error: decoded ?? { name: "Revert", args: [], message: (error as Error).message.slice(0, 200) },
      notes: [],
    };
  }
}
