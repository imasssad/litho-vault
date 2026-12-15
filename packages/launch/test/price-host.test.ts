// Every surface's network allowlist has to name the host packages/app-core/src/market-price.ts
// actually calls, or prices are blocked by CSP and the screens fall back while saying nothing.
// That now covers LITHO as well as LAX, so a drift here mis-states every treasury figure in the
// app, not just a Lithic row. Four lists have to agree and none can import the others: the web CSP is a .ts
// module, the desktop and extension builds write theirs from plain .mjs scripts, and the price
// host lives in app-core. So the host is spelled out in each, and this is what notices when one
// of them drifts.
//
// It lives in this package for the same reason live-pages.test.ts does: these are the tests that
// reach across the whole repository rather than into one app.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { contentSecurityPolicy, IGNITE_PRICE_ORIGIN } from "../../../apps/web/csp";
import { REPO_ROOT } from "../src";

const read = (p: string) => readFileSync(path.join(REPO_ROOT, p), "utf8");

/** The host as app-core states it, read from source: nothing here may import app-core. */
function priceHostInAppCore(): string {
  const src = read("packages/app-core/src/market-price.ts");
  const m = src.match(/export const IGNITE_API_BASE = "([^"]+)"/);
  expect(m, "market-price.ts no longer exports IGNITE_API_BASE as a literal").toBeTruthy();
  return new URL(m![1]!).origin;
}

describe("the price feed's host is allowed on every surface that calls it", () => {
  it("the web CSP names exactly the host app-core calls", () => {
    expect(IGNITE_PRICE_ORIGIN).toBe(priceHostInAppCore());
    // Both the meta tag and the response header, since a surface that got only one would fail in
    // whichever place the other is read.
    const csp = contentSecurityPolicy({});
    for (const policy of [csp.meta, csp.header]) {
      const connect = policy.match(/connect-src ([^;]+)/)![1]!.trim().split(/\s+/);
      expect(connect).toContain(IGNITE_PRICE_ORIGIN);
    }
  });

  it("the desktop renderer CSP names it", () => {
    // build-main.mjs runs esbuild over the whole main process to emit its CSP, so this reads the
    // list it builds rather than running it.
    expect(read("apps/desktop/scripts/build-main.mjs")).toContain(`"${IGNITE_PRICE_ORIGIN}"`);
  });

  it("the extension manifest both allows and permits it", () => {
    // An extension page has no origin of its own, so connect-src alone is not enough: without a
    // host permission Chrome blocks the request before the CSP is consulted.
    const script = path.join(REPO_ROOT, "apps/extension/scripts/manifest.mjs");
    const out = path.join(mkdtempSync(path.join(tmpdir(), "litho-price-manifest-")), "manifest.json");
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITE_")));
    execFileSync(process.execPath, [script], { env: { ...clean, MANIFEST_OUT: out }, stdio: "pipe" });
    const manifest = JSON.parse(readFileSync(out, "utf8"));

    const csp: string = manifest.content_security_policy.extension_pages;
    const connect = csp.split(";").find((d) => d.trim().startsWith("connect-src"))!;
    expect(connect).toContain(IGNITE_PRICE_ORIGIN);
    expect(manifest.host_permissions).toContain(`${IGNITE_PRICE_ORIGIN}/*`);
  });
});
