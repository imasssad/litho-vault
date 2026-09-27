import { formatUnits, getAddress, isAddress, parseUnits } from "ethers";

export function shortAddress(address: string, chars = 4): string {
  if (!isAddress(address)) return address;
  const a = getAddress(address);
  return `${a.slice(0, 2 + chars)}…${a.slice(-chars)}`;
}

export function formatAmount(value: bigint, decimals = 18, maxFraction = 6): string {
  const text = formatUnits(value, decimals);
  const [whole, fraction = ""] = text.split(".");
  const trimmed = fraction.slice(0, maxFraction).replace(/0+$/, "");
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return trimmed ? `${grouped}.${trimmed}` : grouped;
}

/** Parses a user-entered decimal amount; throws a readable error. */
export function parseAmount(text: string, decimals = 18): bigint {
  const clean = text.trim().replace(/,/g, "");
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
  return new Date(n * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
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
