import { Contract, parseEther } from "ethers";
import { describe, expect, it } from "vitest";
import {
  LithoVaultLensAbi,
  ProposalState,
  SignerType,
  VaultFactory,
  adminCalls,
  callBuilders,
  proposalIdFromReceipt,
  validateVaultConfig,
} from "../src";
import { account, addresses, createVault, increaseTime, keys, provider, randomWallet } from "./helpers";

const alice = account(1);
const bob = account(2);
const carol = account(3);
const lens = new Contract(addresses.lens, LithoVaultLensAbi as never, provider);

async function lensState(vault: string, id: bigint) {
  return Number(await lens.getFunction("proposalState").staticCall(vault, id));
}

describe("vault creation", () => {
  it("predicts the CREATE2 address and reads the configuration back", async () => {
    const { vault, predicted, created } = await createVault(keys(1, 2, 3), 2, 1, parseEther("5"));
    expect(created.account).toBe(predicted);
    expect(await vault.isVault()).toBe(true);
    const snap = await vault.snapshot();
    expect(snap.chainId).toBe(31337n);
    expect(snap.standard).toBe("LEP100-15");
    expect(snap.threshold).toBe(2n);
    expect(snap.minHumanApprovals).toBe(1n);
    expect(snap.configEpoch).toBe(1n);
    expect(snap.balance).toBe(parseEther("5"));
    expect(snap.signers.map((s) => s.address)).toEqual([alice.address, bob.address, carol.address]);
    expect(snap.counts.humans).toBe(3n);
    expect(snap.aiGuard.toLowerCase()).toBe(addresses.aiGuard.toLowerCase());
    expect(Object.keys(snap.selfCallDelays)).toContain("replaceSigner");
    const factory = new VaultFactory(addresses.factory, provider);
    expect(await factory.isAccount(vault.address)).toBe(true);
  });

  it("validates configurations before sending", () => {
    const a = randomWallet().address;
    expect(validateVaultConfig({ signers: [], threshold: 1, minHumanApprovals: 1, salt: "0x" })).toContain("Add at least one signer");
    expect(
      validateVaultConfig({ signers: [{ address: a, type: SignerType.KEY }, { address: a, type: SignerType.KEY }], threshold: 1, minHumanApprovals: 1, salt: "0x" }).join(),
    ).toMatch(/listed twice/);
    expect(
      validateVaultConfig({ signers: [{ address: a, type: SignerType.AGENT }], threshold: 1, minHumanApprovals: 1, salt: "0x" }).join(),
    ).toMatch(/human signer/);
    expect(
      validateVaultConfig({ signers: keys(1, 2), threshold: 3, minHumanApprovals: 1, salt: "0x" }).join(),
    ).toMatch(/Threshold must be between 1 and 2/);
    expect(validateVaultConfig({ signers: keys(1, 2), threshold: 2, minHumanApprovals: 1, salt: "0x" })).toEqual([]);
  });

  it("lists vaults created through the factory from events", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    const factory = new VaultFactory(addresses.factory, provider);
    const created = await factory.createdVaults(0);
    expect(created.map((c) => c.account)).toContain(vault.address);
  });
});

