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
const indexer = origin(env.VITE_INDEXER_URL);
const walletConnect = env.VITE_WALLETCONNECT_PROJECT_ID ? ["https://*.walletconnect.com", "https://*.walletconnect.org", "wss://relay.walletconnect.com", "wss://relay.walletconnect.org"] : [];
const connect = ["'self'", rpc, indexer, ...walletConnect].filter(Boolean).join(" ");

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
  permissions: ["storage", "scripting"],
  host_permissions: [...new Set([`${appOrigin}/*`, `${rpc}/*`, ...(indexer ? [`${indexer}/*`] : [])])],
  content_security_policy: {
    extension_pages: `script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; img-src 'self' data:; style-src 'self'; connect-src ${connect}`,
  },
};
await writeFile(new URL("../dist/manifest.json", import.meta.url), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`manifest.json written (app origin ${appOrigin})`);
