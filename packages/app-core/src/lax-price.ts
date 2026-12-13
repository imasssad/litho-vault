/**
 * What one LAX is worth in USD, from Ignite's own order book.
 *
 * LAX used to be a number typed into fx.ts (1.001, the contractual peg). It is traded, so the
 * peg and the market drift apart: on 2026-12-13 the book said 1.0044, four tenths of a percent
 * above the peg — small per unit, $77 on the 22,500 LAX this screen was built against.
 *
 * Ignite's market-data routes need no key and are NOT region-checked, so this works from a
 * browser anywhere. (Its /v1/markets and trading routes ARE region-checked — never price from
 * those: the number would depend on where the reader is sitting.)
 *
 * Two steps, because one is not enough. `/tickers` lists only markets that traded in the last
 * 24 hours, so on a quiet day every dollar-quoted LAX market drops out of it and LAX looks
 * unpriced — that is exactly what happened on 2026-12-13, taking LITHO with it an hour later.
 * The books stay quoted through all of it, so the mid of a resting book stands in for a trade.
 *
 * The peg remains the floor: if Ignite cannot be reached at all, LAX is worth LAX_PEG_USD, which
 * is what this app assumed before. It never falls back to "no price", and never to USD.
 */

/** The public market-data host. No auth, no geo-check. */
export const IGNITE_API_BASE = "https://api.ignite.trade";

/** Ignite values USDT and USDC at USD 1 by its own accounting, so they anchor the conversion. */
const ANCHORS = new Set(["USDT", "USDC"]);

/**
 * The contractual peg, used only when Ignite is unreachable. This was the whole story before —
 * see the git history of fx.ts, where it sat as `LAX_USD`.
 */
export const LAX_PEG_USD = 1.001;

/** How long a fetched price is trusted before it is read again. */
const TTL_MS = 5 * 60_000;

/** Where the number in hand came from, so the UI can say. */
export type LaxPriceSource = "market" | "book" | "peg";

export interface LaxPrice {
  usd: number;
  source: LaxPriceSource;
  /** The Ignite market it came from, or null for the peg. */
  market: string | null;
}

let cached: { at: number; price: LaxPrice } | null = null;
let inFlight: Promise<LaxPrice> | null = null;

