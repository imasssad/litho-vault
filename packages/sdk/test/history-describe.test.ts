import { describe, expect, it } from "vitest";
import { describeEvent, eventCategory } from "../src";

const SENDER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

describe("describeEvent", () => {
  it("shows deposits in LITHO with a short sender, from the chain or the indexer", () => {
    expect(describeEvent({ name: "Deposit", args: { sender: SENDER, amount: 25n * 10n ** 18n } })).toBe("Received 25 LITHO from litho17w0a...h4mh");
    expect(describeEvent({ name: "Deposit", args: { sender: SENDER.toLowerCase(), amount: "1500000000000000000" } })).toBe("Received 1.5 LITHO from litho17w0a...h4mh");
  });

  it("uses address-book labels when given", () => {
    const text = describeEvent({ name: "ApprovalAdded", args: { signer: SENDER, proposalId: 3n } }, (a) => (a === SENDER ? "Alice" : undefined));
    expect(text).toBe("Alice approved proposal #3");
  });

  it("writes delays as durations and falls back to the event name", () => {
    expect(describeEvent({ name: "DefaultDelaySet", args: { delay: 86_400n } })).toBe("Default timelock set to 1 day");
    expect(describeEvent({ name: "DefaultDelaySet", args: { delay: 0n } })).toBe("Default timelock set to none");
    expect(describeEvent({ name: "Unknown", args: {} })).toBe("Unknown");
  });

  it("categorises events", () => {
    expect(eventCategory("Deposit")).toBe("funds");
    expect(eventCategory("RecoveryExecuted")).toBe("recovery");
    expect(eventCategory("Nope")).toBe("other");
  });
});
