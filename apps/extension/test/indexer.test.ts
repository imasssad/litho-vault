import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveIndexerUrl } from "../src/indexer";

const script = new URL("../scripts/manifest.mjs", import.meta.url).pathname;
// Rendering the manifest must not depend on the machine's own VITE_* values: the build workflow
// exports them, so inheriting them would make the "no indexer configured" case pass or fail by
// where the test ran.
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITE_")));

function renderManifest(env: Record<string, string>) {
  const out = join(mkdtempSync(join(tmpdir(), "litho-manifest-")), "manifest.json");
  execFileSync(process.execPath, [script], { env: { ...clean, ...env, MANIFEST_OUT: out }, stdio: "pipe" });
  const manifest = JSON.parse(readFileSync(out, "utf8"));
  const csp: string = manifest.content_security_policy.extension_pages;
  const connect = csp.split(";").find((d) => d.trim().startsWith("connect-src"))!;
  return { manifest, connect };
}

const APP = "https://lithovault.ai";

describe("the indexer the extension is allowed to reach is the one it calls", () => {
  // The production configuration. VITE_INDEXER_URL is a path because the website serves the
  // indexer under its own origin; an extension page has no origin to resolve that against, and
  // the manifest used to emit no permission and no connect-src entry for it at all. So every
  // indexer call failed: vault discovery, history, the signature relay, the AI receipts.
  it("a PATH indexer URL is reachable from an extension page (the production build's shape)", () => {
    const env = { VITE_INDEXER_URL: "/indexer", VITE_THANOS_APP_ORIGIN: APP, VITE_RPC_URL: "https://rpc-mainnet.litho.ai" };
    const called = resolveIndexerUrl(env.VITE_INDEXER_URL, APP);
    expect(called).toBe("https://lithovault.ai/indexer");

    const { manifest, connect } = renderManifest(env);
    const origin = new URL(called!).origin;
    expect(connect).toContain(origin);
    expect(manifest.host_permissions).toContain(`${origin}/*`);
  });

  // The same pair on a host that is NOT the app origin, so the test above cannot pass by
  // coincidence: both sides have to carry the indexer's own host.
  it("an ABSOLUTE indexer URL on another host is permitted and allowed by the CSP", () => {
    const env = { VITE_INDEXER_URL: "https://indexer.example.com/api", VITE_THANOS_APP_ORIGIN: APP, VITE_RPC_URL: "https://rpc-mainnet.litho.ai" };
    const called = resolveIndexerUrl(env.VITE_INDEXER_URL, APP);
    expect(called).toBe("https://indexer.example.com/api");

    const { manifest, connect } = renderManifest(env);
    expect(connect).toContain("https://indexer.example.com");
    expect(manifest.host_permissions).toContain("https://indexer.example.com/*");
    expect(manifest.host_permissions).not.toContain("https://lithovault.ai/api/*");
  });

  // The release build's actual shape, and the one the two cases above cannot catch: the origin
  // trusted to SIGN is Thanos Wallet's own app, while the indexer lives on the Litho Vault
  // deployment. While both defaulted to lithovault.ai one value did both jobs, so a path
  // resolved to <thanos>/indexer -- a host that need not serve an indexer at all. The store
  // build would then have shipped with vault discovery, history, the signature relay and the AI
  // receipts silently absent, which is the defect src/indexer.ts exists to prevent, relocated.
  it("resolves against the SITE origin, not whichever origin is trusted to sign", () => {
    const THANOS = "https://multisig.thanos.fi";
    const env = { VITE_INDEXER_URL: "/indexer", VITE_THANOS_APP_ORIGIN: THANOS, VITE_RPC_URL: "https://rpc-mainnet.litho.ai" };

    // VITE_SITE_URL is unset, so both sides fall back to the same one default.
    const called = resolveIndexerUrl(env.VITE_INDEXER_URL, APP);
    expect(called).toBe("https://lithovault.ai/indexer");
    expect(called).not.toContain("thanos");

    const { manifest, connect } = renderManifest(env);
    // Both hosts are needed and for different reasons: Thanos's app to inject the signing
    // request into, the Litho Vault deployment to read the indexer from.
    expect(manifest.host_permissions).toContain(`${THANOS}/*`);
    expect(manifest.host_permissions).toContain("https://lithovault.ai/*");
    expect(connect).toContain("https://lithovault.ai");
  });

  // An explicit site origin overrides the fallback on both sides together.
  it("an explicit VITE_SITE_URL moves the indexer without moving the signing origin", () => {
    const THANOS = "https://multisig.thanos.fi";
    const SITE = "https://staging.lithovault.ai";
    const env = {
      VITE_INDEXER_URL: "/indexer",
      VITE_THANOS_APP_ORIGIN: THANOS,
      VITE_SITE_URL: SITE,
      VITE_RPC_URL: "https://rpc-mainnet.litho.ai",
    };
    expect(resolveIndexerUrl(env.VITE_INDEXER_URL, SITE)).toBe("https://staging.lithovault.ai/indexer");

    const { manifest, connect } = renderManifest(env);
    expect(manifest.host_permissions).toContain(`${SITE}/*`);
    expect(manifest.host_permissions).toContain(`${THANOS}/*`);
    expect(connect).toContain(SITE);
  });

  // The control: with nothing configured the app reads history from the chain, and the manifest
  // must not widen the CSP or ask for a host on the strength of an absent value.
  it("no indexer configured grants nothing", () => {
    expect(resolveIndexerUrl(undefined, APP)).toBeUndefined();
    expect(resolveIndexerUrl("   ", APP)).toBeUndefined();

    const { manifest, connect } = renderManifest({ VITE_THANOS_APP_ORIGIN: APP, VITE_RPC_URL: "https://rpc-mainnet.litho.ai" });
    // The price feed is unconditional -- it is not configured per deployment, so it is here
    // whatever else is absent. Everything else listed is still only what was configured, and the
    // indexer appears in neither list. packages/launch/test/price-host.test.ts owns the price
    // host; this test owns the fact that an absent value grants nothing.
    expect(connect.trim()).toBe("connect-src 'self' https://rpc-mainnet.litho.ai https://api.ignite.trade");
    expect(manifest.host_permissions).toEqual([
      "https://lithovault.ai/*",
      "https://rpc-mainnet.litho.ai/*",
      "https://api.ignite.trade/*",
    ]);
  });
});
