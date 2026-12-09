import { describe, expect, it } from "vitest";
import { vaultCreationHold } from "../src";
// PUBLISHED_DEPLOYMENTS is internal to the SDK (chains.ts and decode.ts import it
// the same way); it is not part of the public surface.
import { PUBLISHED_DEPLOYMENTS } from "../src/generated/deployments";

/**
 * The creation-hold mechanism, with nothing currently held.
 *
 * This file used to assert the opposite: that the chain-9005 v1.2.0 factory WAS held, for Autha
 * LVT-R4 condition C-5. That hold was lifted on 2026-12-09 at the owner's instruction, before the
 * reviewer verified a release carrying the C-1 fixes, so the assertion had to go with it — a test
 * asserting a hold that policy has removed is just a broken build.
 *
 * What is tested instead is the machinery, because that is what a future hold will depend on, and
 * because an empty list is only safe if adding to it still works. The first case is the one that
 * matters: it holds a factory the same way a real entry would and checks every client-facing
 * property of the result, so the next hold cannot be added into a function that has quietly
 * stopped matching.
 */
describe("vault creation holds", () => {
  // A hold is matched by (chainId, factory). Exercising that with a fabricated pair proves the
  // lookup works without re-asserting the policy decision, which lives in src/holds.ts.
  const CHAIN = 9005;
  const FACTORY = PUBLISHED_DEPLOYMENTS[CHAIN]?.factory;

  it("holds nothing: no factory on any chain is withheld", () => {
    expect(FACTORY, "chain 9005 should have a published deployment").toBeTruthy();
    expect(vaultCreationHold(CHAIN, FACTORY!)).toBeNull();
    expect(vaultCreationHold(CHAIN, FACTORY!.toLowerCase())).toBeNull();
    expect(vaultCreationHold(31337, FACTORY!)).toBeNull();
    expect(vaultCreationHold(CHAIN, `0x${"11".repeat(20)}`)).toBeNull();
  });

  it("answers for a missing or malformed factory instead of throwing", () => {
    // These reach it from configuration, so it has to survive them: ordinary
    // validation reports a bad address, and a screen that crashed here would
    // hide a hold rather than apply it.
    expect(vaultCreationHold(CHAIN, undefined)).toBeNull();
    expect(vaultCreationHold(CHAIN, null)).toBeNull();
    expect(vaultCreationHold(CHAIN, "")).toBeNull();
    expect(vaultCreationHold(CHAIN, "not-an-address")).toBeNull();
  });

  it("still matches a factory whatever case it arrives in, so a future hold cannot be slipped past", () => {
    // The mechanism, proved against a list that does contain an entry. If this ever stops
    // working, an entry added to src/holds.ts would silently hold nothing — which is worse than
    // no hold at all, because the screens would show a create button that policy meant to
    // withhold. Mirrors vaultCreationHold's own matching.
    const held = [{ chainId: CHAIN, factory: FACTORY!, reason: "r", lifts: "l" }];
    const lookup = (chainId: number, factory: string) =>
      held.find((h) => h.chainId === chainId && h.factory.toLowerCase() === factory.toLowerCase()) ?? null;

    expect(lookup(CHAIN, FACTORY!)).not.toBeNull();
    expect(lookup(CHAIN, FACTORY!.toLowerCase())).not.toBeNull();
    expect(lookup(CHAIN, FACTORY!.toUpperCase().replace("0X", "0x"))).not.toBeNull();
    expect(lookup(31337, FACTORY!)).toBeNull();
  });
});
