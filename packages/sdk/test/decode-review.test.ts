import { AbiCoder, Interface, MaxUint256, parseEther, parseUnits, type Provider } from "ethers";
import { describe, expect, it } from "vitest";
import {
  ProposalState,
  Registry,
  SignerType,
  UNKNOWN_CALL_WARNING,
  adminCalls,
  buildReview,
  callBuilders,
  decodeCall,
  proposalIdFromReceipt,
  reviewDraft,
  reviewFields,
  reviewProposal,
  SECURITY_PRESETS,
  presetSetupCalls,
  sanitize,
} from "../src";
import { account, addresses, createVault, deployMock, keys, mock, provider, randomWallet } from "./helpers";

const alice = account(1);
const bob = account(2);

function registry() {
  return new Registry(provider).label(addresses.recorder, "Payroll contract", "contract", true);
}

describe("calldata decoding", () => {
  it("decodes transfers, approvals, NFTs and configuration changes", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const ctx = { vault: vault.address, registry: registry() };
    const to = randomWallet().address;

    const native = await decodeCall(callBuilders.native(to, parseEther("1.5")), 0, ctx);
    expect(native.kind).toBe("native-transfer");
    expect(native.summary).toContain("1.5 LITHO");
    expect(native.warnings).toEqual([]);

    const transfer = await decodeCall(callBuilders.tokenTransfer(addresses.token, to, parseUnits("12", 18)), 0, ctx);
    expect(transfer.kind).toBe("token-transfer");
    expect(transfer.asset?.symbol).toBe("MLEP");
    expect(transfer.amount).toBe(parseUnits("12", 18));
    expect(transfer.recipient).toBe(to);
    expect(transfer.unknownContract).toBe(true);
    expect(transfer.warnings.map((w) => w.code)).toContain("unknown-token");

    const unlimited = await decodeCall(callBuilders.tokenApprove(addresses.token, to, MaxUint256), 0, ctx);
    expect(unlimited.kind).toBe("token-approval");
    expect(unlimited.warnings.map((w) => w.code)).toContain("unlimited-approval");

    const nft = await decodeCall(callBuilders.nftTransfer(addresses.nft, vault.address, to, 7n), 0, ctx);
    expect(nft.kind).toBe("nft-transfer");
    expect(nft.tokenId).toBe(7n);

    const nftAll = await decodeCall(
      callBuilders.contractCall(addresses.nft, ["function setApprovalForAll(address,bool)"], "setApprovalForAll", [to, true]),
      0,
      ctx,
    );
    expect(nftAll.warnings.map((w) => w.code)).toContain("approval-for-all");

    const multi = await decodeCall(callBuilders.multiTokenTransfer(addresses.multi, vault.address, to, 3n, 4n), 0, ctx);
    expect(multi.kind).toBe("nft-transfer");
    expect(multi.amount).toBe(4n);

    const admin = await decodeCall(adminCalls(vault.address).addSigner(to, SignerType.KEY, 2), 0, ctx);
    expect(admin.kind).toBe("configuration");
    expect(admin.adminFunction).toBe("addSigner");
    expect(admin.summary).toMatch(/Add signer .* threshold to 2/);
    expect(admin.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(["configuration-change", "signer-change"]));

    const hash = await decodeCall(adminCalls(vault.address).approveHash(`0x${"ab".repeat(32)}`, true), 0, ctx);
    expect(hash.warnings.map((w) => w.code)).toContain("vault-signs-hash");

    // The recovery threshold is a quorum of guardians, not how many there are.
    const recovery = await decodeCall(adminCalls(vault.address).configureRecovery({ enabled: true, threshold: 2, delay: 86_400n, window: 172_800n }), 0, ctx);
    expect(recovery.summary).toBe("Turn on recovery: 2 guardian approvals, 1 day delay, then 2 days to execute");
  });

  it("flags unknown functions, unknown contracts and calldata to addresses without code", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const ctx = { vault: vault.address, registry: registry() };
    const other = await deployMock("CallRecorder");
    const unknown = await decodeCall(callBuilders.raw(await other.getAddress(), "0xdeadbeef00"), 0, ctx);
    expect(unknown.kind).toBe("unknown-call");
    expect(unknown.decoded).toBe(false);
    expect(unknown.unknownContract).toBe(true);
    expect(unknown.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(["unknown-function", "unknown-contract"]));

    // Trusted contract, unknown function: still a strong warning.
    const trusted = await decodeCall(callBuilders.raw(addresses.recorder, "0xdeadbeef"), 0, ctx);
    expect(trusted.unknownContract).toBe(false);
    expect(trusted.warnings.map((w) => w.code)).toContain("unknown-function");

    // User-supplied ABI decodes it.
    const abi = new Interface(["function record(uint256 tag) payable returns (uint256)"]);
    const decoded = await decodeCall(callBuilders.contractCall(addresses.recorder, abi, "record", [5]), 0, {
      ...ctx,
      userAbis: new Map([[addresses.recorder.toLowerCase(), abi]]),
    });
    expect(decoded.kind).toBe("contract-call");
    expect(decoded.args).toEqual([{ name: "tag", type: "uint256", display: "5" }]);
    expect(decoded.warnings).toEqual([]);

    const eoa = await decodeCall(callBuilders.raw(randomWallet().address, "0xa9059cbb"), 0, ctx);
    expect(eoa.warnings.map((w) => w.code)).toContain("data-to-eoa");

    const bogusSelf = await decodeCall(callBuilders.raw(vault.address, "0xdeadbeef"), 0, ctx);
    expect(bogusSelf.warnings.map((w) => w.code)).toContain("invalid-self-call");
  });

  it("recognizes approvals of proposals on another vault (nested multisig)", async () => {
    const { vault: parent } = await createVault(keys(1, 2), 1);
    const { vault: child } = await createVault(keys(3, 4), 1);
    const decoded = await decodeCall(
      { target: child.address, value: 0n, data: new Interface(["function approve(uint256)"]).encodeFunctionData("approve", [9]) },
      0,
      { vault: parent.address, registry: new Registry(provider) },
    );
    expect(decoded.kind).toBe("nested-approval");
    expect(decoded.summary).toContain("#9");
  });

  it("degrades instead of throwing on malformed calls, odd token decimals and far-future times", async () => {
    const { vault } = await createVault(keys(1, 2), 1, 1, parseEther("1"));
    const { vault: other } = await createVault(keys(3, 4), 1);

    // approve(uint256) on another vault with its argument cut off: an unknown call, not a crash.
    const truncated = await decodeCall({ target: other.address, value: 0n, data: "0xb759f954" }, 0, { vault: vault.address, registry: registry() });
    expect(truncated.kind).toBe("unknown-call");
    expect(truncated.warnings.map((w) => w.code)).toContain("unknown-function");

    // ERC-20 allows 255 decimals but ethers formats at most 80: amounts fall back to base units.
    const odd = registry().addToken({ address: addresses.token, kind: "erc20", symbol: "ODD", name: "Odd", decimals: 200 });
    const snapshot = await vault.snapshot();
    const review = await buildReview({
      snapshot: { ...snapshot, limitedAssets: [{ asset: addresses.token, limit: { maxPerTx: 1n, maxPerDay: 0n }, spentToday: 0n }] },
      calls: [callBuilders.tokenTransfer(addresses.token, bob.address, 5n)],
      registry: odd,
      targets: new Map(),
    });
    expect(review.amounts).toEqual(["5 ODD base units"]);
    expect(review.warnings.find((w) => w.code === "tx-limit")?.message).toContain("5 base units exceeds the per-transaction limit of 1 base units");

    // Detected from the chain, a contract claiming more decimals than any amount can use is not a token.
    const coder = AbiCoder.defaultAbiCoder();
    const chainWith = (decimals: number) =>
      new Registry({
        getCode: async () => "0x00",
        call: async ({ data }: { data: string }) =>
          data.startsWith("0x313ce567") ? coder.encode(["uint8"], [decimals]) : data.startsWith("0x01ffc9a7") ? coder.encode(["bool"], [false]) : coder.encode(["string"], ["ODD"]),
      } as unknown as Provider);
    expect((await chainWith(18).tokenInfo(randomWallet().address))?.decimals).toBe(18);
    expect(await chainWith(200).tokenInfo(randomWallet().address)).toBeNull();

    // An expiry of type(uint64).max is valid on-chain but beyond what Date can show.
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(bob.address, 1n)], { validUntil: 2n ** 64n - 1n })).wait());
    const { review: proposal } = await reviewProposal(vault, id, { registry: registry() });
    expect(proposal.timing.summary).toContain("expires far future");
  });

  it("strips control and bidirectional characters from token metadata", () => {
    expect(sanitize("US‮DC")).toBe("USDC");
    expect(sanitize("\u0000")).toBe("?");
    // 32 characters of content plus the "..." marker. The marker grew from one
    // character to three when the typographic ellipsis went; the CONTENT budget,
    // which is what caps an untrusted token name, is unchanged at 32.
    expect(sanitize("x".repeat(50))).toHaveLength(35);
  });
});

