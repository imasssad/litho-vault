import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { configFromEnv } from "@litho-vault/app-core";

/**
 * src/config.ts has to name every EXPO_PUBLIC_* variable it wants, one static
 * `process.env.NAME` read at a time, because that is the only form Expo
 * inlines into the bundle. A `Record` built by looping over process.env would
 * come back empty on a device.
 *
 * The cost of that is a list that can fall behind the thing it mirrors: add a
 * setting to app-core's configFromEnv and forget this file, and the mobile app
 * does not fail to build and does not warn — it just runs with that setting
 * permanently undefined. An indexer URL that is silently absent looks like an
 * outage; a KNOWN_CONTRACTS list that is silently absent means a proposal's
 * target is shown as an unknown contract when it is in fact a named one.
 *
 * That is the same drift that produced Autha O-03 (the extension's manifest and
 * its runtime disagreed about the app origin) and the publish.ts registry field
 * that regenerated itself out of existence. Both were caught by a check, not by
 * a reader, so this is a check.
 *
 * Rather than keep a hand-written list of expected keys here — a second list to
 * fall behind — the test asks configFromEnv itself what it reads, through an
 * env object that records every lookup.
 */

// fileURLToPath on the URL STRING, not on a URL object. Passing `new URL(...)`
// trips this package's DOM lib — its global URL is not node's, so node:url
// rejects it — and the obvious way round that, taking `.pathname`, is wrong on
// Windows: it yields "/D:/My%20Projects/...", leading slash and percent-escapes
// intact, which resolved to "D:\D:\My%20Projects\..." and failed with ENOENT.
// The string overload has neither problem, and decodes the escapes itself.
const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, "..", "src", "config.ts"), "utf8");

/** Every EXPO_PUBLIC_* name src/config.ts actually mentions. */
function declaredKeys(): Set<string> {
  return new Set(source.match(/EXPO_PUBLIC_[A-Z0-9_]+/g) ?? []);
}

/**
 * Every EXPO_PUBLIC_* name configFromEnv looks up, observed rather than listed.
 *
 * The probe has to answer with PLAUSIBLE values, not undefined. chainFromEnv
 * short-circuits on an absent chain id and never reaches the contract
 * addresses, so an all-undefined probe reports five fewer keys than the code
 * really reads — and the test would then call LENS, AI_GUARD, FREEZE_GUARD,
 * RECOVERY_GUARD and IMPLEMENTATION stale and ask someone to delete settings
 * the app needs. A probe that under-reports is worse than no probe: it argues
 * for the bug.
 */
function requiredKeys(): Set<string> {
  const seen = new Set<string>();
  const address = `0x${"11".repeat(20)}`;
  const answer = (key: string): string => {
    if (key.endsWith("_URL")) return "https://example.test";
    if (key.endsWith("CHAIN_ID") || key.endsWith("DEPLOY_BLOCK")) return "31337";
    if (key.endsWith("CHAIN_NAME")) return "Probe chain";
    if (key.endsWith("WALLETCONNECT_PROJECT_ID")) return "probe";
    // KNOWN_TOKENS / KNOWN_CONTRACTS parse strictly and would throw on a
    // dummy; an empty string is read, recorded, and then skipped.
    if (key.endsWith("KNOWN_TOKENS") || key.endsWith("KNOWN_CONTRACTS")) return "";
    return address;
  };
  const probe = new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key !== "string" || !key.startsWith("EXPO_PUBLIC_")) return undefined;
        seen.add(key);
        return answer(key);
      },
      has: () => true,
    },
  ) as Record<string, string | undefined>;
  configFromEnv(probe, "EXPO_PUBLIC_");
  return seen;
}

describe("the mobile env list mirrors what app-core reads", () => {
  it("declares every variable configFromEnv looks up", () => {
    const declared = declaredKeys();
    const missing = [...requiredKeys()].filter((key) => !declared.has(key)).sort();
    expect(
      missing,
      `src/config.ts is missing ${missing.join(", ")}. Expo only inlines static process.env reads, so these would be undefined on a device, with no build error.`,
    ).toEqual([]);
  });

  it("declares nothing app-core no longer reads", () => {
    // The other direction: a key left behind after app-core stopped using it is
    // dead weight that reads like a supported setting. Not a runtime fault, so
    // this is the softer half of the pair — but it keeps the list honest.
    const required = requiredKeys();
    const stale = [...declaredKeys()].filter((key) => !required.has(key)).sort();
    expect(stale, `src/config.ts declares ${stale.join(", ")}, which app-core no longer reads.`).toEqual([]);
  });

  it("builds a config when every variable is absent", () => {
    // The first run on a fresh checkout has no .env at all. It must produce a
    // config rather than throw, or the app dies at import time.
    const config = configFromEnv({}, "EXPO_PUBLIC_");
    expect(config.appName).toBe("Litho Vault");
    expect(config.indexerUrl).toBeUndefined();
  });
});

/**
 * WalletConnect needs a project id at BUILD time, and an app built without one
 * ships with the feature dead: the relay refuses the connection, restoreWallet
 * returns null and the connect button is disabled reading "not configured for
 * this build".
 *
 * That is exactly what happened. The production compose file defaults the web
 * build's id (deploy/production/docker-compose.yml), but the workflow that
 * builds the Android and iOS bundles passed the repository variable with no
 * fallback — so with the variable unset, WalletConnect worked on the website
 * and was dead in both apps. Nothing failed; the apps just quietly could not
 * connect a wallet.
 *
 * A build-time default is invisible to every other test in this repo, because
 * no test builds the app with CI's environment. This one reads the workflow.
 */
describe("the mobile build gets a WalletConnect project id", () => {
  const workflow = readFileSync(`${new URL(".", import.meta.url).pathname}../../../.github/workflows/platform-builds.yml`, "utf8");

  const line = (name: string): string => {
    const found = workflow.split("\n").find((l) => l.trim().startsWith(`${name}:`));
    expect(found, `${name} is not set in platform-builds.yml`).toBeDefined();
    return found!;
  };

  it("supplies one to the Android and iOS bundles, not just to the web build", () => {
    const expo = line("EXPO_PUBLIC_WALLETCONNECT_PROJECT_ID");
    // A bare `${{ vars.X }}` is the bug: empty when the variable is unset.
    expect(
      expo,
      "the mobile bundles need a fallback project id, or an unset repository variable ships WalletConnect dead",
    ).toMatch(/\|\|\s*'[0-9a-f]{32}'/);
  });

  it("gives the web and mobile builds the same id, so the two cannot drift apart", () => {
    const idOf = (l: string) => l.match(/\|\|\s*'([0-9a-f]{32})'/)?.[1];
    expect(idOf(line("EXPO_PUBLIC_WALLETCONNECT_PROJECT_ID"))).toBe(idOf(line("VITE_WALLETCONNECT_PROJECT_ID")));
  });
});
