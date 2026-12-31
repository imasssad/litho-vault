// The display-currency engine decides what number a signer reads before approving a transfer, so
// the cases that matter are the ones where a rate is missing or wrong: it must fall back to USD
// rather than convert at a guess, and it must never turn a wei balance into a rounded-off figure.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FX_CURRENCIES,
  LITHO_USD,
  __resetFxForTests,
  applyDisplayCurrency,
  convertFromUsd,
  formatFiat,
  formatWeiAsFiat,
  lithicHoldingUsd,
  vaultTotalUsd,
  getDisplayCurrency,
  initDisplayCurrency,
  initMarketPrices,
  lithoFromWei,
  priceBasis,
  subscribeFx,
} from "../src/fx";
import { LAX_PEG_USD, __resetLaxPriceForTests } from "../src/market-price";

/** A localStorage good enough for the engine, since jsdom is not configured for these tests. */
function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, v),
  } as Storage;
}

const rates = (over: Record<string, string> = {}) => ({
  ok: true,
  json: async () => ({ data: { rates: { EUR: "0.9", GBP: "0.8", JPY: "150", BTC: "0.000015", ...over } } }),
});

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  // LAX is priced from Ignite now, so picking it reaches the network. Default every test in this
  // file to an unreachable venue: a test that forgets to stub fetch must fall to the peg, not make
  // a real call to a market and take its figures from whatever it was trading at.
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  __resetFxForTests();
  __resetLaxPriceForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the display-currency engine", () => {
  it("starts in USD and converts one for one", () => {
    expect(getDisplayCurrency()).toBe("USD");
    expect(formatFiat(1234.5)).toBe("$1,234.50");
    expect(convertFromUsd(10)).toBe(10);
  });

  it("still resolves LAX with no network, at the peg rather than at USD", async () => {
    // This used to assert that LAX never touched the network at all. It does now -- LAX is traded,
    // and the peg and the book drift -- but the guarantee the fixed peg carried has to survive
    // that: an unreachable venue leaves LAX on the peg and never silently on dollars.
    const fetchSpy = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", fetchSpy);

    await expect(applyDisplayCurrency("LAX")).resolves.toBe("LAX");
    expect(fetchSpy).toHaveBeenCalled();
    // 1 LAX = $1.001, so a dollar is slightly less than one LAX.
    expect(LAX_PEG_USD).toBe(1.001);
    expect(convertFromUsd(1.001)).toBeCloseTo(1, 10);
    expect(formatFiat(1001)).toBe("Ⱡ1,000.00");
  });

  it("converts LAX at the traded price when the venue answers", async () => {
    // The defect this covers: applyDisplayCurrency read a cached price that nothing had filled,
    // so it sat on the peg for the life of the page -- and beside an Overview that HAD fetched,
    // the same holding showed two different values in the same currency.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify([{ ticker_id: "LAX_USDC", base_currency: "LAX", target_currency: "USDC", last_price: "1.25" }]),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await expect(applyDisplayCurrency("LAX")).resolves.toBe("LAX");
    // $1.25 to the LAX, so $1,000 is 800 LAX -- not the 999.00 the peg would have printed.
    expect(convertFromUsd(1.25)).toBeCloseTo(1, 10);
    expect(formatFiat(1000)).toBe("Ⱡ800.00");
  });

  it("converts with a fetched rate and caches it", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(rates());
    vi.stubGlobal("fetch", fetchSpy);

    await expect(applyDisplayCurrency("EUR")).resolves.toBe("EUR");
    expect(formatFiat(100)).toBe("€90.00");

    // A second pick inside the TTL is served from the cache, not the network.
    await applyDisplayCurrency("GBP");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(formatFiat(100)).toBe("£80.00");
  });

  it("falls back to USD when the rate cannot be fetched, rather than converting at a guess", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    // The caller is told what actually took effect, so it can say the pick did not stick.
    await expect(applyDisplayCurrency("EUR")).resolves.toBe("USD");
    expect(getDisplayCurrency()).toBe("USD");
    expect(formatFiat(100)).toBe("$100.00");
  });

  it("falls back to USD when the response omits the currency", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { rates: {} } }) }));
    await expect(applyDisplayCurrency("JPY")).resolves.toBe("USD");
  });

  it("refuses a nonsense rate instead of showing the number it would produce", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(rates({ EUR: "0" })));
    await expect(applyDisplayCurrency("EUR")).resolves.toBe("USD");
  });

  it("prefers a stale cached rate to no data when the network is down", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(rates()));
    await applyDisplayCurrency("EUR");

    // Age the cache past its TTL, then lose the network entirely.
    const raw = JSON.parse(localStorage.getItem("lithovault.fx.rates.v1")!) as { at: number; rates: Record<string, number> };
    localStorage.setItem("lithovault.fx.rates.v1", JSON.stringify({ ...raw, at: Date.now() - 10 * 60 * 60_000 }));
    __resetFxForTests();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    await expect(applyDisplayCurrency("EUR")).resolves.toBe("EUR");
    expect(formatFiat(100)).toBe("€90.00");
  });

  it("restores the saved pick on boot, and ignores a junk one", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(rates()));
    await applyDisplayCurrency("GBP");
    __resetFxForTests();
    await expect(initDisplayCurrency()).resolves.toBe("GBP");

    localStorage.setItem("lithovault.pref.currency", "DOGE");
    __resetFxForTests();
    await expect(initDisplayCurrency()).resolves.toBe("USD");
  });

  it("tells subscribers once per change, and stops after unsubscribe", async () => {
    const seen: string[] = [];
    const off = subscribeFx(() => seen.push(getDisplayCurrency()));
    await applyDisplayCurrency("LAX");
    off();
    await applyDisplayCurrency("USD");
    expect(seen).toEqual(["LAX"]);
  });

  it("offers every currency the picker shows", () => {
    expect([...FX_CURRENCIES]).toEqual(["USD", "EUR", "GBP", "JPY", "BTC", "LAX"]);
  });
});

