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

  // The control: with nothing configured the app reads history from the chain, and the manifest
  // must not widen the CSP or ask for a host on the strength of an absent value.
  it("no indexer configured grants nothing", () => {
    expect(resolveIndexerUrl(undefined, APP)).toBeUndefined();
    expect(resolveIndexerUrl("   ", APP)).toBeUndefined();

    const { manifest, connect } = renderManifest({ VITE_THANOS_APP_ORIGIN: APP, VITE_RPC_URL: "https://rpc-mainnet.litho.ai" });
    expect(connect.trim()).toBe("connect-src 'self' https://rpc-mainnet.litho.ai");
    expect(manifest.host_permissions).toEqual(["https://lithovault.ai/*", "https://rpc-mainnet.litho.ai/*"]);
  });
});
