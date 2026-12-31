// What one LAX is worth decides a quarter of the headline figure on a vault holding LAX, and the
// whole of the LAX display currency. It arrived with no tests of its own, so these cover the
// decisions that change the number: which market is believed, in what order, what happens when
// the venue answers but has nothing quotable, and what is allowed to be remembered.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetLaxPriceForTests, DGN_LIST_USD, dgnPriceBasis, fetchDgnPrice, fetchLaxPrice, IGNITE_API_BASE, LAX_PEG_USD } from "../src/market-price";

/** Answers for paths under the market-data host; anything unlisted 404s. */
function serve(routes: Record<string, unknown>) {
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    expect(url.startsWith(IGNITE_API_BASE), `asked for ${url}`).toBe(true);
    const path = url.slice(IGNITE_API_BASE.length);
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    if (key === undefined) return new Response("no", { status: 404 });
    const body = routes[key];
    if (body instanceof Error) throw body;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const ticker = (id: string, base: string, target: string, last: string) => ({
  ticker_id: id,
  base_currency: base,
  target_currency: target,
  last_price: last,
});

beforeEach(() => __resetLaxPriceForTests());
afterEach(() => vi.unstubAllGlobals());

describe("pricing LAX from a market that traded", () => {
  it("reads a dollar-quoted market the right way round", async () => {
    serve({ "/v1/market-data/tickers": [ticker("LAX_USDC", "LAX", "USDC", "1.25")] });
    await expect(fetchLaxPrice()).resolves.toEqual({ usd: 1.25, source: "market", market: "LAX_USDC" });
  });

  it("inverts a market quoted the other way round", async () => {
    // USDT_LAX: one USDT buys 0.8 LAX, so one LAX is $1.25 -- not $0.80.
    serve({ "/v1/market-data/tickers": [ticker("USDT_LAX", "USDT", "LAX", "0.8")] });
    const price = await fetchLaxPrice();
    expect(price.usd).toBeCloseTo(1.25, 12);
    expect(price.market).toBe("USDT_LAX");
  });

  it("ignores markets that are not dollar-quoted", async () => {
    // Ignite quotes most of its book in LAX (HEX_LAX, ONE_LAX...). Those say nothing about what a
    // LAX is worth in dollars, and reading one as if it did is how LAX ends up priced in HEX.
    serve({
      "/v1/market-data/tickers": [ticker("HEX_LAX", "HEX", "LAX", "42"), ticker("LAX_USDC", "LAX", "USDC", "1.25")],
      "/v1/market-data/pairs": [],
    });
    await expect(fetchLaxPrice()).resolves.toMatchObject({ usd: 1.25, market: "LAX_USDC" });
  });

  it("picks the same market however the venue orders its answer", async () => {
    // Two readers must not see two prices for the same moment because the API shuffled its rows.
    const rows = [ticker("USDC_LAX", "USDC", "LAX", "0.5"), ticker("LAX_USDT", "LAX", "USDT", "1.25")];
    serve({ "/v1/market-data/tickers": rows });
    const first = await fetchLaxPrice();
    __resetLaxPriceForTests();
    serve({ "/v1/market-data/tickers": [...rows].reverse() });
    await expect(fetchLaxPrice()).resolves.toEqual(first);
    expect(first.market).toBe("LAX_USDT"); // sorts before USDC_LAX
  });

  it("skips a market with no usable last price rather than treating it as free", async () => {
    serve({
      "/v1/market-data/tickers": [ticker("LAX_USDC", "LAX", "USDC", "0"), ticker("LAX_USDT", "LAX", "USDT", "1.25")],
      "/v1/market-data/pairs": [],
    });
    await expect(fetchLaxPrice()).resolves.toMatchObject({ usd: 1.25, market: "LAX_USDT" });
  });
});

describe("pricing LAX from a resting book when nothing traded", () => {
  const pairs = [
    { ticker_id: "HEX_LAX", base_currency: "HEX", target_currency: "LAX" },
    { ticker_id: "LAX_USDC", base_currency: "LAX", target_currency: "USDC" },
  ];

  it("uses the mid of the book when the ticker list is empty", async () => {
    // The case this fallback was written for: /tickers lists only markets that traded in the last
    // 24 hours, so on a quiet day every dollar-quoted LAX market drops out of it.
    serve({
      "/v1/market-data/tickers": [],
      "/v1/market-data/pairs": pairs,
      "/v1/market-data/orderbook": { bids: [["1.20", "10"]], asks: [["1.30", "10"]] },
    });
    await expect(fetchLaxPrice()).resolves.toEqual({ usd: 1.25, source: "book", market: "LAX_USDC" });
  });

  it("falls to the peg rather than reading an empty book as a price of zero", async () => {
    serve({
      "/v1/market-data/tickers": [],
      "/v1/market-data/pairs": pairs,
      "/v1/market-data/orderbook": { bids: [], asks: [] },
    });
    await expect(fetchLaxPrice()).resolves.toEqual({ usd: LAX_PEG_USD, source: "peg", market: null });
  });

  it("refuses a crossed book, which is a venue bug rather than a price", async () => {
    serve({
      "/v1/market-data/tickers": [],
      "/v1/market-data/pairs": pairs,
      "/v1/market-data/orderbook": { bids: [["2.00", "10"]], asks: [["1.00", "10"]] },
    });
    await expect(fetchLaxPrice()).resolves.toMatchObject({ source: "peg" });
  });

  it("takes the one side a half-quoted book does have", async () => {
    serve({
      "/v1/market-data/tickers": [],
      "/v1/market-data/pairs": pairs,
      "/v1/market-data/orderbook": { bids: [["1.10", "10"]], asks: [] },
    });
    await expect(fetchLaxPrice()).resolves.toMatchObject({ usd: 1.1, source: "book" });
  });
});

describe("the peg is the floor, and is never mistaken for a quote", () => {
  it("falls to the peg when the venue cannot be reached at all", async () => {
    serve({ "/v1/market-data/tickers": new Error("ENOTFOUND") });
    await expect(fetchLaxPrice()).resolves.toEqual({ usd: LAX_PEG_USD, source: "peg", market: null });
  });

  it("never reports 'no price', so a caller always has a number", async () => {
    serve({});
    const price = await fetchLaxPrice();
    expect(price.usd).toBeGreaterThan(0);
    expect(price.source).toBe("peg");
  });
});

describe("what may be remembered", () => {
  it("serves a real price from cache instead of asking twice", async () => {
    const fetchMock = serve({ "/v1/market-data/tickers": [ticker("LAX_USDC", "LAX", "USDC", "1.25")] });
    await fetchLaxPrice();
    const after = fetchMock.mock.calls.length;
    await expect(fetchLaxPrice()).resolves.toMatchObject({ usd: 1.25 });
    expect(fetchMock.mock.calls.length).toBe(after);
  });

  it("does NOT pin the peg for the cache's lifetime when the venue is down", async () => {
    // A five-minute window of wrong prices after one failed request. The catch path says it does
    // not cache; the success path reached with nothing quotable used to, by another route.
    serve({ "/v1/market-data/tickers": new Error("down") });
    await expect(fetchLaxPrice()).resolves.toMatchObject({ source: "peg" });
    serve({ "/v1/market-data/tickers": [ticker("LAX_USDC", "LAX", "USDC", "1.25")] });
    await expect(fetchLaxPrice()).resolves.toMatchObject({ usd: 1.25, source: "market" });
  });

  it("does NOT pin the peg when the venue answers but quotes nothing", async () => {
    serve({ "/v1/market-data/tickers": [], "/v1/market-data/pairs": [] });
    await expect(fetchLaxPrice()).resolves.toMatchObject({ source: "peg" });
    serve({ "/v1/market-data/tickers": [ticker("LAX_USDC", "LAX", "USDC", "1.25")] });
    await expect(fetchLaxPrice()).resolves.toMatchObject({ usd: 1.25, source: "market" });
  });

  it("opens one request for concurrent callers, not one per LAX row on the screen", async () => {
    const fetchMock = serve({ "/v1/market-data/tickers": [ticker("LAX_USDC", "LAX", "USDC", "1.25")] });
    const prices = await Promise.all([fetchLaxPrice(), fetchLaxPrice(), fetchLaxPrice()]);
    expect(prices.every((p) => p.usd === 1.25)).toBe(true);
    expect(fetchMock.mock.calls.length).toBe(1);
  });

  it("asks again after a failure instead of wedging on the dead request", async () => {
    // inFlight is cleared in a finally, so a rejected request must not be what every later caller
    // awaits for the life of the page.
    serve({ "/v1/market-data/tickers": new Error("down") });
    await fetchLaxPrice();
    const fetchMock = serve({ "/v1/market-data/tickers": [ticker("LAX_USDC", "LAX", "USDC", "1.25")] });
    await expect(fetchLaxPrice()).resolves.toMatchObject({ usd: 1.25 });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
  });
});

describe("the request itself", () => {
  it("is cancellable, and an abort leaves the pricer usable rather than wedged", async () => {
    // A venue that accepts the connection and then never answers: without a signal on the request
    // the promise stays pending forever and, because inFlight is only cleared when it settles,
    // every later caller awaits that same dead promise and the row sits on "Pricing…" for the life
    // of the page. The 8s deadline itself is AbortSignal.timeout's, on a host timer that fake
    // timers do not drive, so what is asserted here is that the request carries a signal at all
    // and that firing it ends in the peg.
    const seen: (AbortSignal | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: unknown, init?: { signal?: AbortSignal }) => {
        seen.push(init?.signal);
        return Promise.reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
      }),
    );
    await expect(fetchLaxPrice()).resolves.toMatchObject({ source: "peg", market: null });
    expect(seen[0]).toBeInstanceOf(AbortSignal);

    // Not wedged: the next render gets a real price.
    serve({ "/v1/market-data/tickers": [ticker("LAX_USDC", "LAX", "USDC", "1.25")] });
    await expect(fetchLaxPrice()).resolves.toMatchObject({ usd: 1.25, source: "market" });
  });
});

