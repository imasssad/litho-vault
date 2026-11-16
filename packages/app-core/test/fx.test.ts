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
  getDisplayCurrency,
  initDisplayCurrency,
  lithoFromWei,
  priceBasis,
  subscribeFx,
} from "../src/fx";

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
  __resetFxForTests();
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

  it("resolves LAX locally, without touching the network", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await expect(applyDisplayCurrency("LAX")).resolves.toBe("LAX");
    expect(fetchSpy).not.toHaveBeenCalled(); // a fixed peg must work offline
    // 1 LAX = $1.001, so a dollar is slightly less than one LAX.
    expect(convertFromUsd(1.001)).toBeCloseTo(1, 10);
    expect(formatFiat(1001)).toBe("Ⱡ1,000.00");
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

  it("matches the configured rate", () => {
    expect(formatWeiAsFiat(10n ** 18n)).toBe(`$${LITHO_USD.toFixed(2)}`);
    // The dashboard figure from a real vault list: 305.194 LITHO.
    expect(formatWeiAsFiat(305_194_000_000_000_000_000n)).toBe("$2,691.81");
  });

  it("handles zero and sub-unit amounts without blowing up", () => {
    expect(formatWeiAsFiat(0n)).toBe("$0.00");
    expect(lithoFromWei(1n)).toBe(0); // below six decimals, floored rather than NaN
  });

  it("says the rate is configured rather than quoted", () => {
    expect(priceBasis()).toContain("not a live market price");
  });
});
