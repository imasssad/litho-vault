import { MaxUint256, getAddress } from "ethers";
import { ADMIN_SELECTORS, PROTECTIVE_FUNCTIONS, adminFunctionForSelector, isSelfCall, selectorOf } from "./calls";
import { AIMode, NATIVE_ASSET } from "./constants";
import type { Warning } from "./decode";
import { formatDuration, formatTokenUnits } from "./format";
import type { SimulationResult } from "./simulate";
import type { Address, AssetLimit, Call, Spend, VaultSnapshot } from "./types";

const TRANSFER = "0xa9059cbb";
const TRANSFER_FROM = "0x23b872dd";
const APPROVE = "0x095ea7b3";
const INCREASE_ALLOWANCE = "0x39509351";

function word(data: string, index: number): bigint | null {
  const start = 10 + index * 64;
  if (data.length < start + 64) return null;
  return BigInt(`0x${data.slice(start, start + 64)}`);
}

/** Token amount a call moves out of the vault, as PolicyGuard._tokenSpend computes it. */
export function tokenSpendOf(vault: Address, data: string): bigint {
  const selector = selectorOf(data);
  if (!selector) return 0n;
  if (selector === TRANSFER || selector === APPROVE || selector === INCREASE_ALLOWANCE) {
    return word(data, 1) ?? MaxUint256;
  }
  if (selector === TRANSFER_FROM) {
    const from = word(data, 0);
    const amount = word(data, 2);
    if (from === null || amount === null) return MaxUint256;
    return getAddress(`0x${from.toString(16).padStart(40, "0").slice(-40)}`) === getAddress(vault) ? amount : 0n;
  }
  return 0n;
}

/** Declared spends per asset, identical to PolicyGuard._collectSpends (saturating sums). */
export function collectSpends(vault: Address, calls: readonly Call[]): Spend[] {
  const totals = new Map<string, Spend>();
  const add = (asset: string, amount: bigint) => {
    const key = asset.toLowerCase();
    const current = totals.get(key);
    const sum = (current?.amount ?? 0n) + amount;
    totals.set(key, { asset: getAddress(asset), amount: sum > MaxUint256 ? MaxUint256 : sum });
  };
  for (const c of calls) {
    if (isSelfCall(vault, c)) continue;
    if (c.value !== 0n) add(NATIVE_ASSET, c.value);
    const tokenAmount = tokenSpendOf(vault, c.data);
    if (tokenAmount !== 0n) add(c.target, tokenAmount);
  }
  return [...totals.values()];
}

/** The timelock a proposal with these calls gets (TimelockGuard.delayFor). */
export function delayForCalls(snapshot: Pick<VaultSnapshot, "address" | "defaultDelay" | "selfCallDelays">, calls: readonly Call[]): bigint {
  let delay = 0n;
  let protective = true;
  for (const c of calls) {
    if (isSelfCall(snapshot.address, c)) {
      const fn = adminFunctionForSelector(selectorOf(c.data) ?? "0x");
      if (!fn || !PROTECTIVE_FUNCTIONS.includes(fn)) protective = false;
      const d = fn ? snapshot.selfCallDelays[fn] ?? 0n : 0n;
      if (d > delay) delay = d;
      if (fn === "setSelfCallDelay" && c.data.length >= 18) {
        // Changing a delay also waits for the delay being changed.
        const changed = adminFunctionForSelector(`0x${c.data.slice(10, 18)}`);
        const current = changed ? snapshot.selfCallDelays[changed] ?? 0n : 0n;
        if (current > delay) delay = current;
      }
    } else {
      protective = false;
    }
  }
  if (protective) return 0n;
  return snapshot.defaultDelay > delay ? snapshot.defaultDelay : delay;
}

export interface TargetStatus {
  denied: boolean;
  allowed: boolean;
}

export interface PolicyCheckInput {
  snapshot: VaultSnapshot;
  calls: readonly Call[];
  /** Allow/deny status for each external target (read from the vault). */
  targets: Map<string, TargetStatus>;
  /** Token decimals for readable amounts (address → decimals). */
  decimals?: Map<string, number>;
  simulation?: SimulationResult | null;
}

export interface PolicyCheck {
  spends: Spend[];
  delay: bigint;
  /** Blocking problems: the vault will refuse to create or execute the proposal. */
  violations: Warning[];
  warnings: Warning[];
}

function limitFor(snapshot: VaultSnapshot, asset: string): { limit: AssetLimit; spent: bigint } {
  if (asset === NATIVE_ASSET) return { limit: snapshot.nativeLimit, spent: snapshot.nativeSpentToday };
  const entry = snapshot.limitedAssets.find((a) => a.asset.toLowerCase() === asset.toLowerCase());
  return entry ? { limit: entry.limit, spent: entry.spentToday } : { limit: { maxPerTx: 0n, maxPerDay: 0n }, spent: 0n };
}

