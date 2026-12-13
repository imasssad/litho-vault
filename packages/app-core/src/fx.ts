/**
 * Display-currency engine, ported from Thanos Wallet (packages/sdk-core/src/fx.ts) so the two
 * products convert and label money identically. Keep the logic in sync with it.
 *
 * All internal values stay USD; conversion happens at FORMAT time via formatFiat(). Views
 * subscribe to changes and re-render, so every figure picks up a new rate at once.
 *
 * Rates: Coinbase's public exchange-rates API (keyless) — USD to EUR/GBP/JPY/BTC in one call,
 * cached in memory and localStorage for an hour. If a rate cannot be resolved the engine falls
 * back to USD rather than showing wrong math: a vault dashboard that quietly converts at a
 * made-up rate is worse than one that says it is showing dollars.
 */

import { laxPriceNow } from "./lax-price";

export const FX_CURRENCIES = ["USD", "EUR", "GBP", "JPY", "BTC", "LAX"] as const;
export type DisplayCurrency = (typeof FX_CURRENCIES)[number];

/**
 * What one LAX is worth in USD.
 *
 * This was a fixed peg typed in here (1.001). LAX is traded, and the peg and the book drift:
 * Ignite said 1.0044 on 2026-12-13. So the live price leads and the peg is the floor — see
 * lax-price.ts, which fetches it and falls back to LAX_PEG_USD when Ignite is unreachable.
 *
 * The offline guarantee this constant carried is kept: LAX still resolves without a network and
 * still never silently falls back to USD. It just is not stale any more.
 */
const laxUsd = (): number => laxPriceNow().usd;

/**
 * What one LITHO is worth in USD.
 *
 * A configured constant, NOT a market feed: it mirrors HARD_PRICES.LITHO in Thanos Wallet, where
 * it is recorded as the client-set placeholder until an oracle lands. Every fiat figure in this
 * app rests on it, so it is exported and labelled rather than buried: see priceBasis().
 */
export const LITHO_USD = 8.82;

const PREF_KEY = "lithovault.pref.currency";
const CACHE_KEY = "lithovault.fx.rates.v1";
const TTL_MS = 60 * 60_000;

/** `suffix` renders AFTER the number; `symbol` renders before. Mirrors Thanos Wallet. */
interface CcyMeta {
  symbol: string;
  suffix?: string;
  decimals: number;
}
const META: Record<DisplayCurrency, CcyMeta> = {
  USD: { symbol: "$", decimals: 2 },
  EUR: { symbol: "€", decimals: 2 },
  GBP: { symbol: "£", decimals: 2 },
  JPY: { symbol: "¥", decimals: 0 },
  BTC: { symbol: "₿", decimals: 6 },
  // U+2C60, prefixed like every other currency, matching Thanos Wallet.
  LAX: { symbol: "Ⱡ", decimals: 2 },
};

let _code: DisplayCurrency = "USD";
let _rate = 1; // display units per USD
const _subs = new Set<() => void>();

function storage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function getDisplayCurrency(): DisplayCurrency {
  return _code;
}

/** Subscribe to currency changes; returns an unsubscribe. */
export function subscribeFx(fn: () => void): () => void {
  _subs.add(fn);
  return () => {
    _subs.delete(fn);
  };
}

/** A USD amount as a raw number in the active currency, for callers with their own precision. */
export function convertFromUsd(nUsd: number): number {
  return (Number.isFinite(nUsd) ? nUsd : 0) * _rate;
}

/** Wrap an already-formatted number with the active currency's affix, on the correct side. */
export function withCurrencyAffix(formatted: string): string {
  const meta = META[_code];
  return meta.suffix ? `${formatted}${meta.suffix}` : `${meta.symbol}${formatted}`;
}

/** Format a USD amount in the active display currency. */
export function formatFiat(nUsd: number): string {
  const meta = META[_code];
  const v = (Number.isFinite(nUsd) ? nUsd : 0) * _rate;
  const s = v.toLocaleString("en-US", {
    minimumFractionDigits: meta.decimals,
    maximumFractionDigits: meta.decimals,
  });
  return meta.suffix ? `${s}${meta.suffix}` : `${meta.symbol}${s}`;
}

/** A LITHO amount (whole LITHO, as a decimal number) formatted in the active currency. */
export function formatLithoAsFiat(litho: number): string {
  return formatFiat((Number.isFinite(litho) ? litho : 0) * LITHO_USD);
}

