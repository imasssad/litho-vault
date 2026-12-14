// Writes dist/manifest.json from the build environment: the only host permissions are the
// Thanos app origin (for the signing bridge) and the RPC/indexer origins.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";

// The same values Vite built into the bundle: apps/extension/.env files, overridden by the
// process environment.
const env = loadEnv(process.env.MODE ?? "production", fileURLToPath(new URL("..", import.meta.url)), "VITE_");
const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const origin = (url) => {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
};
// The tab this extension injects into is part of its trusted computing base: a script served by
// that origin can alter any request the bridge carries (Autha LVT-05, see src/thanos-bridge.ts).
// ONE default, shared with the runtime: boot.tsx falls back to this same origin. A build made
// without VITE_THANOS_APP_ORIGIN used to get host permission for this origin here and a bridge
// for https://multisig.thanos.fi there — it failed closed, but an extension that silently
// bridges nothing is a support ticket, not a safety property (Autha O-03 caught the
// disagreement). The default is an origin Litho Vault operates (the LVT-05 rule: whoever serves
// scripts at the app origin can alter any request the bridge carries).
const appOrigin = origin(env.VITE_THANOS_APP_ORIGIN) ?? "https://lithovault.ai";
const rpc = origin(env.VITE_RPC_URL) ?? "https://rpc-mainnet.litho.ai";
// The SAME rule as src/indexer.ts: a path-shaped indexer URL ("/indexer") lives on the app
// origin, because an extension page has no origin of its own to resolve it against. Reading it
// with origin() alone threw on a path and left `indexer` null, so the production build granted
// no host permission and emitted no connect-src entry for the indexer -- every indexer call
// failed. test/indexer.test.ts runs this script and checks the two rules still agree.
// NOT appOrigin: that is the origin trusted to sign, and the release build points it at Thanos
// Wallet's own web app, which need not serve an indexer. src/indexer.ts resolves against this
// same value, and test/indexer.test.ts checks the two still agree.
const siteOrigin = origin(env.VITE_SITE_URL) ?? "https://lithovault.ai";
const indexerUrl = env.VITE_INDEXER_URL?.trim();
const indexer = indexerUrl?.startsWith("/") ? siteOrigin : origin(indexerUrl);
const walletConnect = env.VITE_WALLETCONNECT_PROJECT_ID ? ["https://*.walletconnect.com", "https://*.walletconnect.org", "wss://relay.walletconnect.com", "wss://relay.walletconnect.org"] : [];
// LAX prices for the Lithic balances (packages/app-core/src/market-price.ts): keyless, read-only,
// market symbol only. An extension page has no origin to be same-origin with, so this needs both
// a connect-src entry and a host permission. Kept in step with apps/web/csp.ts by
// apps/web/test/csp.test.ts.
const price = "https://api.ignite.trade";
const connect = ["'self'", rpc, indexer, price, ...walletConnect].filter(Boolean).join(" ");

const manifest = {
  manifest_version: 3,
  name: "Litho Vault",
  version: pkg.version,
  description: "Multi-signature Litho Vault accounts on Lithosphere, with Thanos Wallet.",
  minimum_chrome_version: "116",
  action: {
    default_popup: "popup.html",
    default_title: "Litho Vault",
    default_icon: { 16: "icons/icon16.png", 32: "icons/icon32.png", 48: "icons/icon48.png", 128: "icons/icon128.png" },
  },
  icons: { 16: "icons/icon16.png", 32: "icons/icon32.png", 48: "icons/icon48.png", 128: "icons/icon128.png" },
  background: { service_worker: "background.js", type: "module" },
  // "sidePanel" is what lets the vault DOCK to the window edge and stay open
  // while the user works in the page, instead of the action popup Chrome closes
  // on the first outside click. Approving a proposal means reading a call
  // review, and a panel that vanishes mid-read is the single worst thing about
  // a popup-only wallet. Thanos Wallet carries the same permission for the same
  // reason. Chrome 114+; our floor is already 116. Nothing else is added: the
  // panel reuses popup.html, so there is no new entrypoint and no second copy
  // of the UI in the zip, and src/layout.ts falls back to a full tab wherever
  // chrome.sidePanel is absent.
  permissions: ["storage", "scripting", "sidePanel"],
  // The SAME built page as the action popup, told which shape to take. Keep the
  // query string: without it the panel renders at the popup's fixed 780px and
  // scrolls sideways inside a ~400px dock.
  side_panel: { default_path: "popup.html?sidepanel=1" },
  host_permissions: [...new Set([`${appOrigin}/*`, `${rpc}/*`, `${price}/*`, ...(indexer ? [`${indexer}/*`] : [])])],
  content_security_policy: {
    extension_pages: `script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; img-src 'self' data:; style-src 'self'; connect-src ${connect}`,
  },
};
// MANIFEST_OUT lets the test render a manifest without clobbering a real build's dist/.
const out = process.env.MANIFEST_OUT
  ? new URL(process.env.MANIFEST_OUT, `file://${process.cwd()}/`)
  : new URL("../dist/manifest.json", import.meta.url);
await writeFile(out, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`manifest.json written (app origin ${appOrigin})`);
