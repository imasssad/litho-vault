import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BRIDGE_METHODS, isAllowedTabUrl, runInPage, validAppOrigin } from "../src/thanos-bridge";

describe("Thanos tab bridge", () => {
  it("only accepts an exact https origin (http only for localhost)", () => {
    expect(validAppOrigin("https://multisig.thanos.fi")).toBe("https://multisig.thanos.fi");
    expect(validAppOrigin("http://127.0.0.1:4174")).toBe("http://127.0.0.1:4174");
    expect(() => validAppOrigin("http://multisig.thanos.fi")).toThrow(/https/);
    expect(() => validAppOrigin("https://multisig.thanos.fi/app")).toThrow(/no path/);
  });

  it("matches tabs by exact origin, not by prefix or substring", () => {
    const origin = "https://multisig.thanos.fi";
    expect(isAllowedTabUrl("https://multisig.thanos.fi/#/v/0x1", origin)).toBe(true);
    expect(isAllowedTabUrl("https://multisig.thanos.fi.evil.com/", origin)).toBe(false);
    expect(isAllowedTabUrl("https://evil.com/?https://multisig.thanos.fi", origin)).toBe(false);
    expect(isAllowedTabUrl("http://multisig.thanos.fi/", origin)).toBe(false);
    expect(isAllowedTabUrl(undefined, origin)).toBe(false);
  });

  it("forwards only wallet methods", () => {
    expect(BRIDGE_METHODS.has("eth_signTypedData_v4")).toBe(true);
    expect(BRIDGE_METHODS.has("eth_sign")).toBe(false);
    expect(BRIDGE_METHODS.has("personal_sign")).toBe(false);
  });

  describe("in-page request", () => {
    const setup = (count: number, fail = false) => {
      const target = new EventTarget();
      (globalThis as unknown as { window: EventTarget }).window = target;
      const provider = (n: number) => ({
        request: async ({ method }: { method: string }) => {
          if (fail) throw Object.assign(new Error("User rejected"), { code: 4001 });
          return `${method}-${n}`;
        },
      });
      target.addEventListener("eip6963:requestProvider", () => {
        for (let i = 0; i < count; i++) {
          target.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: `u${i}`, rdns: "fi.thanos.wallet" }, provider: provider(i) } }));
        }
        target.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "x", rdns: "io.other" }, provider: provider(9) } }));
      });
    };

    it("uses the single Thanos Wallet announced in the tab", async () => {
      setup(1);
      expect(await runInPage("eth_chainId", [], "fi.thanos.wallet")).toEqual({ ok: true, result: "eth_chainId-0" });
    });

    it("refuses when two extensions claim to be Thanos Wallet", async () => {
      setup(2);
      const r = await runInPage("eth_chainId", [], "fi.thanos.wallet");
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error).toMatch(/More than one extension/);
    });

    it("reports a missing wallet and passes wallet errors through with their code", async () => {
      setup(0);
      expect((await runInPage("eth_chainId", [], "fi.thanos.wallet")).ok).toBe(false);
      setup(1, true);
      expect(await runInPage("eth_requestAccounts", [], "fi.thanos.wallet")).toEqual({ ok: false, error: "User rejected", code: 4001 });
    });
  });
});

describe("the app origin is part of the trusted computing base (Autha LVT-05)", () => {
  it("defaults to an origin Litho Vault operates", async () => {
    // The bridge injects into this origin's tab in that page's own JavaScript realm, so whoever
    // serves scripts there can alter any request it carries. The default must not be a site we
    // do not run; it used to be https://multisig.thanos.fi.
    const manifest = readFileSync(new URL("../scripts/manifest.mjs", import.meta.url), "utf8");
    const fallback = manifest.match(/VITE_THANOS_APP_ORIGIN\) \?\? "([^"]+)"/)?.[1];
    expect(fallback).toBe("https://lithovault.ai");
  });
});
