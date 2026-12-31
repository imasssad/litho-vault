// An explorer link has to point at the address it is sitting next to.
//
// It did not. Every address in the app renders as `litho1…` -- AddressText says so in as many
// words, "the 0x form is never shown; it is only ever an internal signing detail" -- while the
// link beside it was built from the checksummed 0x form. Hovering `litho1npptv3…` in Settings
// showed `/address/0x9842b6…` in the status bar, and copying the link gave back a form the
// product claims never to show. The front page was fixed for this once already; the app was not.
import { describe, expect, it } from "vitest";
import { displayAccount, toLithoAddress } from "../src/address";
import { LITHOSPHERE_MAINNET, explorerAddressUrl, explorerTxUrl, type ChainConfig } from "../src/chains";

const FACTORY = "0xE9A9532a5d2504bA2C431ED7fEE3d29dcfe706a7";
const NO_EXPLORER: ChainConfig = { ...LITHOSPHERE_MAINNET, explorerUrl: undefined };

describe("explorer links use the form the app displays", () => {
  it("links the litho1 form when given the 0x form", () => {
    const url = explorerAddressUrl(LITHOSPHERE_MAINNET, FACTORY)!;
    expect(url).toContain(toLithoAddress(FACTORY));
    // The whole point: the 0x form must not survive into the href.
    expect(url).not.toMatch(/0x[a-fA-F0-9]{40}/);
  });

  it("is unchanged when already given the litho1 form", () => {
    const litho = toLithoAddress(FACTORY);
    expect(explorerAddressUrl(LITHOSPHERE_MAINNET, litho)).toBe(explorerAddressUrl(LITHOSPHERE_MAINNET, FACTORY));
  });

  it("links exactly what the app renders beside it", () => {
    // displayAccount is what AddressText prints, so tying the two together here is what stops the
    // href and the text drifting apart again.
    const url = explorerAddressUrl(LITHOSPHERE_MAINNET, FACTORY)!;
    expect(url.split("/address/")[1]).toBe(displayAccount(FACTORY));
  });

  it("passes through something that is not an address rather than mangling it", () => {
    expect(explorerAddressUrl(LITHOSPHERE_MAINNET, "not-an-address")).toContain("/address/not-an-address");
  });

  it("returns null when the chain has no explorer", () => {
    expect(explorerAddressUrl(NO_EXPLORER, FACTORY)).toBeNull();
  });

  it("leaves transaction hashes alone -- they have no litho1 form", () => {
    const hash = `0x${"ab".repeat(32)}`;
    expect(explorerTxUrl(LITHOSPHERE_MAINNET, hash)).toContain(hash);
  });
});
