// Checks that apps/mobile pins the package versions the installed Expo SDK bundles.
//
// Why this exists: the SDK 57 -> 58 upgrade moved react-native to 0.88.2 but pinned only the
// expo-* packages, react and react-dom. Five native modules stayed on their SDK 57 versions, and
// the Android build failed in Gradle on Reanimated's own compatibility assert:
//
//   [Reanimated] Your installed version of React Native (0.88.2) is not compatible with
//   installed version of Reanimated (4.5.1).
//
// Nothing in ci.yml saw it. The Mobile job typechecks, tests and builds the Metro bundles, and
// none of those run that assert — only a native Android build does, and that runs in
// platform-builds, after the merge. main stayed red until someone looked.
//
// Gradle asserts are not the invariant, though: they exist only for the packages that happen to
// ship one. The invariant is that the manifest matches the SDK, which is checkable here in no
// time at all, for every package rather than a few.
//
// `npx expo install --check` is the usual way to ask this. It needs Expo's API; this reads the
// same answer from the SDK's own bundledNativeModules.json, which npm has already installed.
//
//   node scripts/check-expo-sdk-versions.mjs [--print]
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const MOBILE = new URL("../apps/mobile/package.json", import.meta.url);
const require = createRequire(MOBILE);

let bundled;
try {
  bundled = require("expo/bundledNativeModules.json");
} catch {
  console.error("Could not read expo/bundledNativeModules.json from apps/mobile — run npm ci first.");
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(MOBILE, "utf8"));
const declared = { ...manifest.dependencies, ...manifest.devDependencies };

/** "~5.11.1" and "5.11.1" name the same release; the SDK's file is inconsistent about the prefix. */
const release = (range) => String(range).replace(/^[~^]/, "");

const rows = [];
for (const [name, pinned] of Object.entries(declared)) {
  const expected = bundled[name];
  if (!expected) continue; // not a package the SDK pins; its version is this repository's business
  rows.push({ name, pinned, expected, ok: release(pinned) === release(expected) });
}
rows.sort((a, b) => a.name.localeCompare(b.name));

const off = rows.filter((r) => !r.ok);
if (process.argv.includes("--print") || off.length > 0) {
  for (const { name, pinned, expected, ok } of rows) {
    console.log(`${ok ? "ok " : "OFF"}  ${name.padEnd(42)} ${`pinned ${pinned}`.padEnd(24)} sdk ${expected}`);
  }
  console.log("");
}

const sdk = require("expo/package.json").version;
console.log(`Expo SDK ${sdk}: ${off.length} of ${rows.length} bundled packages differ from the SDK's own versions.`);

if (off.length > 0) {
  console.log("\nPin each of these to the version the SDK bundles, then run npm install:");
  for (const { name, expected } of off) console.log(`  ${name} -> ${expected}`);
  console.log("\nA package left behind an SDK upgrade may still bundle and pass its tests, and fail");
  console.log("only in the native build, which runs after the merge. Fix it here instead.");
  process.exit(1);
}