/**
 * Evaluates the vault's policy for a batch off-chain, to warn before anyone proposes or approves.
 * The vault enforces the same rules on-chain; this only explains them in advance.
 */
export function checkPolicy(input: PolicyCheckInput): PolicyCheck {
  const { snapshot, calls, targets } = input;
  const violations: Warning[] = [];
  const warnings: Warning[] = [];
  const name = (asset: string) => (asset === NATIVE_ASSET ? "LITHO" : asset);
  const fmt = (asset: string, amount: bigint) =>
    amount === MaxUint256 ? "unlimited" : formatTokenUnits(amount, asset === NATIVE_ASSET ? 18 : input.decimals?.get(asset.toLowerCase()) ?? 18);

  calls.forEach((c, i) => {
    if (isSelfCall(snapshot.address, c)) return;
    const status = targets.get(c.target.toLowerCase());
    if (status?.denied) {
      violations.push({ level: "danger", code: "target-denied", callIndex: i, message: `Call #${i + 1}: ${c.target} is on the vault's deny list` });
    } else if (snapshot.targetAllowlistEnabled && !status?.allowed) {
      violations.push({ level: "danger", code: "target-not-allowed", callIndex: i, message: `Call #${i + 1}: ${c.target} is not on the vault's allow list` });
    }
    if (c.target.toLowerCase() === snapshot.aiGuard.toLowerCase() || c.target.toLowerCase() === snapshot.recoveryGuard.toLowerCase()) {
      violations.push({ level: "danger", code: "guard-target", callIndex: i, message: `Call #${i + 1}: proposals cannot call the shared guards directly` });
    }
  });

  const spends = collectSpends(snapshot.address, calls);
  for (const s of spends) {
    const { limit, spent } = limitFor(snapshot, s.asset);
    if (limit.maxPerTx !== 0n && s.amount > limit.maxPerTx) {
      violations.push({
        level: "danger",
        code: "tx-limit",
        message: `${name(s.asset)}: ${fmt(s.asset, s.amount)} exceeds the per-transaction limit of ${fmt(s.asset, limit.maxPerTx)}`,
      });
    }
    if (limit.maxPerDay !== 0n) {
      const remaining = limit.maxPerDay > spent ? limit.maxPerDay - spent : 0n;
      if (s.amount > remaining) {
        warnings.push({
          level: "warning",
          code: "daily-budget",
          message: `${name(s.asset)}: ${fmt(s.asset, s.amount)} is more than today's remaining budget of ${fmt(s.asset, remaining)}; execution will fail until the budget resets (UTC midnight) unless it is raised`,
        });
      }
    }
  }

  // Outflows the calldata does not declare (swaps, bridges, transferAndCall), from the simulation.
  for (const change of input.simulation?.balanceChanges ?? []) {
    if (change.delta >= 0n) continue;
    const measured = -change.delta;
    const declared = spends.find((s) => s.asset.toLowerCase() === change.asset.toLowerCase())?.amount ?? 0n;
    if (measured > declared) {
      const limited = change.asset === NATIVE_ASSET || snapshot.limitedAssets.some((a) => a.asset.toLowerCase() === change.asset.toLowerCase());
      warnings.push({
        level: "warning",
        code: "undeclared-outflow",
        message: `The simulation shows ${fmt(change.asset, measured)} ${name(change.asset)} leaving the vault, more than the calls declare (${fmt(change.asset, declared)})${limited ? "; the vault charges the measured amount to its limits, and agent-approved execution is refused" : ""}`,
      });
    }
  }

  const delay = delayForCalls(snapshot, calls);
  if (delay > 0n) {
    warnings.push({ level: "info", code: "timelock", message: `Timelock: can be executed ${formatDuration(delay)} after it is proposed` });
  }
  if (snapshot.aiConfig.mode === AIMode.REQUIRED_REVIEW || snapshot.aiConfig.mode === AIMode.POLICY_GUARD) {
    warnings.push({ level: "info", code: "ai-required", message: "A signed AI assessment is required before execution" });
  }
  const nonBumping = [ADMIN_SELECTORS.cancel, ADMIN_SELECTORS.cancelRecovery, ADMIN_SELECTORS.approveHash];
  if (calls.some((c) => isSelfCall(snapshot.address, c) && !nonBumping.includes(selectorOf(c.data) ?? "0x"))) {
    warnings.push({
      level: "info",
      code: "epoch-bump",
      message: "Executing this configuration change invalidates all other pending proposals and recovery requests",
    });
  }
  return { spends, delay, violations, warnings };
}