describe("turning a wei balance into money", () => {
  it("does not lose precision on a balance larger than a double can hold exactly", () => {
    // 12,345,678.9 LITHO in wei is far beyond 2^53, so Number(wei) / 1e18 would drift.
    const wei = 12_345_678_900_000n * 10n ** 12n;
    expect(lithoFromWei(wei)).toBe(12_345_678.9);
  });

  it("falls back to the TGE price when no market price has been fetched", () => {
    // LITHO used to be a hardcoded 8.82 and this asserted that figure outright. It is a market
    // price now, so what a test with no network can pin is the FALLBACK -- and it is derived from
    // the constant rather than written out, because a literal here is exactly what went stale:
    // 8.82 against a market at 6.8054 overstated every treasury in the app by about 30%.
    expect(formatWeiAsFiat(10n ** 18n)).toBe(`$${LITHO_USD.toFixed(2)}`);
    // The dashboard figure from a real vault list: 305.194 LITHO.
    const expected = (305.194 * LITHO_USD).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    expect(formatWeiAsFiat(305_194_000_000_000_000_000n)).toBe(`$${expected}`);
  });

  it("uses the market price once one has been fetched, not the fallback", () => {
    // The point of the change: a quoted venue has to move every fiat figure in the app.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify([{ ticker_id: "LITHO_USDC", base_currency: "LITHO", target_currency: "USDC", last_price: "6.8054" }]),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    // Before the fetch: the floor.
    expect(formatWeiAsFiat(10n ** 18n)).toBe(`$${LITHO_USD.toFixed(2)}`);
    return initMarketPrices().then(() => {
      expect(formatWeiAsFiat(10n ** 18n)).toBe("$6.81");
      // 2,013 LITHO -- the vault that read $17,754.66 at the old constant.
      expect(formatWeiAsFiat(2013n * 10n ** 18n)).toBe("$13,699.27");
      expect(priceBasis()).toContain("LITHO_USDC");
      expect(priceBasis()).not.toContain("not a live market price");
    });
  });

  it("handles zero and sub-unit amounts without blowing up", () => {
    expect(formatWeiAsFiat(0n)).toBe("$0.00");
    expect(lithoFromWei(1n)).toBe(0); // below six decimals, floored rather than NaN
  });

  it("says the rate is configured rather than quoted", () => {
    expect(priceBasis()).toContain("not a live market price");
  });
});

const holding = (symbol: string, whole: number, decimals = 18) => ({
  token: { symbol, decimals },
  balance: BigInt(whole) * 10n ** BigInt(decimals),
});

describe("pricing Lithic holdings", () => {
  it("prices each token from its own entry, and leaves the rest unpriced", () => {
    const prices = { LAX: 1.0044, DGN: 0.03 };
    expect(lithicHoldingUsd(holding("LAX", 100), prices)).toBeCloseTo(100.44, 10);
    expect(lithicHoldingUsd(holding("DGN", 1000), prices)).toBeCloseTo(30, 10);
    // A token nobody quoted is null, not zero: "worth nothing" and "we could not price it" are
    // different claims, and only one of them belongs under a balance.
    expect(lithicHoldingUsd(holding("BLDR", 5), prices)).toBeNull();
  });

  it("treats a missing, null or unusable price as no price at all", () => {
    expect(lithicHoldingUsd(holding("DGN", 1000), {})).toBeNull();
    expect(lithicHoldingUsd(holding("DGN", 1000), { DGN: null })).toBeNull();
    expect(lithicHoldingUsd(holding("DGN", 1000), { DGN: undefined })).toBeNull();
    expect(lithicHoldingUsd(holding("DGN", 1000), { DGN: Number.NaN })).toBeNull();
  });

  it("respects a token's own decimals rather than assuming eighteen", () => {
    expect(lithicHoldingUsd(holding("DGN", 1000, 6), { DGN: 0.03 })).toBeCloseTo(30, 10);
  });

  it("counts every priced holding in the vault total, and no unpriced one", () => {
    const holdings = [holding("LAX", 100), holding("DGN", 1000), holding("BLDR", 7)];
    const prices = { LAX: 1.0044, DGN: 0.03 };
    // LITHO is priced separately; 0 wei keeps this test about the Lithic half alone.
    const total = vaultTotalUsd(0n, holdings, prices);
    expect(total).toBeCloseTo(100.44 + 30, 10);
    // Dropping DGN's price drops its value from the total, and nothing else moves.
    expect(vaultTotalUsd(0n, holdings, { LAX: 1.0044 })).toBeCloseTo(100.44, 10);
  });
});
