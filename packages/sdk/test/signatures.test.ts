import { Contract, Signature, TypedDataEncoder, parseEther, toBeHex, type HDNodeWallet } from "ethers";
import { describe, expect, it } from "vitest";
import {
  AITransactionGuardAbi,
  NATIVE_ASSET,
  SignerType,
  addSignature,
  adminCalls,
  approvalSigners,
  approvalTypedData,
  assessmentTypedData,
  callBuilders,
  decodeBundle,
  emptyBundle,
  encodeBundle,
  hashCalls,
  isValidSignatureNow,
  mergeBundles,
  parseBundle,
  proposalIdFromReceipt,
  recoverStrict,
  serializeBundle,
  sortSignatures,
  verifyBundle,
  type Call,
} from "../src";
import { account, addresses, createVault, deployMock, keys, provider, randomWallet } from "./helpers";

const alice = account(1);
const bob = account(2);
const carol = account(3);
const dave = account(4);

describe("EIP-712 approvals", () => {
  it("computes the same digest and calls hash as the vault", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 2, 1, parseEther("1"));
    const calls = [callBuilders.native(randomWallet().address, 5n), callBuilders.raw(addresses.recorder, "0x1234", 1n)];
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose(calls, { metadataHash: toBeHex(7, 32) })).wait());
    const proposal = await vault.proposal(id);
    expect(hashCalls(calls)).toBe(proposal.callsHash);
    const typed = approvalTypedData(31337n, vault.address, proposal, await vault.proposalCalls(id));
    expect(TypedDataEncoder.hash(typed.domain, typed.types, typed.message)).toBe(await vault.onchainDigest(id));
  });

  it("refuses to build typed data for calls that differ from the proposal", async () => {
    const { vault } = await createVault(keys(1, 2), 2, 1, parseEther("1"));
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(alice.address, 1n)])).wait());
    const proposal = await vault.proposal(id);
    expect(() => approvalTypedData(31337n, vault.address, proposal, [callBuilders.native(bob.address, 1n)])).toThrow(/do not match/);
  });

  it("matches the AI guard's assessment digest", async () => {
    const { vault } = await createVault(keys(1, 2), 2, 1, parseEther("1"));
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(alice.address, 1n)])).wait());
    const p = await vault.proposal(id);
    const assessment = {
      riskScore: 1234,
      recommendation: 1 as const,
      issuedAt: 100n,
      expiresAt: 200n,
      reasonHash: toBeHex(1, 32),
      receiptHash: toBeHex(2, 32),
    };
    const typed = assessmentTypedData(31337n, addresses.aiGuard, vault.address, id, p.callsHash, p.configEpoch, assessment);
    const guard = new Contract(addresses.aiGuard, AITransactionGuardAbi as never, provider);
    expect(TypedDataEncoder.hash(typed.domain, typed.types, typed.message)).toBe(
      await guard.getFunction("assessmentDigest").staticCall(vault.address, id, assessment),
    );
  });

  it("rejects high-s and bad-v signatures like OpenZeppelin ECDSA", async () => {
    const digest = toBeHex(99, 32);
    const sig = Signature.from(alice.signingKey.sign(digest));
    expect(recoverStrict(digest, sig.serialized)).toBe(alice.address);
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const highS = `0x${sig.r.slice(2)}${toBeHex(n - BigInt(sig.s), 32).slice(2)}${sig.v === 27 ? "1c" : "1b"}`;
    expect(recoverStrict(digest, highS)).toBeNull();
    expect(recoverStrict(digest, `${sig.serialized.slice(0, -2)}00`)).toBeNull();
    expect(recoverStrict(digest, "0x1234")).toBeNull();
  });
});