describe("proposal lifecycle", () => {
  it("moves PENDING -> READY -> EXECUTED and matches the lens at every step", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 2, 1, parseEther("3"));
    const dest = randomWallet().address;
    const receipt = await (await vault.withSigner(alice).propose([callBuilders.native(dest, parseEther("1"))])).wait();
    const id = proposalIdFromReceipt(receipt);
    let d = await vault.proposalDetails(id);
    expect(d.state).toBe(ProposalState.PENDING);
    expect(d.state).toBe(await lensState(vault.address, id));
    expect(d.approvals.filter((a) => a.approved).map((a) => a.signer)).toEqual([alice.address]);
    expect(d.digest).toBe(await vault.onchainDigest(id));

    await (await vault.withSigner(bob).approve(id)).wait();
    d = await vault.proposalDetails(id);
    expect(d.state).toBe(ProposalState.READY);
    expect(d.state).toBe(await lensState(vault.address, id));
    expect(d.status.humanApprovals).toBe(2n);

    await (await vault.withSigner(bob).revoke(id)).wait();
    expect((await vault.proposalDetails(id)).state).toBe(ProposalState.PENDING);
    await (await vault.withSigner(carol).approve(id)).wait();
    await (await vault.withSigner(carol).execute(id)).wait();
    d = await vault.proposalDetails(id);
    expect(d.state).toBe(ProposalState.EXECUTED);
    expect(d.state).toBe(await lensState(vault.address, id));
    expect(await provider.getBalance(dest)).toBe(parseEther("1"));
  });

  it("supports direct cancel by the proposer and quorum cancel of anyone's proposal", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 2, 1, parseEther("1"));
    const mk = async (who = alice) =>
      proposalIdFromReceipt(await (await vault.withSigner(who).propose([callBuilders.native(randomWallet().address, 1n)])).wait());
    const own = await mk();
    await (await vault.withSigner(alice).cancel(own)).wait();
    expect((await vault.proposalDetails(own)).state).toBe(ProposalState.CANCELLED);

    const bobs = await mk(bob);
    await expect(vault.withSigner(alice).cancel(bobs)).rejects.toThrow();
    const cancelId = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([adminCalls(vault.address).cancelProposal(bobs)])).wait());
    await (await vault.withSigner(carol).approve(cancelId)).wait();
    await (await vault.withSigner(carol).execute(cancelId)).wait();
    expect((await vault.proposalDetails(bobs)).state).toBe(ProposalState.CANCELLED);
  });

  it("reports QUEUED under a timelock, EXPIRED after validUntil and STALE after a config change", async () => {
    const { vault } = await createVault(keys(1, 2), 1, 1, parseEther("1"));
    const v = vault.withSigner(alice);
    const run = async (calls: Parameters<typeof v.propose>[0], opts = {}) => {
      const id = proposalIdFromReceipt(await (await v.propose(calls, opts)).wait());
      return id;
    };
    const setDelay = await run([adminCalls(vault.address).setDefaultDelay(3600)]);
    await (await v.execute(setDelay)).wait();

    const queued = await run([callBuilders.native(randomWallet().address, 1n)]);
    expect((await vault.proposalDetails(queued)).state).toBe(ProposalState.QUEUED);
    expect(await lensState(vault.address, queued)).toBe(ProposalState.QUEUED);
    const now = BigInt((await provider.getBlock("latest"))!.timestamp);
    const expiring = await run([callBuilders.native(randomWallet().address, 1n)], { validUntil: now + 4000n });
    await increaseTime(3601);
    expect((await vault.proposalDetails(queued)).state).toBe(ProposalState.READY);
    await increaseTime(1000);
    expect((await vault.proposalDetails(expiring)).state).toBe(ProposalState.EXPIRED);
    expect(await lensState(vault.address, expiring)).toBe(ProposalState.EXPIRED);

    const change = await run([adminCalls(vault.address).changeThreshold(2)]);
    await increaseTime(3601);
    await (await v.execute(change)).wait();
    expect((await vault.proposalDetails(queued)).state).toBe(ProposalState.STALE);
    expect(await lensState(vault.address, queued)).toBe(ProposalState.STALE);
  });

  it("lists proposals newest first with paging", async () => {
    const { vault } = await createVault(keys(1, 2), 2, 1, parseEther("1"));
    for (let i = 0; i < 3; i++) await (await vault.withSigner(alice).propose([callBuilders.native(randomWallet().address, 1n)])).wait();
    const page = await vault.listProposals({ limit: 2 });
    expect(page.map((p) => p.proposal.id)).toEqual([3n, 2n]);
    expect((await vault.listProposals({ offset: 2, limit: 2 })).map((p) => p.proposal.id)).toEqual([1n]);
  });

  it("refuses writes without a wallet", async () => {
    const { vault } = await createVault(keys(1, 2), 1);
    await expect(vault.approve(1n)).rejects.toThrow(/Connect a wallet/);
  });
});