describe("token impersonation", () => {
  it("flags an unknown token that copies the symbol of a trusted token or of LITHO", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const to = randomWallet().address;
    // The configured (trusted) "MLEP" lives at token1363; the MockToken at addresses.token also calls itself MLEP.
    const reg = new Registry(provider).addToken({ address: addresses.token1363, kind: "erc20", symbol: "MLEP", name: "Real", decimals: 18 });
    const fake = await decodeCall(callBuilders.tokenTransfer(addresses.token, to, 1n), 0, { vault: vault.address, registry: reg });
    expect(fake.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(["unknown-token", "token-impersonation"]));
    expect(fake.warnings.find((w) => w.code === "token-impersonation")?.level).toBe("danger");

    // The trusted token itself is not flagged.
    const real = await decodeCall(callBuilders.tokenTransfer(addresses.token1363, to, 1n), 0, { vault: vault.address, registry: reg });
    expect(real.warnings.map((w) => w.code)).not.toContain("token-impersonation");

    // Without a clash there is no impersonation warning, only the unknown-token one.
    const plain = await decodeCall(callBuilders.tokenTransfer(addresses.token, to, 1n), 0, { vault: vault.address, registry: new Registry(provider) });
    expect(plain.warnings.map((w) => w.code)).not.toContain("token-impersonation");

    // Anything calling itself LITHO (any case, with spaces) is flagged.
    expect(reg.symbolClash({ address: addresses.token, kind: "erc20", symbol: " litho ", name: "x", decimals: 18 })?.kind).toBe("native");
  });

  it("strips control characters from NFT metadata too", async () => {
    const info = await new Registry(provider).tokenInfo(addresses.nft);
    expect(info?.kind).toBe("erc721");
    expect(info?.symbol).toBe("MNFT");
  });
});