const positive = (v: unknown): number | null => {
  if (typeof v !== "string" || !v.trim()) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * How long one request may take. Without it a venue that accepts the connection and then never
 * answers leaves the promise pending forever; `inFlight` is only cleared when it settles, so every
 * later caller would await the same dead promise and the row would sit on "Pricing…" for the life
 * of the page.
 */
const REQUEST_TIMEOUT_MS = 8_000;

async function getJson(path: string): Promise<unknown> {
  const res = await fetch(`${IGNITE_API_BASE}${path}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Ignite ${path} answered ${res.status}`);
  return res.json();
}

/** A dollar-quoted LAX market that actually traded, from the ticker list. */
function fromTickers(tickers: unknown): LaxPrice | null {
  if (!Array.isArray(tickers)) return null;
  // Sorted for the same reason fromQuietBooks sorts: the venue does not promise an order, and an
  // answer that depends on it means two readers can see two prices for the same moment.
  const rows = [...(tickers as Record<string, unknown>[])].sort((a, b) =>
    String(a.ticker_id ?? "").localeCompare(String(b.ticker_id ?? "")),
  );
  for (const t of rows) {
    const row = t as Record<string, unknown>;
    const last = positive(row.last_price);
    if (last === null) continue;
    const base = String(row.base_currency ?? "");
    const target = String(row.target_currency ?? "");
    const market = String(row.ticker_id ?? "");
    // LAX_USDC: one LAX buys `last` USDC.
    if (base === "LAX" && ANCHORS.has(target)) return { usd: last, source: "market", market };
    // USDT_LAX: one USDT buys `last` LAX, so one LAX is 1 / last.
    if (target === "LAX" && ANCHORS.has(base)) return { usd: 1 / last, source: "market", market };
  }
  return null;
}

/** The mid of a resting book, for a dollar-quoted LAX market that has not traded today. */
async function fromQuietBooks(): Promise<LaxPrice | null> {
  const pairs = await getJson("/v1/market-data/pairs");
  if (!Array.isArray(pairs)) return null;

  const dollarQuoted = (pairs as Record<string, unknown>[])
    .filter((p) => {
      const base = String(p.base_currency ?? "");
      const target = String(p.target_currency ?? "");
      return (base === "LAX" && ANCHORS.has(target)) || (target === "LAX" && ANCHORS.has(base));
    })
    // Deterministic, so the answer never depends on the order the API served them.
    .sort((a, b) => String(a.ticker_id).localeCompare(String(b.ticker_id)));

  for (const pair of dollarQuoted) {
    const market = String(pair.ticker_id ?? "");
    if (!market) continue;
    try {
      const book = (await getJson(
        `/v1/market-data/orderbook?ticker_id=${encodeURIComponent(market)}&depth=2`,
      )) as Record<string, unknown>;
      const bids = book.bids as unknown[] | undefined;
      const asks = book.asks as unknown[] | undefined;
      const bid = positive((bids?.[0] as unknown[] | undefined)?.[0]);
      const ask = positive((asks?.[0] as unknown[] | undefined)?.[0]);
      if (bid === null && ask === null) continue; // an empty book is not a price of zero
      if (bid !== null && ask !== null && bid > ask) continue; // crossed: a venue bug, not a price
      const mid = bid !== null && ask !== null ? (bid + ask) / 2 : (bid ?? ask)!;
      if (!Number.isFinite(mid) || mid <= 0) continue;
      const base = String(pair.base_currency ?? "");
      return { usd: base === "LAX" ? mid : 1 / mid, source: "book", market };
    } catch {
      /* try the next book */
    }
  }
  return null;
}

/** The peg, as a price. Never "no price": this app had a number before and still should. */
export const pegPrice = (): LaxPrice => ({ usd: LAX_PEG_USD, source: "peg", market: null });

/**
 * One LAX in USD. Cached for five minutes, and concurrent callers share one request so a screen
 * with several LAX rows does not open several books.
 */
export async function fetchLaxPrice(): Promise<LaxPrice> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.price;
  if (inFlight) return inFlight;

  inFlight = (async (): Promise<LaxPrice> => {
    try {
      const traded = fromTickers(await getJson("/v1/market-data/tickers"));
      const price = traded ?? (await fromQuietBooks());
      // Only a real price is cached. Reaching the venue and finding nothing quotable is as
      // temporary as not reaching it at all, and the catch below already refuses to pin the peg
      // for five minutes; caching it here would have done exactly that by another route.
      if (price === null) return pegPrice();
      cached = { at: Date.now(), price };
      return price;
    } catch {
      // Unreachable venue: the peg is what this app assumed before, so it is what it falls to.
      // Not cached, so the next render tries again rather than pinning the peg for five minutes.
      return pegPrice();
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** The last price fetched, or the peg if none has been. Synchronous, for render paths. */
export function laxPriceNow(): LaxPrice {
  return cached && Date.now() - cached.at < TTL_MS ? cached.price : pegPrice();
}

/** Where the LAX figure came from, in one line, to sit beside it. */
export function laxPriceBasis(price: LaxPrice): string {
  if (price.source === "peg") {
    return `LAX at its contractual peg of $${LAX_PEG_USD.toFixed(3)} — Ignite could not be reached.`;
  }
  const how = price.source === "book" ? "the resting book on" : "the last trade on";
  return `LAX at $${price.usd.toFixed(4)}, from ${how} Ignite's ${price.market} market.`;
}

/** Test seam — drops the cache so a test can control what the next call sees. */
export function __resetLaxPriceForTests(): void {
  cached = null;
  inFlight = null;
}
