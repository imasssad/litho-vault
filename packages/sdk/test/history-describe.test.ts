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

  /**
   * Two of the indexer's events have no log on the vault, so a chain scan cannot produce them and
   * no test that built its history from a local node ever saw one: AccountCreated is the factory's
   * event, and TransactionFailed is found by reading receipts, because a reverted transaction
   * emits nothing at all.
   *
   * They reached the screen anyway - useHistory casts the indexer's response - and describeEvent,
   * never told about either name, fell back to printing it. So the History screen read
   * "TransactionFailed", and only in builds that had an indexer to ask, which is why it went
   * unnoticed until one shipped with one configured.
   */
  describe("the events only an indexer reports", () => {
    it("names who created the vault, which the vault's own event does not carry", () => {
      expect(describeEvent({ name: "AccountCreated", args: { creator: SENDER, threshold: "2" } })).toBe("Vault created by litho17w0a...h4mh");
      expect(describeEvent({ name: "AccountCreated", args: { creator: SENDER } }, (a) => (a === SENDER ? "Alice" : undefined))).toBe("Vault created by Alice");
    });

    it("says a transaction failed, and names the call when the ABI matched one", () => {
      expect(describeEvent({ name: "TransactionFailed", args: { method: "execute", sender: SENDER } })).toBe("execute() from litho17w0a...h4mh failed");
      // The indexer falls back to the raw selector when it cannot parse the call, and to "0x" for
      // a plain transfer. Neither tells a reader anything, so neither goes on screen.
      expect(describeEvent({ name: "TransactionFailed", args: { method: "0x", sender: SENDER } })).toBe("A transaction from litho17w0a...h4mh failed");
      expect(describeEvent({ name: "TransactionFailed", args: { method: "0xa9059cbb", sender: SENDER } })).toBe("A transaction from litho17w0a...h4mh failed");
      expect(describeEvent({ name: "TransactionFailed", args: { sender: SENDER } })).toBe("A transaction from litho17w0a...h4mh failed");
    });

    it("puts both under a filter, or they show only under All", () => {
      expect(eventCategory("AccountCreated")).toBe("signers");
      expect(eventCategory("TransactionFailed")).toBe("proposals");
    });

    it("describes a freeze without a usable end time, rather than throwing mid-render", () => {
      // new Date(NaN).toISOString() throws, and describeEvent runs inside the render of every
      // history row, so this took the whole screen down rather than one line of it.
      expect(describeEvent({ name: "Frozen", args: {} })).toBe("Vault frozen");
      expect(describeEvent({ name: "Frozen", args: { until: "not a time" } })).toBe("Vault frozen");
      expect(describeEvent({ name: "Frozen", args: { until: 1_797_199_131n } })).toMatch(/^Vault frozen until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
    });

    /**
     * The guard, rather than three examples: every name the indexer can emit must describe as
     * something other than itself. A bare event name on screen is the defect, whatever its name.
     */
    it("leaves no event the indexer sends describing as its own bare name", () => {
      const fromTheIndexer = [
        "AccountCreated", "TransactionFailed", "AccountInitialized", "Deposit", "ProposalCreated",
        "ApprovalAdded", "ApprovalRevoked", "ProposalExecuted", "ProposalCancelled", "SignerAdded",
        "SignerRemoved", "SignerReplaced", "ThresholdChanged", "MinHumanApprovalsChanged",
        "ConfigurationChanged", "DefaultDelaySet", "SelfCallDelaySet", "AssetLimitSet",
        "TargetAllowlistEnabled", "TargetAllowedSet", "TargetDeniedSet", "AgentPermissionSet",
        "AgentTargetSet", "AgentSelectorSet", "AgentAssetLimitSet", "RecoveryConfigured",
        "RecoveryProposed", "RecoveryApproved", "RecoveryCancelled", "RecoveryExecuted",
        "FreezeConfigured", "FreezeVoted", "Frozen", "Unfrozen",
      ];
      for (const name of fromTheIndexer) {
        const text = describeEvent({ name, args: { creator: SENDER, sender: SENDER, signer: SENDER, proposer: SENDER, executor: SENDER, cancelledBy: SENDER, agent: SENDER, target: SENDER, asset: SENDER, oldSigner: SENDER, newSigner: SENDER, amount: 1n, proposalId: 1n, threshold: 1, delay: 60n } });
        expect(text, `${name} has no description, so the History screen shows its bare name`).not.toBe(name);
      }
    });
  });
});