describe("transaction review", () => {
  it("a preset names the vault once, groups repeated functions and warnings, and calls only a real shortening a removal", async () => {
    const signers = keys(1, 2, 3);
    const { vault } = await createVault(signers, 1);
    const calls = presetSetupCalls(vault.address, SECURITY_PRESETS.personal, signers);
    const snapshot = await vault.snapshot();
    const review = await buildReview({ snapshot, calls, registry: registry(), targets: new Map() });
    expect(review.contracts).toHaveLength(1);
    expect(review.functions).toHaveLength(calls.length);
    expect(reviewFields(review).find((f) => f.key === "function")!.value).toMatch(/^setSelfCallDelay\(bytes4,uint64\) x\d+, setDefaultDelay\(uint64\)$/);
    const codes = review.warnings.map((w) => w.code);
    expect(codes.filter((c) => c === "configuration-change")).toHaveLength(1);
    // The new vault's default delay is already none: setting it to none removes nothing.
    expect(codes).not.toContain("timelock-removed");
    // A vault with a 1-hour default delay: setting it to none is a removal.
    const shortened = await buildReview({ snapshot: { ...snapshot, defaultDelay: 3600n }, calls, registry: registry(), targets: new Map() });
    expect(shortened.warnings.map((w) => w.code)).toContain("timelock-removed");
  });

  it("fills all 14 fields in a fixed order and simulates the batch", async () => {
    const { vault } = await createVault(keys(1, 2), 2, 1, parseEther("3"));
    const to = randomWallet().address;
    const review = await reviewDraft(vault, [callBuilders.native(to, parseEther("1"))], { registry: registry(), from: alice.address });
    const fields = reviewFields(review);
    expect(fields.map((f) => f.label)).toEqual([
      "Action type",
      "Asset",
      "Amount",
      "Recipient",
      "Contract",
      "Function",
      "Decoded calldata",
      "Raw calldata",
      "Simulation result",
      "Required approvals",
      "Current approvals",
      "Expiration / timelock",
      "Policy warnings",
      "Estimated fee",
    ]);
    expect(review.actionType).toBe("LITHO transfer");
    expect(review.amounts).toEqual(["1.0 LITHO"]);
    expect(review.recipients).toEqual([to]);
    expect(review.simulation.status).toBe("success");
    expect(review.simulation.result?.balanceChanges[0]?.delta).toBe(-parseEther("1"));
    expect(review.fees.propose?.maxFee).toBeGreaterThan(0n);
    expect(review.unknownContractCall).toBe(false);
    expect(review.requiresAcknowledgement).toBe(false);
  });

  it("shows the strong warning for unknown contract calls, also when approving an existing proposal", async () => {
    const { vault } = await createVault(keys(1, 2), 2, 1, parseEther("1"));
    const unknown = await deployMock("CallRecorder");
    const calls = [callBuilders.raw(await unknown.getAddress(), "0xdeadbeef")];
    const draft = await reviewDraft(vault, calls, { registry: registry() });
    expect(draft.unknownContractCall).toBe(true);
    expect(draft.requiresAcknowledgement).toBe(true);
    expect(draft.warnings[0]?.message).toBe(UNKNOWN_CALL_WARNING);

    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose(calls)).wait());
    const { review } = await reviewProposal(vault, id, { registry: registry(), from: bob.address });
    expect(review.unknownContractCall).toBe(true);
    expect(review.requiresAcknowledgement).toBe(true);
    expect(review.currentApprovals?.approvers.map((a) => a.signer)).toEqual([alice.address]);
    expect(review.requiredApprovals.total).toBe(2n);
    expect(review.simulation.status).toBe("failed"); // the recorder has no such function
    expect(review.blocked).toBe(true);
  });

  it("reports policy violations, timelocks and daily budgets", async () => {
    const { vault } = await createVault(keys(1, 2), 1, 1, parseEther("10"));
    const admin = adminCalls(vault.address);
    const denied = randomWallet().address;
    const setup = [
      admin.setAssetLimit("0x0000000000000000000000000000000000000000", parseEther("2"), parseEther("3")),
      admin.setTargetDenied(denied, true),
      admin.setDefaultDelay(600),
    ];
    const setupId = proposalIdFromReceipt(await (await vault.withSigner(alice).propose(setup)).wait());
    await (await vault.withSigner(alice).execute(setupId)).wait();

    const review = await reviewDraft(
      vault,
      [callBuilders.native(randomWallet().address, parseEther("2.5")), callBuilders.native(denied, 1n)],
      { registry: registry() },
    );
    const codes = review.warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(["tx-limit", "target-denied", "timelock"]));
    expect(review.blocked).toBe(true);
    expect(review.timing.delaySeconds).toBe(600n);

    const budget = await reviewDraft(vault, [callBuilders.native(randomWallet().address, parseEther("1.5"))], { registry: registry() });
    expect(budget.warnings.map((w) => w.code)).not.toContain("daily-budget");
  });

  it("detects outflows the calldata does not declare", async () => {
    const { vault } = await createVault(keys(1, 2), 1, 1, parseEther("1"));
    const t1363 = mock("MockToken1363", addresses.token1363);
    await (await t1363.getFunction("mint")(vault.address, 1000n)).wait();
    const setId = proposalIdFromReceipt(
      await (await vault.withSigner(alice).propose([adminCalls(vault.address).setAssetLimit(addresses.token1363, 0n, 10_000n)])).wait(),
    );
    await (await vault.withSigner(alice).execute(setId)).wait();
    const call = callBuilders.contractCall(
      addresses.token1363,
      ["function transferAndCall(address,uint256,bytes)"],
      "transferAndCall",
      [bob.address, 400n, "0x"],
    );
    const review = await reviewDraft(vault, [call], { registry: registry() });
    expect(review.simulation.result?.balanceChanges.find((c) => c.asset === addresses.token1363)?.delta).toBe(-400n);
    expect(review.warnings.map((w) => w.code)).toContain("undeclared-outflow");
  });

  it("simulates execution from a caller the vault lets execute, not from a guardian or an inactive agent", async () => {
    const guardian = account(10);
    const agent = account(12);
    const { vault } = await createVault(
      [...keys(1, 2), { address: guardian.address, type: SignerType.RECOVERY }, { address: agent.address, type: SignerType.AGENT }],
      1,
      1,
      parseEther("1"),
    );
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(bob.address, 1n)])).wait());
    for (const from of [guardian.address, agent.address, bob.address]) {
      const { review, details } = await reviewProposal(vault, id, { registry: registry(), from });
      expect(details.state).toBe(ProposalState.READY);
      expect(review.simulation.result?.method).toBe("execute");
      expect(review.simulation.status).toBe("success");
      expect(review.blocked).toBe(false);
    }
  });

  it("buildReview works from supplied data without a chain round-trip for policy", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const snapshot = await vault.snapshot();
    const review = await buildReview({
      snapshot,
      calls: [callBuilders.native(bob.address, 1n)],
      registry: registry(),
      targets: new Map(),
    });
    expect(review.simulation.status).toBe("unavailable");
    expect(reviewFields(review).find((f) => f.key === "simulation")?.value).toBe("Simulation unavailable");
  });
});
