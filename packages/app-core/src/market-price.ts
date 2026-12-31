/**
 * What a Lithosphere asset is worth in USD, from Ignite's own order book.
 *
 * Two assets use this: LAX, the Lithic token a vault can hold, and LITHO, the native currency
 * every fiat figure in the app rests on. Both were numbers typed into fx.ts and both drifted.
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

/** Per-symbol, because two assets are priced here and one must not serve the other's number. */
const cached = new Map<string, { at: number; price: LaxPrice }>();
const inFlight = new Map<string, Promise<LaxPrice>>();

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

/** A dollar-quoted market in `symbol` that actually traded, from the ticker list. */
function fromTickers(tickers: unknown, symbol: string): LaxPrice | null {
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
    if (base === symbol && ANCHORS.has(target)) return { usd: last, source: "market", market };
    // USDT_LAX: one USDT buys `last` LAX, so one LAX is 1 / last.
    if (target === symbol && ANCHORS.has(base)) return { usd: 1 / last, source: "market", market };
  }
  return null;
}

/** The mid of a resting book, for a dollar-quoted `symbol` market that has not traded today. */
async function fromQuietBooks(symbol: string): Promise<LaxPrice | null> {
  const pairs = await getJson("/v1/market-data/pairs");
  if (!Array.isArray(pairs)) return null;

  const dollarQuoted = (pairs as Record<string, unknown>[])
    .filter((p) => {
      const base = String(p.base_currency ?? "");
      const target = String(p.target_currency ?? "");
      return (base === symbol && ANCHORS.has(target)) || (target === symbol && ANCHORS.has(base));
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
      return { usd: base === symbol ? mid : 1 / mid, source: "book", market };
    } catch {
      /* try the next book */
    }
  }
  return null;
}

/** The fallback, as a price. Never "no price": this app had a number before and still should. */
const fallbackPrice = (usd: number): LaxPrice => ({ usd, source: "peg", market: null });

/** LAX's contractual peg, as a price. */
export const pegPrice = (): LaxPrice => fallbackPrice(LAX_PEG_USD);

/**
 * One unit of `symbol` in USD. Cached for five minutes per symbol, and concurrent callers share
 * one request so a screen with several rows of the same asset does not open several books.
 *
 * `fallback` is what this resolves to when the venue cannot be reached or quotes nothing usable.
 * It is never cached: reaching the venue and finding nothing is as temporary as not reaching it,
 * and pinning a fallback for five minutes is the bug the success path below was fixed for.
 */
async function fetchPrice(symbol: string, fallback: number): Promise<LaxPrice> {
  const hit = cached.get(symbol);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.price;
  const running = inFlight.get(symbol);
  if (running) return running;

  const request = (async (): Promise<LaxPrice> => {
    try {
      const traded = fromTickers(await getJson("/v1/market-data/tickers"), symbol);
      const price = traded ?? (await fromQuietBooks(symbol));
      if (price === null) return fallbackPrice(fallback);
      cached.set(symbol, { at: Date.now(), price });
      return price;
    } catch {
      return fallbackPrice(fallback);
    } finally {
      inFlight.delete(symbol);
    }
  })();
  inFlight.set(symbol, request);
  return request;
}

/** The last price fetched for `symbol`, or its fallback. Synchronous, for render paths. */
function priceNow(symbol: string, fallback: number): LaxPrice {
  const hit = cached.get(symbol);
  return hit && Date.now() - hit.at < TTL_MS ? hit.price : fallbackPrice(fallback);
}

/** One LAX in USD. Falls back to the contractual peg. */
export const fetchLaxPrice = (): Promise<LaxPrice> => fetchPrice("LAX", LAX_PEG_USD);

/** The last LAX price fetched, or the peg if none has been. Synchronous, for render paths. */
export const laxPriceNow = (): LaxPrice => priceNow("LAX", LAX_PEG_USD);

/**
 * What one LITHO was worth at the token generation event, and the floor this falls back to when
 * Ignite cannot be reached.
 *
 * It replaces a hardcoded 8.82 that every fiat figure in the app rested on. LITHO is traded, and
 * by 2026-12-13 Ignite's books had it at $6.8054 — 8.82 overstated a treasury by 29.6%, which on
 * a 2,013 LITHO vault is $17,755 shown against $13,699 held. A constant cannot track a market, so
 * the number below is only the offline floor now; priceBasis() says which of the two is in play.
 */
export const LITHO_TGE_USD = 6.8;

/** One LITHO in USD, from Ignite. Falls back to the TGE price. */
export const fetchLithoPrice = (): Promise<LaxPrice> => fetchPrice("LITHO", LITHO_TGE_USD);

/** The last LITHO price fetched, or the TGE price if none has been. Synchronous, for render. */
export const lithoPriceNow = (): LaxPrice => priceNow("LITHO", LITHO_TGE_USD);

/**
 * What one DGN is worth when Ignite has nothing to say, which today is always.
 *
 * DGN is not traded there: on 2026-12-30 `/v1/market-data/pairs` listed 39 markets and
 * `/v1/market-data/tickers` 10, and DGN was in neither. So this is a figure supplied for the
 * token rather than one read off a book, and `dgnPriceBasis` says exactly that wherever the
 * number is shown. It goes through the same fetch as LAX and LITHO on purpose: the day a DGN
 * market lists, the real price is picked up with no further change here.
 */
export const DGN_LIST_USD = 0.03;

/** One DGN in USD, from Ignite if it ever lists one. Falls back to the supplied figure. */
export const fetchDgnPrice = (): Promise<LaxPrice> => fetchPrice("DGN", DGN_LIST_USD);

/** The last DGN price fetched, or the supplied figure if none has been. Synchronous, for render. */
export const dgnPriceNow = (): LaxPrice => priceNow("DGN", DGN_LIST_USD);

/** Where the LAX figure came from, in one line, to sit beside it. */
export function laxPriceBasis(price: LaxPrice): string {
  if (price.source === "peg") {
    return `LAX at its contractual peg of $${LAX_PEG_USD.toFixed(3)} — Ignite could not be reached.`;
  }
  const how = price.source === "book" ? "the resting book on" : "the last trade on";
  return `LAX at $${price.usd.toFixed(4)}, from ${how} Ignite's ${price.market} market.`;
}

/**
 * Where the DGN figure came from, in one line, to sit beside it.
 *
 * `source: "peg"` is LAX's word for its contractual floor; for DGN the same branch means only
 * that nothing quoted it, so this must not borrow LAX's sentence. A number somebody set is a
 * weaker claim than a market, and the line a reader sees has to be the weaker one.
 */
export function dgnPriceBasis(price: LaxPrice): string {
  if (price.source === "peg") {
    return `DGN at $${DGN_LIST_USD.toFixed(2)}, a figure set in this app rather than quoted — DGN is not traded on Ignite.`;
  }
  const how = price.source === "book" ? "the resting book on" : "the last trade on";
  return `DGN at $${price.usd.toFixed(4)}, from ${how} Ignite's ${price.market} market.`;
}

/** Test seam — drops the cache so a test can control what the next call sees. */
export function __resetLaxPriceForTests(): void {
  cached.clear();
  inFlight.clear();
}
