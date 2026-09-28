import { concat, keccak256 } from "ethers";
import { describe, expect, it } from "vitest";
import { approvalDeviceHashes, approvalDigest, approvalTypedData, hashCalls } from "../src";

describe("hardware wallet hashes", () => {
  it("are the two halves of the EIP-712 digest the vault checks", () => {
    const calls = [{ target: "0x1111111111111111111111111111111111111111", value: 10n, data: "0x" }];
    const proposal = { id: 7n, metadataHash: `0x${"ab".repeat(32)}`, executableAt: 0n, validUntil: 2n ** 40n, configEpoch: 3n, callsHash: hashCalls(calls) };
    const typed = approvalTypedData(9005n, "0x2222222222222222222222222222222222222222", proposal, calls);
    const { domainHash, messageHash } = approvalDeviceHashes(typed);
    // What a Ledger or Trezor signs: keccak256(0x1901 ‖ domainHash ‖ messageHash).
    expect(keccak256(concat(["0x1901", domainHash, messageHash]))).toBe(approvalDigest(typed));
  });
});
