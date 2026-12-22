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
  // `here`, not new URL(...).pathname: on Windows that yields "/D:/My%20Projects/..."
  // and reads as "D:\D:\My%20Projects\...". Same trap as the fixture path above.
  const workflow = readFileSync(path.join(here, "..", "..", "..", ".github", "workflows", "platform-builds.yml"), "utf8");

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

  const idOf = (l: string) => l.match(/\|\|\s*'([0-9a-f]{32})'/)?.[1];

  it("gives the web and mobile builds the same id, so the two cannot drift apart", () => {
    expect(idOf(line("EXPO_PUBLIC_WALLETCONNECT_PROJECT_ID"))).toBe(idOf(line("VITE_WALLETCONNECT_PROJECT_ID")));
  });

  it("gives an EAS build the same id, which the workflow cannot do for it", () => {
    // The fallback above only reaches artifacts GitHub Actions builds. An
    // `eas build` runs on Expo's servers and never reads that file; it takes env
    // from eas.json or the EAS dashboard. The APK and the AAB are what actually
    // reach a phone and the Play Store, so they need their own copy — and a third
    // copy of a value is a third thing that can drift.
    const eas = JSON.parse(readFileSync(path.join(here, "..", "eas.json"), "utf8")) as {
      build: Record<string, { extends?: string; env?: Record<string, string> }>;
    };
    const easId = eas.build.base?.env?.EXPO_PUBLIC_WALLETCONNECT_PROJECT_ID;
    expect(easId, "eas.json's base profile must set EXPO_PUBLIC_WALLETCONNECT_PROJECT_ID").toBeDefined();
    expect(easId, "an EAS build would hand users a different project id than CI does").toBe(
      idOf(line("EXPO_PUBLIC_WALLETCONNECT_PROJECT_ID")),
    );
    // Every profile that produces something installable has to inherit it.
    for (const profile of ["preview", "production"]) {
      expect(eas.build[profile]?.extends, `the ${profile} profile must extend base, or its build ships without the id`).toBe("base");
    }
  });

  it("gives an EAS build an indexer too, and an absolute one", () => {
    // Same trap as the project id above, and the same reason: the workflow sets
    // EXPO_PUBLIC_INDEXER_URL for what GitHub Actions builds, and an `eas build`
    // never reads that file. Without this the APK and the AAB - the two artifacts
    // that actually reach a phone and the Play Store - ship with no indexer, so
    // vault discovery, history, the signature relay and the AI receipts are all
    // off, and history falls back to scanning the chain a window at a time.
    //
    // Absolute, not the "/indexer" the web and the extension take: React Native
    // has no origin to resolve a path against. src/indexer.ts resolves one anyway
    // rather than failing silently, but a build should not lean on that.
    const eas = JSON.parse(readFileSync(path.join(here, "..", "eas.json"), "utf8")) as {
      build: Record<string, { extends?: string; env?: Record<string, string> }>;
    };
    const url = eas.build.base?.env?.EXPO_PUBLIC_INDEXER_URL;
    expect(url, "eas.json's base profile must set EXPO_PUBLIC_INDEXER_URL").toBeDefined();
    expect(url?.startsWith("https://"), `an EAS build would fetch "${url}", which React Native cannot resolve`).toBe(true);
    expect(new URL(url!).pathname, "the indexer lives under /indexer on the site's origin").toBe("/indexer");

    // And it has to be the same deployment the workflow points at, or an EAS build
    // and a CI build talk to two different indexers.
    const host = line("EXPO_PUBLIC_INDEXER_URL").match(/vars\.SITE_DOMAIN\s*\|\|\s*'([^']+)'/)?.[1];
    expect(host, "the workflow no longer defaults the indexer host from SITE_DOMAIN").toBeDefined();
    expect(url, "an EAS build would use a different indexer than CI does").toBe(`https://${host}/indexer`);
  });
});
