import { formatUnits, parseUnits } from "ethers";
import { shortAccount } from "./address";

/** Shortened address for text (summaries, warnings, history): `litho1abcd…wxyz`, as shown everywhere. */
export function shortAddress(address: string, chars = 4): string {
  return shortAccount(address, chars);
}

export function formatAmount(value: bigint, decimals = 18, maxFraction = 6): string {
  const text = formatUnits(value, decimals);
  const [whole, fraction = ""] = text.split(".");
  const trimmed = fraction.slice(0, maxFraction).replace(/0+$/, "");
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return trimmed ? `${grouped}.${trimmed}` : grouped;
}

/**
 * A token amount with its symbol. Decimals come from token contracts or configuration, so where
 * ethers cannot scale by them (more than 80) the amount is shown in base units instead of throwing.
 */
export function formatTokenUnits(value: bigint, decimals: number, symbol?: string): string {
  const unit = symbol ? ` ${symbol}` : "";
  try {
    return `${formatUnits(value, decimals)}${unit}`;
  } catch {
    return `${value}${unit} base units`;
  }
}

/** Parses a user-entered decimal amount; throws a readable error. */
export function parseAmount(text: string, decimals = 18): bigint {
  const trimmed = text.trim();
  // Commas only as thousands separators ("1,234.5"); a decimal comma ("0,5") must not become 5.
  if (trimmed.includes(",") && !/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(trimmed)) {
    throw new Error("Use a period for decimals, such as 0.5; commas may only separate thousands, as in 1,234.5");
  }
  const clean = trimmed.replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(clean)) throw new Error("Enter a number such as 1.5");
  const [, fraction = ""] = clean.split(".");
  if (fraction.length > decimals) throw new Error(`At most ${decimals} decimal places`);
  return parseUnits(clean, decimals);
}

export function formatDuration(seconds: number | bigint): string {
  let s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return "no delay";
  const parts: string[] = [];
  const units: [number, string][] = [
    [86_400, "day"],
    [3_600, "hour"],
    [60, "minute"],
    [1, "second"],
  ];
  for (const [size, name] of units) {
    const n = Math.floor(s / size);
    if (n > 0) {
      parts.push(`${n} ${name}${n === 1 ? "" : "s"}`);
      s -= n * size;
    }
    if (parts.length === 2) break;
  }
  return parts.join(" ");
}

export function formatTimestamp(seconds: number | bigint): string {
  const n = Number(seconds);
  if (!n) return "never";
  // uint64 timestamps (e.g. an expiry of type(uint64).max) reach far past what Date can hold.
  const date = new Date(n * 1000);
  if (Number.isNaN(date.getTime())) return "far future";
  return date.toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

/** "in 3 hours" / "2 days ago", relative to `now` (seconds). */
export function formatRelative(target: number | bigint, now: number | bigint): string {
  const diff = Number(target) - Number(now);
  if (diff === 0) return "now";
  const text = formatDuration(Math.abs(diff));
  return diff > 0 ? `in ${text}` : `${text} ago`;
}

export function parseDuration(text: string): number {
  const match = text.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(s|sec|seconds?|m|min|minutes?|h|hours?|d|days?)?$/);
  if (!match) throw new Error("Enter a duration such as 2d, 12h or 30m");
  const n = Number(match[1]);
  const unit = match[2] ?? "s";
  const factor = unit.startsWith("d") ? 86_400 : unit.startsWith("h") ? 3_600 : unit.startsWith("m") ? 60 : 1;
  const seconds = Math.round(n * factor);
  if (!Number.isSafeInteger(seconds)) throw new Error("Duration too large");
  return seconds;
}
