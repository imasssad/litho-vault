import { describe, expect, it } from "vitest";
import { vaultCreationHold } from "../src";
// PUBLISHED_DEPLOYMENTS is internal to the SDK (chains.ts and decode.ts import it
// the same way); it is not part of the public surface.
import { PUBLISHED_DEPLOYMENTS } from "../src/generated/deployments";

/**
 * Autha LVT-R4 condition C-5: the v1.2.0 factory creates no vaults until a
 * release carrying the C-1 fixes has been verified. Nothing on chain enforces
 * that — the factory has no owner and no pause — so the clients do, and this
 * is what keeps them honest.
 *
 * The test that matters most is the first: the held factory must be the one the
 * apps ACTUALLY configure by default. A hold naming an address no build uses
 * would pass a careless review while holding nothing.
 */
describe("vault creation holds (Autha LVT-R4 C-5)", () => {
  it("holds the factory that a default mainnet build would use", () => {
    const published = PUBLISHED_DEPLOYMENTS[9005];
    expect(published, "chain 9005 should have a published deployment").toBeTruthy();
    const hold = vaultCreationHold(9005, published!.factory);
    expect(hold, `the published chain-9005 factory ${published!.factory} is not held; C-5 would not be enforced anywhere`).not.toBeNull();
    expect(hold!.reason).toMatch(/paused/i);
    expect(hold!.lifts).toBeTruthy();
  });

  it("matches the factory whatever case it arrives in", () => {
    const factory = PUBLISHED_DEPLOYMENTS[9005]!.factory;
    // A configured address may be lowercased anywhere along the way. A hold that
    // a lowercase address slipped past would be worse than no hold at all.
    expect(vaultCreationHold(9005, factory.toLowerCase())).not.toBeNull();
    expect(vaultCreationHold(9005, factory.toUpperCase().replace("0X", "0x"))).not.toBeNull();
    expect(vaultCreationHold(9005n, factory)).not.toBeNull();
  });

  it("holds nothing else", () => {
    // A local chain, and an unrelated address on the held chain, both create freely.
    expect(vaultCreationHold(31337, PUBLISHED_DEPLOYMENTS[9005]!.factory)).toBeNull();
    expect(vaultCreationHold(9005, `0x${"11".repeat(20)}`)).toBeNull();
  });

  it("answers for a missing or malformed factory instead of throwing", () => {
    // These reach it from configuration, so it has to survive them: ordinary
    // validation reports a bad address, and a screen that crashed here would
    // hide the hold rather than apply it.
    expect(vaultCreationHold(9005, undefined)).toBeNull();
    expect(vaultCreationHold(9005, null)).toBeNull();
    expect(vaultCreationHold(9005, "")).toBeNull();
    expect(vaultCreationHold(9005, "not-an-address")).toBeNull();
  });
});
