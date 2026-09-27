// Zips dist/ into release/thanos-multisig-extension-<version>.zip for the Chrome Web Store.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const dist = new URL("../dist/", import.meta.url).pathname;
const release = new URL("../release/", import.meta.url).pathname;
mkdirSync(release, { recursive: true });
const out = `${release}thanos-multisig-extension-${pkg.version}.zip`;
execFileSync("zip", ["-r", "-X", "-q", out, "."], { cwd: dist, stdio: "inherit" });
console.log(`Packaged ${out}`);