/**
 * Whole LITHO from a wei-denominated balance, to six decimal places.
 *
 * The division happens in BigInt and only the small result becomes a Number: `Number(wei) / 1e18`
 * would lose precision above 2^53 wei, which is well inside the range a treasury can hold. Six
 * places is far more than any currency here renders.
 */
export function lithoFromWei(wei: bigint): number {
  const MICRO = 1_000_000n;
  const WEI = 10n ** 18n;
  const sign = wei < 0n ? -1 : 1;
  const abs = wei < 0n ? -wei : wei;
  return (sign * Number((abs * MICRO) / WEI)) / 1e6;
}

/** A wei-denominated LITHO balance formatted in the active currency. */
export function formatWeiAsFiat(wei: bigint): string {
  return formatLithoAsFiat(lithoFromWei(wei));
}

/**
 * Where the number came from, in one line, for the UI to show beside a converted total. The rate
 * is configured rather than quoted by a market, and a custody dashboard should say so instead of
 * letting a placeholder read as a valuation.
 */
export function priceBasis(): string {
  const base = `LITHO at a configured rate of $${LITHO_USD.toFixed(2)}, not a live market price`;
  return _code === "USD" ? `${base}.` : `${base}, converted to ${_code}.`;
}

async function fetchRates(): Promise<Record<string, number> | null> {
  const store = storage();
  try {
    const cached = store?.getItem(CACHE_KEY);
    if (cached) {
      const { at, rates } = JSON.parse(cached) as { at: number; rates: Record<string, number> };
      if (Date.now() - at < TTL_MS) return rates;
    }
  } catch {
    /* fall through to the network */
  }
  try {
    const res = await fetch("https://api.coinbase.com/v2/exchange-rates?currency=USD");
    if (!res.ok) return staleRates();
    const json = (await res.json()) as { data?: { rates?: Record<string, string> } };
    const raw = json.data?.rates ?? {};
    const rates: Record<string, number> = {};
    for (const k of ["EUR", "GBP", "JPY", "BTC"]) {
      const v = Number.parseFloat(raw[k] ?? "");
      if (Number.isFinite(v) && v > 0) rates[k] = v;
    }
    try {
      store?.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), rates }));
    } catch {
      /* quota */
    }
    return rates;
  } catch {
    return staleRates();
  }
}

/** An expired cache beats no data when the network is down. */
function staleRates(): Record<string, number> | null {
  try {
    const cached = storage()?.getItem(CACHE_KEY);
    if (cached) return (JSON.parse(cached) as { rates: Record<string, number> }).rates;
  } catch {
    /* nothing usable */
  }
  return null;
}

/**
 * Activate a display currency. Resolves to what ACTUALLY took effect, which is USD when the rate
 * could not be resolved — so a caller can say the pick did not stick instead of silently
 * reverting, which reads as a broken picker.
 */
export async function applyDisplayCurrency(code: DisplayCurrency): Promise<DisplayCurrency> {
  if (code === "USD") {
    _code = "USD";
    _rate = 1;
  } else if (code === "LAX") {
    // Fixed peg: resolved locally, before the network path.
    _code = "LAX";
    _rate = 1 / laxUsd();
  } else {
    const rate = (await fetchRates())?.[code];
    if (Number.isFinite(rate) && (rate as number) > 0) {
      _code = code;
      _rate = rate as number;
    } else {
      _code = "USD";
      _rate = 1;
    }
  }
  try {
    storage()?.setItem(PREF_KEY, _code);
  } catch {
    /* best-effort */
  }
  for (const fn of _subs) {
    try {
      fn();
    } catch {
      /* a subscriber's failure is not this engine's problem */
    }
  }
  return _code;
}

/** Boot: restore the persisted preference and activate it. */
export async function initDisplayCurrency(): Promise<DisplayCurrency> {
  try {
    const saved = storage()?.getItem(PREF_KEY) as DisplayCurrency | null;
    if (saved && (FX_CURRENCIES as readonly string[]).includes(saved) && saved !== "USD") {
      return await applyDisplayCurrency(saved);
    }
  } catch {
    /* default */
  }
  return "USD";
}

/** Test seam: reset module state between tests. */
export function __resetFxForTests(): void {
  _code = "USD";
  _rate = 1;
  _subs.clear();
}
