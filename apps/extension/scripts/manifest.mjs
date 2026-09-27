// Writes dist/manifest.json from the build environment: the only host permissions are the
// Thanos app origin (for the signing bridge) and the RPC/indexer origins.
import { readFile, writeFile } from "node:fs/promises";

const env = process.env;
const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const origin = (url) => {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
};
const appOrigin = origin(env.VITE_THANOS_APP_ORIGIN) ?? "https://multisig.thanos.fi";
const rpc = origin(env.VITE_RPC_URL) ?? "https://rpc-mainnet.litho.ai";
const indexer = origin(env.VITE_INDEXER_URL);
const walletConnect = env.VITE_WALLETCONNECT_PROJECT_ID ? ["https://*.walletconnect.com", "https://*.walletconnect.org", "wss://relay.walletconnect.com", "wss://relay.walletconnect.org"] : [];
const connect = ["'self'", rpc, indexer, ...walletConnect].filter(Boolean).join(" ");

const manifest = {
  manifest_version: 3,
  name: "Thanos MultiSig",
  version: pkg.version,
  description: "Multi-signature Litho Vault accounts on Lithosphere, with Thanos Wallet.",
  minimum_chrome_version: "116",
  action: {
    default_popup: "popup.html",
    default_title: "Thanos MultiSig",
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
