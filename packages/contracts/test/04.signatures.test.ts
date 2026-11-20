import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  SignerType,
  approvalDomain,
  baseFixture,
  call,
  createAccount,
  govern,
  proposeAndApprove,
  selfCall,
  signApproval,
  signatureBundle,
  approvalStatus,
} from "./helpers";

const SECP256K1_N = BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141");

describe("04 · Off-chain signatures, replay protection and contract signers", function () {
  it("computes the same EIP-712 domain a wallet uses", async function () {
    const { account } = await loadFixture(baseFixture);
    // ERC-5267: wallets read the domain from eip712Domain(). It lives on the signature oracle
    // now rather than on the account (the account was at the EIP-170 limit), reached through the
    // account's own signatureOracle() so a caller still only needs the vault address to find it.
    const oracle = await ethers.getContractAt("SignatureOracle", await account.signatureOracle());
    const d = await oracle.eip712Domain(await account.getAddress());
    const expected = await approvalDomain(account);
    expect([d.name, d.version, d.chainId, d.verifyingContract]).to.deep.equal([
      expected.name,
      expected.version,
      expected.chainId,
      expected.verifyingContract,
    ]);
    await expect(account.approvalDigest(99)).to.be.revertedWithCustomError(account, "ProposalNotFound");
  });

  it("uses the type strings and domain of the shared LEP100-15 signing vectors", async function () {
    // conformance/lep100-15.signing-vectors.json: the vectors other implementations check against
    // (generated and cross-checked by packages/sdk/test/signing-vectors.test.ts).
    const shared = JSON.parse(readFileSync(join(__dirname, "..", "conformance", "lep100-15.signing-vectors.json"), "utf8"));
    const { account } = await loadFixture(baseFixture);
    // The typehashes live in SignatureOracle now (the account was at the EIP-170 limit), so the
    // conformance vectors are pinned to the oracle the account actually uses, read off the account.
    const oracle = await ethers.getContractAt("SignatureOracle", await account.signatureOracle());
    expect(await oracle.CALL_TYPEHASH()).to.equal(shared.types.typehashes.Call);
    expect(await oracle.APPROVAL_TYPEHASH()).to.equal(shared.types.typehashes.Approval);
    const d = await oracle.eip712Domain(await account.getAddress());
    expect([d.name, d.version]).to.deep.equal([shared.vectors[0].domain.name, shared.vectors[0].domain.version]);
  });

  it("a relayer executes with signatures collected off-chain (gasless for signers)", async function () {
    const { account, alice, bob, carol, frank, eve } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address, "0x", ethers.parseEther("1"))]);
    const bundle = await signatureBundle([bob, carol], account, id);
    const tx = account.connect(eve).executeWithSignatures(id, bundle);
    await expect(tx).to.emit(account, "ProposalExecuted").withArgs(id, eve.address);
    await expect(tx).to.changeEtherBalance(frank, ethers.parseEther("1"));
    expect(await account.isApproved(id, bob.address)).to.equal(true);
    expect(await account.isApproved(id, carol.address)).to.equal(true);
  });

  it("the execution trigger is permissionless by policy, and this test IS that policy's record", async function () {
    // Autha LVT-09. An earlier revision refused an empty bundle here and claimed a non-empty one
    // "authenticates the relayer". It does not: approval signatures are served publicly by the
    // indexer and are not bound to the caller, so anyone holding one can replay it. The honest
    // policy, now documented on `execute`: once a proposal has its quorum and its timelock has
    // run, WHO pulls the trigger is not a control, and the code no longer pretends it is.
    const { account, alice, bob, frank, eve } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address, "0x", 1n)], [bob]);
    // `execute` still refuses non-signers — a convenience against mistaken calls, not a control:
    await expect(account.connect(eve).execute(id)).to.be.revertedWithCustomError(account, "NotAuthorized");
    // …because the same outsider triggers the same execution with an empty bundle (nothing about
    // eve is checked; everything about the PROPOSAL is: quorum, timelock, gates):
    await expect(account.connect(eve).executeWithSignatures(id, [])).to.changeEtherBalance(frank, 1n);
  });

  it("what the permissionless trigger cannot do: run anything short of quorum or timelock", async function () {
    const { account, alice, bob, carol, frank, eve } = await loadFixture(baseFixture);
    // Short of quorum: replaying a signer's own signature adds nothing that was not approved.
    const short = await proposeAndApprove(account, alice, [call(frank.address, "0x", 1n)]);
    const aliceSig = await signatureBundle([alice], account, short);
    await expect(account.connect(eve).executeWithSignatures(short, aliceSig)).to.be.revertedWithCustomError(account, "NotReady");
    // Under timelock: the trigger cannot hurry a delayed proposal.
    await govern(account, [alice, bob], "setDefaultDelay", [3600]);
    const delayed = await proposeAndApprove(account, alice, [call(frank.address, "0x", 1n)], [bob]);
    const bundle = await signatureBundle([bob, carol], account, delayed);
    await expect(account.connect(eve).executeWithSignatures(delayed, bundle)).to.be.revertedWithCustomError(account, "TimelockActive");
  });

  it("records signatures without executing, and skips signers who already approved", async function () {
    const { account, alice, bob, frank, eve } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address)]);
    const bundle = await signatureBundle([alice, bob], account, id); // alice already approved on-chain
    await expect(account.connect(eve).approveWithSignatures(id, bundle))
      .to.emit(account, "ApprovalAdded")
      .withArgs(id, bob.address);
    expect((await approvalStatus(account, id)).humanApprovals).to.equal(2n);
  });

  it("a revoked approval cannot be restored by replaying the signer's signature", async function () {
    const { account, alice, bob, frank, eve } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address, "0x", 1n)]);
    const bobSig = await signatureBundle([bob], account, id);
    await account.connect(eve).approveWithSignatures(id, bobSig);
    await account.connect(bob).revoke(id);
    expect(await account.approvalRevoked(id, bob.address)).to.equal(true);
    // The old signature is skipped, so the proposal stays below the threshold.
    await account.connect(eve).approveWithSignatures(id, bobSig);
    expect(await account.isApproved(id, bob.address)).to.equal(false);
    await expect(account.connect(eve).executeWithSignatures(id, bobSig)).to.be.revertedWithCustomError(account, "NotReady");
    // Only Bob himself can approve again, on-chain.
    await account.connect(bob).approve(id);
    expect(await account.approvalRevoked(id, bob.address)).to.equal(false);
    await expect(account.connect(alice).execute(id)).to.changeEtherBalance(frank, 1n);
  });

  it("an executed proposal cannot be executed again with the same signatures (replay)", async function () {
    const { account, alice, bob, carol, frank, eve } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address, "0x", 1n)]);
    const bundle = await signatureBundle([bob, carol], account, id);
    await account.connect(eve).executeWithSignatures(id, bundle);
    await expect(account.connect(eve).executeWithSignatures(id, bundle)).to.be.revertedWithCustomError(account, "NotPending");
    await expect(account.connect(eve).approveWithSignatures(id, bundle)).to.be.revertedWithCustomError(account, "NotPending");
  });

  it("signatures for one chain are rejected on another (cross-chain replay)", async function () {
    const { account, alice, bob, frank, eve } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address)]);
    const sig = await signApproval(bob, account, id, { chainId: 9005n });
    await expect(account.connect(eve).approveWithSignatures(id, [{ signer: bob.address, signature: sig }]))
      .to.be.revertedWithCustomError(account, "InvalidSignature")
      .withArgs(bob.address);
  });

  it("signatures for one account are rejected by another with the same proposal ID", async function () {
    const { account, factory, alice, bob, carol, frank, eve } = await loadFixture(baseFixture);
    const twin = await createAccount(factory, [alice.address, bob.address, carol.address], [1, 1, 1], 2, 1, ethers.id("twin"));
    const idA = await proposeAndApprove(account, alice, [call(frank.address)]);
    const idB = await proposeAndApprove(twin, alice, [call(frank.address)]);
    expect(idA).to.equal(idB);
    const sig = await signApproval(bob, account, idA);
    await expect(twin.connect(eve).approveWithSignatures(idB, [{ signer: bob.address, signature: sig }])).to.be.revertedWithCustomError(
      twin,
      "InvalidSignature",
    );
  });

  it("a signature for one proposal cannot approve a different (mutated) proposal", async function () {
    const { account, alice, bob, frank, eve } = await loadFixture(baseFixture);
    const id1 = await proposeAndApprove(account, alice, [call(frank.address, "0x", 1n)]);
    const id2 = await proposeAndApprove(account, alice, [call(frank.address, "0x", 1000n)]);
    const sigFor1 = await signApproval(bob, account, id1);
    await expect(
      account.connect(eve).approveWithSignatures(id2, [{ signer: bob.address, signature: sigFor1 }]),
    ).to.be.revertedWithCustomError(account, "InvalidSignature");
    // The digest also changes with every field of the proposal.
    expect(await account.approvalDigest(id1)).to.not.equal(await account.approvalDigest(id2));
  });

  it("signatures collected before a configuration change are useless afterwards (stale epoch)", async function () {
    const { account, alice, bob, carol, dave, frank, eve } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address)]);
    const bundle = await signatureBundle([bob, carol], account, id);
    await govern(account, [alice, bob], "addSigner", [dave.address, SignerType.KEY, 2]);
    await expect(account.connect(eve).executeWithSignatures(id, bundle)).to.be.revertedWithCustomError(account, "StaleProposal");
  });

  it("rejects unsorted or duplicated signer entries", async function () {
    const { account, alice, bob, carol, frank, eve } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address)]);
    const bundle = await signatureBundle([bob, carol], account, id);
    await expect(account.connect(eve).approveWithSignatures(id, [bundle[1], bundle[0]])).to.be.revertedWithCustomError(
      account,
      "UnsortedSignatures",
    );
    await expect(account.connect(eve).approveWithSignatures(id, [bundle[0], bundle[0]])).to.be.revertedWithCustomError(
      account,
      "UnsortedSignatures",
    );
  });

  it("rejects a signature from the wrong key, a malleable signature, and garbage", async function () {
    const { account, alice, bob, carol, frank, eve } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address)]);
    const bobSig = await signApproval(bob, account, id);
    await expect(account.connect(eve).approveWithSignatures(id, [{ signer: carol.address, signature: bobSig }]))
      .to.be.revertedWithCustomError(account, "InvalidSignature")
      .withArgs(carol.address);
    const sig = ethers.Signature.from(bobSig);
    const highS = ethers.toBeHex(SECP256K1_N - BigInt(sig.s), 32);
    const malleable = ethers.concat([sig.r, highS, sig.v === 27 ? "0x1c" : "0x1b"]);
    await expect(account.connect(eve).approveWithSignatures(id, [{ signer: bob.address, signature: malleable }])).to.be.revertedWithCustomError(
      account,
      "InvalidSignature",
    );
    await expect(account.connect(eve).approveWithSignatures(id, [{ signer: bob.address, signature: "0x1234" }])).to.be.revertedWithCustomError(
      account,
      "InvalidSignature",
    );
  });

  it("valid signatures from non-signers, removed signers or guardians do not approve", async function () {
    const { account, factory, alice, bob, carol, frank, eve, grace } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address)]);
    await expect(
      account.connect(frank).approveWithSignatures(id, [{ signer: eve.address, signature: await signApproval(eve, account, id) }]),
    ).to.be.revertedWithCustomError(account, "NotAuthorized");

    const withGuardian = await createAccount(
      factory,
      [alice.address, bob.address, grace.address],
      [SignerType.KEY, SignerType.KEY, SignerType.RECOVERY],
      2,
      1,
      ethers.id("guardian"),
    );
    const gid = await proposeAndApprove(withGuardian, alice, [call(frank.address)]);
    await expect(
      withGuardian
        .connect(frank)
        .approveWithSignatures(gid, [{ signer: grace.address, signature: await signApproval(grace, withGuardian, gid) }]),
    ).to.be.revertedWithCustomError(withGuardian, "NotAuthorized");
    await expect(withGuardian.connect(grace).approve(gid)).to.be.revertedWithCustomError(withGuardian, "NotAuthorized");
    void carol;
  });

  it("supports EIP-1271 contract signers (hardware/HSM/MPC wallets as contracts)", async function () {
    const { factory, alice, bob, dave, frank, eve } = await loadFixture(baseFixture);
    const contractSigner = await (await ethers.getContractFactory("MockContractSigner")).deploy(dave.address);
    const cs = await contractSigner.getAddress();
    const acc = await createAccount(factory, [alice.address, cs, bob.address], [SignerType.KEY, SignerType.CONTRACT, SignerType.KEY], 2, 1, ethers.id("cs"));
    await dave.sendTransaction({ to: await acc.getAddress(), value: 10n });

    // Off-chain: the contract validates its owner's signature.
    const id = await proposeAndApprove(acc, alice, [call(frank.address, "0x", 5n)]);
    const daveSig = await signApproval(dave, acc, id);
    await expect(acc.connect(eve).executeWithSignatures(id, [{ signer: cs, signature: daveSig }])).to.changeEtherBalance(frank, 5n);

    // The contract can refuse (e.g. revoked key) and then the signature does not count.
    const id2 = await proposeAndApprove(acc, alice, [call(frank.address, "0x", 1n)]);
    await contractSigner.setForceInvalid(true);
    await expect(
      acc.connect(eve).approveWithSignatures(id2, [{ signer: cs, signature: await signApproval(dave, acc, id2) }]),
    ).to.be.revertedWithCustomError(acc, "InvalidSignature");

    // On-chain: the contract signer approves directly.
    await contractSigner.setForceInvalid(false);
    await contractSigner.connect(dave).forward(await acc.getAddress(), acc.interface.encodeFunctionData("approve", [id2]));
    expect(await acc.isApproved(id2, cs)).to.equal(true);
  });

  it("nests multisigs: a child account approves in its parent through its own quorum", async function () {
    const { factory, alice, bob, carol, dave, frank, eve } = await loadFixture(baseFixture);
    const child = await createAccount(factory, [carol.address, dave.address], [1, 1], 2, 1, ethers.id("child"));
    const childAddr = await child.getAddress();
    const parent = await createAccount(factory, [alice.address, childAddr], [SignerType.KEY, SignerType.CONTRACT], 2, 1, ethers.id("parent"));
    await alice.sendTransaction({ to: await parent.getAddress(), value: 100n });

    // Path 1: the child's quorum approves the parent's EIP-712 digest (EIP-1271 signature).
    const id = await proposeAndApprove(parent, alice, [call(frank.address, "0x", 40n)]);
    const digest = await parent.approvalDigest(id);
    expect(await child.isValidSignature(digest, "0x")).to.equal("0xffffffff");
    await govern(child, [carol, dave], "approveHash", [digest, true]);
    expect(await child.isValidSignature(digest, "0x")).to.equal("0x1626ba7e");
    await expect(parent.connect(eve).executeWithSignatures(id, [{ signer: childAddr, signature: "0x" }])).to.changeEtherBalance(
      frank,
      40n,
    );

    // Path 2: the child's quorum calls parent.approve directly.
    const id2 = await proposeAndApprove(parent, alice, [call(frank.address, "0x", 1n)]);
    await govern(child, [carol, dave], "approveHash", [digest, false]);
    expect(await child.isValidSignature(digest, "0x")).to.equal("0xffffffff");
    const cid = await proposeAndApprove(child, carol, [call(await parent.getAddress(), parent.interface.encodeFunctionData("approve", [id2]))], [dave]);
    await child.connect(carol).execute(cid);
    expect(await parent.isApproved(id2, childAddr)).to.equal(true);
    void bob;
    void selfCall;
  });

  it("does not execute when signatures are not enough", async function () {
    const { account, alice, frank, eve } = await loadFixture(baseFixture);
    const id = await proposeAndApprove(account, alice, [call(frank.address)]);
    // Alice's own signature re-proves an approval already counted: valid authentication, still
    // one approval against a threshold of two. (An EMPTY bundle now fails earlier, as
    // NotAuthorized — see the empty-bundle test above.)
    const bundle = await signatureBundle([alice], account, id);
    await expect(account.connect(eve).executeWithSignatures(id, bundle)).to.be.revertedWithCustomError(account, "NotReady");
  });
});
