// Bundles the Electron main process to dist-electron/main.cjs and writes the renderer CSP, which
// the main process sends as a header for every app:// response.
import { build } from "esbuild";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";

const origin = (url) => {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
};
// The same values Vite built into the renderer: apps/desktop/.env files, overridden by the
// process environment.
const env = loadEnv(process.env.MODE ?? "production", fileURLToPath(new URL("..", import.meta.url)), "VITE_");
const connect = [
  "'self'",
  origin(env.VITE_RPC_URL) ?? "https://rpc-mainnet.litho.ai",
  origin(env.VITE_INDEXER_URL),
  // LAX prices for the Lithic balances (packages/app-core/src/market-price.ts): keyless, read-only,
  // market symbol only. Kept in step with apps/web/csp.ts by apps/web/test/csp.test.ts.
  "https://api.ignite.trade",
  ...(env.VITE_WALLETCONNECT_PROJECT_ID ? ["https://*.walletconnect.com", "https://*.walletconnect.org", "wss://relay.walletconnect.com", "wss://relay.walletconnect.org"] : []),
].filter(Boolean);
const csp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  `connect-src ${connect.join(" ")}`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

await build({
  entryPoints: ["electron/main.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  outfile: "dist-electron/main.cjs",
  external: ["electron"],
  define: { __APP_CSP__: JSON.stringify(csp) },
});
await writeFile("dist-electron/csp.txt", `${csp}\n`);
console.log("Built dist-electron/main.cjs");