describe("pricing DGN, which no venue quotes", () => {
  it("falls back to the figure set here when Ignite trades everything but DGN", async () => {
    // The real shape of the answer on 2026-12-30: a full book, none of it DGN. The old bug this
    // guards against is reading SOMEONE ELSE's market because the symbol was never matched --
    // a LAX market would price DGN at a dollar if the filter were dropped.
    serve({
      "/v1/market-data/tickers": [ticker("LAX_USDC", "LAX", "USDC", "1.0044"), ticker("HEX_LAX", "HEX", "LAX", "42")],
      "/v1/market-data/pairs": [],
    });
    await expect(fetchDgnPrice()).resolves.toEqual({ usd: DGN_LIST_USD, source: "peg", market: null });
    expect(DGN_LIST_USD).toBe(0.03);
  });

  it("prices DGN from a real market the day one lists, with no further change here", async () => {
    serve({ "/v1/market-data/tickers": [ticker("DGN_USDC", "DGN", "USDC", "0.041")] });
    await expect(fetchDgnPrice()).resolves.toEqual({ usd: 0.041, source: "market", market: "DGN_USDC" });
  });

  it("does not let one asset's price serve the other", async () => {
    serve({
      "/v1/market-data/tickers": [ticker("LAX_USDC", "LAX", "USDC", "1.25"), ticker("DGN_USDT", "DGN", "USDT", "0.05")],
      "/v1/market-data/pairs": [],
    });
    await expect(fetchLaxPrice()).resolves.toMatchObject({ usd: 1.25, market: "LAX_USDC" });
    await expect(fetchDgnPrice()).resolves.toMatchObject({ usd: 0.05, market: "DGN_USDT" });
  });

  it("says where the figure came from, and never calls a number somebody set a market price", () => {
    const set = dgnPriceBasis({ usd: DGN_LIST_USD, source: "peg", market: null });
    expect(set).toContain("$0.03");
    expect(set).toContain("set in this app rather than quoted");
    // LAX's fallback is a CONTRACTUAL peg and says so; DGN's is not, and must not borrow the word.
    expect(set).not.toContain("peg");
    const quoted = dgnPriceBasis({ usd: 0.041, source: "market", market: "DGN_USDC" });
    expect(quoted).toContain("DGN_USDC");
    expect(quoted).toContain("the last trade on");
  });
});
