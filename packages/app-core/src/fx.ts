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

import { fetchDgnPrice, fetchLaxPrice, fetchLithoPrice, LITHO_TGE_USD, lithoPriceNow } from "./market-price";

export const FX_CURRENCIES = ["USD", "EUR", "GBP", "JPY", "BTC", "LAX"] as const;
export type DisplayCurrency = (typeof FX_CURRENCIES)[number];

/**
 * What one LAX is worth in USD lives in market-price.ts now.
 *
 * It was a fixed peg typed in here (1.001). LAX is traded, and the peg and the book drift: Ignite
 * said 1.0044 on 2026-12-13. The live price leads and the peg is the floor, so this file asks for
 * it rather than holding a number of its own. The offline guarantee the constant carried is kept —
 * fetchLaxPrice falls back to the peg, so LAX still resolves without a network and still never
 * silently becomes USD.
 */

/**
 * What one LITHO is worth in USD, right now.
 *
 * This was a hardcoded 8.82 -- "the client-set placeholder until an oracle lands", mirroring
 * HARD_PRICES.LITHO in Thanos Wallet. The oracle is here: LITHO is traded, and on 2026-12-13
 * Ignite's books had it at $6.8054. The placeholder overstated every treasury in the app by
 * 29.6%, which on a 2,013 LITHO vault read $17,755 against $13,699 actually held.
 *
 * Synchronous because every fiat figure in the app is rendered synchronously. It reads whatever
 * the last fetch left behind (initMarketPrices on boot, refreshed per TTL), and falls back to the
 * TGE price when nothing has been fetched or Ignite cannot be reached. priceBasis() says which.
 */
export function lithoUsd(): number {
  return lithoPriceNow().usd;
}

/**
 * The offline floor, kept exported because callers that must not depend on a network read still
 * need a number. NOT the live price -- call lithoUsd() for that.
 */
export const LITHO_USD = LITHO_TGE_USD;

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

/** Tell every view to re-read what it renders: the currency changed, or a price arrived. */
function notifyFx(): void {
  for (const fn of _subs) {
    try {
      fn();
    } catch {
      /* a subscriber's failure is not this engine's problem */
    }
  }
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
  return formatFiat((Number.isFinite(litho) ? litho : 0) * lithoUsd());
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
 * USD per unit of a Lithic token, by symbol: whatever the caller has managed to price.
 *
 * A map rather than one number, because there is more than one priced Lithic token now. It was
 * `laxUsd` while LAX was the only one, and the day DGN arrived that parameter would have had to
 * become `laxUsd, dgnUsd` and then the next one too; a symbol a caller cannot price is simply
 * left out, which is the same thing as passing null for it.
 */
export type LithicPrices = Readonly<Partial<Record<string, number | null | undefined>>>;

/**
 * A priced Lithic holding in USD, or null when nothing can price it.
 *
 * A token with no entry in `prices` returns null so the UI can say "no price feed" rather than
 * print a zero, which reads as "this is worth nothing". What the number RESTS on is a separate
 * question from whether there is one: both LAX and DGN resolve here even with Ignite unreachable,
 * one to its contractual peg and one to a figure set in the app, and the basis line beside the
 * figure is what tells those apart.
 *
 * Structurally typed on purpose: LithicHolding lives in hooks.ts, which pulls in React, and this
 * module is imported by code that must stay free of it.
 */
export function lithicHoldingUsd(
  holding: { token: { symbol: string; decimals: number }; balance: bigint },
  prices: LithicPrices,
): number | null {
  const usd = prices[holding.token.symbol];
  if (usd == null || !Number.isFinite(usd)) return null;
  return (Number(holding.balance) / 10 ** holding.token.decimals) * usd;
}

/**
 * What a vault is worth: its LITHO, plus every Lithic balance that can be priced.
 *
 * One implementation because two screens show this same figure for the same vault -- the card on
 * Overview and the stat in the vault header -- and they sat on separate arithmetic. The card
 * started counting Lithic balances and the header did not, so the same vault read $44.10 at the
 * top of the page and $295.70 immediately below it. Whatever is excluded here is excluded in both.
 */
export function vaultTotalUsd(
  balanceWei: bigint,
  holdings: readonly { token: { symbol: string; decimals: number }; balance: bigint }[],
  prices: LithicPrices,
): number {
  return (
    lithoFromWei(balanceWei) * lithoUsd()
    + holdings.reduce((sum, h) => sum + (lithicHoldingUsd(h, prices) ?? 0), 0)
  );
}

/**
 * Where the number came from, in one line, for the UI to show beside a converted total. The rate
 * is configured rather than quoted by a market, and a custody dashboard should say so instead of
 * letting a placeholder read as a valuation.
 */
export function priceBasis(): string {
  const price = lithoPriceNow();
  // Two different claims, and the UI must not make the stronger one on the weaker footing. A
  // configured rate is a placeholder; a book is a market. This line is the only thing telling a
  // reader which number sits under a treasury total, so it names the market when there is one.
  const base =
    price.source === "peg"
      ? `LITHO at its TGE price of $${LITHO_TGE_USD.toFixed(2)}, not a live market price. Ignite could not be reached`
      : `LITHO at $${price.usd.toFixed(4)}, from ${price.source === "book" ? "the resting book on" : "the last trade on"} Ignite's ${price.market} market`;
  return _code === "USD" ? `${base}.` : `${base}, converted to ${_code}.`;
}

/**
 * priceBasis(), plus the fact that this particular figure covers LITHO alone.
 *
 * The vault list totals LITHO across vaults and nothing else -- pricing every vault's Lithic
 * balances would mean a gateway read per token per vault on a dashboard that already loads N
 * summaries. A figure that quietly omits part of a treasury should say so rather than be read as
 * the whole of it, which is what "Total in your vaults" invited once the vault's own screens
 * started counting more than this does.
 */
export function lithoOnlyPriceBasis(): string {
  return `${priceBasis()} This figure covers LITHO only; Lithic balances are shown on each vault's own page.`;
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
    // Fetched, not read from cache. laxPriceNow() only reports what a previous call left behind,
    // so on a page where nothing had priced LAX yet this sat at the peg permanently -- and beside
    // an Overview that had fetched a live price, the same holding showed two different values.
    // fetchLaxPrice falls back to the peg itself when Ignite cannot be reached, so the guarantee
    // above still holds: this resolves offline and never silently becomes USD.
    _code = "LAX";
    _rate = 1 / (await fetchLaxPrice()).usd;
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
  notifyFx();
  return _code;
}

/** Boot: restore the persisted preference and activate it. */
/**
 * Fetch the prices every fiat figure rests on, then tell the views so they repaint.
 *
 * LITHO's price is read synchronously all over the app, so something has to put it in the cache
 * before the first render settles; this is that something. Failure is silent on purpose -- each
 * price falls back on its own, and a dashboard that refuses to render because a market is down is
 * worse than one showing the floor and saying so.
 */
export async function initMarketPrices(): Promise<void> {
  await Promise.allSettled([fetchLithoPrice(), fetchLaxPrice(), fetchDgnPrice()]);
  notifyFx();
}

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