describe("signature collection", () => {
  it("collects, merges, round-trips and executes an off-chain bundle", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 3, 1, parseEther("1"));
    const dest = randomWallet().address;
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(dest, 7n)])).wait());
    const details = await vault.proposalDetails(id);
    const identity = { chainId: 31337n, vault: vault.address, proposalId: id, configEpoch: details.proposal.configEpoch, digest: details.digest };

    const fromBob = addSignature(emptyBundle(identity), await vault.withSigner(bob).signApproval(id));
    const fromCarol = addSignature(emptyBundle(identity), await vault.withSigner(carol).signApproval(id));
    const merged = mergeBundles(fromBob, fromCarol);
    expect(merged.signatures.map((s) => s.signer)).toEqual(sortSignatures(merged.signatures).map((s) => s.signer));

    const roundTrip = decodeBundle(encodeBundle(parseBundle(serializeBundle(merged))));
    expect(roundTrip).toEqual(merged);

    const check = await verifyBundle(provider, roundTrip, identity, (a) => details.approvals.some((x) => x.signer === a));
    expect(check.invalid).toEqual([]);
    expect(check.valid).toHaveLength(2);

    await (await vault.withSigner(dave).executeWithSignatures(id, check.valid)).wait();
    expect(await provider.getBalance(dest)).toBe(7n);
  });

  it("verifies EIP-1271 contract signers and flags non-signers and forged signatures", async () => {
    const signerContract = await deployMock("MockContractSigner", [dave.address]);
    const { vault } = await createVault(
      [...keys(1, 2), { address: await signerContract.getAddress(), type: SignerType.CONTRACT }],
      2,
      1,
      parseEther("1"),
    );
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(bob.address, 1n)])).wait());
    const d = await vault.proposalDetails(id);
    const identity = { chainId: 31337n, vault: vault.address, proposalId: id, configEpoch: d.proposal.configEpoch, digest: d.digest };
    const typed = approvalTypedData(31337n, vault.address, d.proposal, d.calls);
    const daveSig = await dave.signTypedData(typed.domain, { Call: typed.types.Call!, Approval: typed.types.Approval! }, typed.message);
    expect(await isValidSignatureNow(provider, await signerContract.getAddress(), d.digest, daveSig)).toBe(true);

    let bundle = emptyBundle(identity);
    bundle = addSignature(bundle, { signer: await signerContract.getAddress(), signature: daveSig });
    bundle = addSignature(bundle, { signer: carol.address, signature: await carol.signTypedData(typed.domain, { Call: typed.types.Call!, Approval: typed.types.Approval! }, typed.message) });
    bundle = addSignature(bundle, { signer: bob.address, signature: daveSig });
    const isSigner = (a: string) => d.approvals.some((x) => x.signer === a);
    const check = await verifyBundle(provider, bundle, identity, isSigner);
    expect(check.valid.map((s) => s.signer)).toEqual([await signerContract.getAddress()]);
    expect(check.invalid.find((x) => x.signer === carol.address)?.reason).toMatch(/Not a current signer/);
    expect(check.invalid.find((x) => x.signer === bob.address)?.reason).toMatch(/does not match/);

    await (await vault.withSigner(carol).approveWithSignatures(id, check.valid)).wait();
    expect((await vault.proposalDetails(id)).status.humanApprovals).toBe(2n);
  });

  it("counts only approvals the vault accepts: guardians and agents it would refuse are invalid", async () => {
    const guardian = account(10);
    const agent = account(12);
    const { vault } = await createVault(
      [...keys(1, 2), { address: guardian.address, type: SignerType.RECOVERY }, { address: agent.address, type: SignerType.AGENT }],
      1,
      1,
      parseEther("1"),
    );
    const admin = adminCalls(vault.address);
    const dest = randomWallet().address;
    const configure = async (calls: Call[]) => {
      const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose(calls)).wait());
      await (await vault.withSigner(alice).execute(id)).wait();
    };
    const collect = async (...signers: HDNodeWallet[]) => {
      const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(dest, 1n)])).wait());
      const d = await vault.proposalDetails(id);
      const identity = { chainId: 31337n, vault: vault.address, proposalId: id, configEpoch: d.proposal.configEpoch, digest: d.digest };
      let bundle = emptyBundle(identity);
      for (const s of signers) bundle = addSignature(bundle, await vault.withSigner(s).signApproval(id));
      return { id, identity, bundle };
    };

    // Every signature is genuine, but the vault refuses a guardian and an inactive agent, and one
    // refused approval reverts the whole submission.
    let { id, identity, bundle } = await collect(bob, guardian, agent);
    await expect(vault.withSigner(bob).approveWithSignatures(id, bundle.signatures)).rejects.toThrow();
    const everyone = new Set((await vault.signers()).map((s) => s.address.toLowerCase()));
    let check = await verifyBundle(provider, bundle, identity, (a) => everyone.has(a.toLowerCase()));
    const reason = (a: string) => check.invalid.find((x) => x.signer === a)?.reason;
    expect(check.valid.map((s) => s.signer)).toEqual([bob.address]);
    expect(reason(guardian.address)).toMatch(/not allowed/);
    expect(reason(agent.address)).toMatch(/Agent .* is not authorized/);
    // With the signers' types, guardians are refused without asking the chain.
    check = await verifyBundle(provider, bundle, identity, approvalSigners(await vault.signers()));
    expect(reason(guardian.address)).toMatch(/guardians cannot approve/);
    await (await vault.withSigner(bob).approveWithSignatures(id, check.valid)).wait();

    // An active agent that may approve still needs every call inside its envelope.
    const permission = { enabled: true, canPropose: false, canApprove: true, canExecute: false, requireAIAssessment: false, minHumanCosigners: 0, maxTxPerDay: 0, validAfter: 0n, validUntil: 0n };
    await configure([admin.setAgentPermission(agent.address, permission)]);
    ({ id, identity, bundle } = await collect(agent));
    check = await verifyBundle(provider, bundle, identity, approvalSigners(await vault.signers()));
    expect(check.valid).toEqual([]);
    expect(reason(agent.address)).toMatch(/may not call/);

    await configure([
      admin.setAgentTarget(agent.address, dest, true),
      admin.setAgentSelector(agent.address, "0x00000000", true),
      admin.setAgentAssetLimit(agent.address, NATIVE_ASSET, 1n, 1n),
    ]);
    ({ id, identity, bundle } = await collect(agent));
    check = await verifyBundle(provider, bundle, identity, approvalSigners(await vault.signers()));
    expect(check.valid.map((s) => s.signer)).toEqual([agent.address]);
    await (await vault.withSigner(bob).approveWithSignatures(id, check.valid)).wait();
  });

  it("merging never replaces a collected signature, whichever bundle arrives first", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 2, 1);
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(dave.address, 1n)])).wait());
    const d = await vault.proposalDetails(id);
    const identity = { chainId: 31337n, vault: vault.address, proposalId: id, configEpoch: d.proposal.configEpoch, digest: d.digest };
    const good = await vault.withSigner(bob).signApproval(id);
    const forged = { signer: bob.address, signature: (await vault.withSigner(carol).signApproval(id)).signature };
    const collected = addSignature(emptyBundle(identity), good);
    const crafted = addSignature(emptyBundle(identity), forged);
    const isSigner = approvalSigners(await vault.signers());
    for (const merged of [mergeBundles(collected, crafted), mergeBundles(crafted, collected)]) {
      const check = await verifyBundle(provider, decodeBundle(encodeBundle(merged)), identity, isSigner);
      expect(check.valid).toEqual([good]);
      expect(check.invalid).toEqual([]);
    }
    // The signer's own fresh signature replaces whatever the bundle held for them.
    expect(addSignature(crafted, good).signatures).toEqual([good]);
  });

  it("a signer's signature no longer counts once they revoked their approval", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 2, 1);
    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(dave.address, 1n)])).wait());
    const d = await vault.proposalDetails(id);
    const identity = { chainId: 31337n, vault: vault.address, proposalId: id, configEpoch: d.proposal.configEpoch, digest: d.digest };
    const bundle = addSignature(emptyBundle(identity), await vault.withSigner(bob).signApproval(id));
    const isSigner = approvalSigners(await vault.signers());
    expect((await verifyBundle(provider, bundle, identity, isSigner)).valid).toHaveLength(1);
    await (await vault.withSigner(dave).approveWithSignatures(id, bundle.signatures)).wait();
    await (await vault.withSigner(bob).revoke(id)).wait();
    const check = await verifyBundle(provider, bundle, identity, isSigner);
    expect(check.valid).toEqual([]);
    expect(check.invalid).toEqual([{ signer: bob.address, reason: expect.stringContaining("Revoked") }]);
  });

  it("rejects bundles for another proposal, vault or chain", async () => {
    const identity = { chainId: 31337n, vault: alice.address, proposalId: 1n, configEpoch: 1n, digest: toBeHex(1, 32) };
    const a = emptyBundle(identity);
    expect(() => mergeBundles(a, emptyBundle({ ...identity, proposalId: 2n }))).toThrow(/different proposal/);
    expect(() => mergeBundles(a, emptyBundle({ ...identity, chainId: 9005n }))).toThrow();
    const signed = addSignature(a, { signer: bob.address, signature: "0x00" });
    const check = await verifyBundle(provider, signed, { ...identity, configEpoch: 2n }, () => true);
    expect(check.valid).toEqual([]);
    expect(check.invalid[0]?.reason).toMatch(/different proposal/);
  });

  it("rejects malformed approval files", () => {
    expect(() => parseBundle("not json")).toThrow(/Not a valid/);
    expect(() => parseBundle(JSON.stringify({ kind: "other" }))).toThrow(/Not a Litho Vault/);
    const good = emptyBundle({ chainId: 1n, vault: alice.address, proposalId: 1n, configEpoch: 1n, digest: toBeHex(1, 32) });
    expect(() => parseBundle(JSON.stringify({ ...good, vault: "0x123" }))).toThrow(/vault/);
    expect(() => parseBundle(JSON.stringify({ ...good, signatures: [{ signer: "x", signature: "0x" }] }))).toThrow(/signer/);
    expect(() => parseBundle(JSON.stringify({ ...good, chainId: "-1" }))).toThrow();
    expect(() => decodeBundle("!!!")).toThrow(/Invalid approvals link/);
  });
});
