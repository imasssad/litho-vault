// Zips dist/ into release/litho-vault-extension-<version>.zip for the Chrome Web Store.
//
// This is the release artifact, so it is checked before it is sealed. A build made with no
// environment still succeeds and still produces a loadable extension — it just has no indexer,
// because there is no default for one. Vault discovery, history, the signature relay and the AI
// receipts then fail silently on an extension that otherwise looks fine. That is exactly the zip
// ci.yml used to upload.
//
// The e2e suite builds dist/ with its own environment and never runs this script, so this refuses
// only the thing it should: a release zip nobody can use.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const dist = new URL("../dist/", import.meta.url).pathname;
const release = new URL("../release/", import.meta.url).pathname;

if (!existsSync(`${dist}manifest.json`)) {
  console.error("dist/manifest.json is missing: run `npm run build -w @litho-vault/extension` first.");
  process.exit(1);
}

// The same values the build read: apps/extension/.env files, overridden by the process environment.
const env = loadEnv(process.env.MODE ?? "production", fileURLToPath(new URL("..", import.meta.url)), "VITE_");

if (!env.VITE_INDEXER_URL?.trim()) {
  console.error(`Refusing to package: VITE_INDEXER_URL is not set, so this build has no indexer.

An extension without one loads, renders and signs, but vault discovery, history, the signature
relay and the AI receipts are all absent, with nothing on screen to say so. There is no default
to fall back on.

Set it to the value the deployment serves — "/indexer" for a build that talks to the web app's
own origin — and build again:

  VITE_INDEXER_URL=/indexer npm run build -w @litho-vault/extension`);
  process.exit(1);
}

// Not fatal: without it the WalletConnect pairing is unavailable, but the Thanos bridge, which is
// how this extension signs, does not use it.
if (!env.VITE_WALLETCONNECT_PROJECT_ID?.trim()) {
  console.warn("Warning: VITE_WALLETCONNECT_PROJECT_ID is not set; this build cannot pair over WalletConnect.");
}

mkdirSync(release, { recursive: true });
const out = `${release}litho-vault-extension-${pkg.version}.zip`;
execFileSync("zip", ["-r", "-X", "-q", out, "."], { cwd: dist, stdio: "inherit" });
console.log(`Packaged ${out}`);
console.log(`  indexer: ${env.VITE_INDEXER_URL.trim()}`);
