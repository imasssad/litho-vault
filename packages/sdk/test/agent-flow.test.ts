import { parseEther } from "ethers";
import { describe, expect, it } from "vitest";
import { NATIVE_ASSET, ProposalState, SignerType, adminCalls, callBuilders, proposalIdFromReceipt, type AgentPermission } from "../src";
import { account, createVault, provider, randomWallet } from "./helpers";

/**
 * An automated agent (Quantts or any other bot) never imports this SDK's UI code, only `LithoVault`
 * and plain ethers. This is that path, driven with nothing but an ethers `Wallet` and a private
 * key, exactly as a bot process would: no browser, no injected provider, no wallet extension.
 *
 * It also confirms the envelope invariant a bot operator relies on: the agent alone, however many
 * times it approves, never reaches execution without a human — `minHumanCosigners` is enforced on
 * the contract, not only in the UI.
 */

const alice = account(1);
const bob = account(2);
// An "agent" is just another address with SignerType.AGENT — a Quantts-controlled key works the
// same as any other; nothing in the vault or the SDK is aware of what controls it.
const agentKey = account(3);

const PLAIN_TRANSFER = "0x00000000";

function envelope(overrides: Partial<AgentPermission> = {}): AgentPermission {
  return {
    enabled: true,
    canPropose: true,
    canApprove: true,
    canExecute: true,
    requireAIAssessment: false,
    minHumanCosigners: 1,
    maxTxPerDay: 0,
    validAfter: 0n,
    validUntil: 0n,
    ...overrides,
  };
}

describe("an agent signer, driven headlessly (no browser, no wallet extension)", () => {
  it("proposes and executes inside its envelope once a human cosigns; alone it is never enough", async () => {
    const recipient = randomWallet().address;
    const maxPerTx = parseEther("1");
    const { vault } = await createVault(
      [
        { address: alice.address, type: SignerType.KEY },
        { address: bob.address, type: SignerType.KEY },
        { address: agentKey.address, type: SignerType.AGENT },
      ],
      2,
      1,
      parseEther("10"),
    );

    // Grant the envelope: only this recipient, only a plain transfer, capped at 1 LITHO/tx. Config
    // changes are self-calls, so this goes through the normal human propose/approve/execute path.
    const grant = adminCalls(vault.address);
    const grantId = proposalIdFromReceipt(
      await (
        await vault.withSigner(alice).propose([
          grant.setAgentPermission(agentKey.address, envelope()),
          grant.setAgentTarget(agentKey.address, recipient, true),
          grant.setAgentSelector(agentKey.address, PLAIN_TRANSFER, true),
          grant.setAgentAssetLimit(agentKey.address, NATIVE_ASSET, maxPerTx, maxPerTx),
        ])
      ).wait(),
    );
    await (await vault.withSigner(bob).approve(grantId)).wait();
    await (await vault.withSigner(bob).execute(grantId)).wait();

    // The agent — a plain ethers Wallet from a private key, nothing else — proposes within the
    // envelope and is auto-approved as its own proposer, same as a human proposer would be.
    const asAgent = vault.withSigner(agentKey);
    const spend = parseEther("0.4");
    const proposeReceipt = await (await asAgent.propose([callBuilders.native(recipient, spend)])).wait();
    const id = proposalIdFromReceipt(proposeReceipt);
    let details = await vault.proposalDetails(id);
    expect(details.approvals.find((a) => a.signer.toLowerCase() === agentKey.address.toLowerCase())?.approved).toBe(true);

    // The agent's own approval does not satisfy minHumanCosigners — it cannot execute alone.
    expect(details.state).toBe(ProposalState.PENDING);
    await expect(asAgent.execute(id)).rejects.toThrow();

    // One human cosigns; the agent (still just the bare Wallet) can now execute it itself.
    await (await vault.withSigner(alice).approve(id)).wait();
    details = await vault.proposalDetails(id);
    expect(details.state).toBe(ProposalState.READY);
    const before = await provider.getBalance(recipient);
    await (await asAgent.execute(id)).wait();
    expect(await provider.getBalance(recipient)).toBe(before + spend);
    details = await vault.proposalDetails(id);
    expect(details.state).toBe(ProposalState.EXECUTED);
  });

  it("is refused outside its envelope - a different recipient, a bound amount, and any admin self-call", async () => {
    const recipient = randomWallet().address;
    const outsider = randomWallet().address;
    const maxPerTx = parseEther("1");
    const { vault } = await createVault(
      [
        { address: alice.address, type: SignerType.KEY },
        { address: bob.address, type: SignerType.KEY },
        { address: agentKey.address, type: SignerType.AGENT },
      ],
      2,
      1,
      parseEther("10"),
    );
    const grant = adminCalls(vault.address);
    const grantId = proposalIdFromReceipt(
      await (
        await vault.withSigner(alice).propose([
          grant.setAgentPermission(agentKey.address, envelope()),
          grant.setAgentTarget(agentKey.address, recipient, true),
          grant.setAgentSelector(agentKey.address, PLAIN_TRANSFER, true),
          grant.setAgentAssetLimit(agentKey.address, NATIVE_ASSET, maxPerTx, maxPerTx),
        ])
      ).wait(),
    );
    await (await vault.withSigner(bob).approve(grantId)).wait();
    await (await vault.withSigner(bob).execute(grantId)).wait();

    const asAgent = vault.withSigner(agentKey);
    await expect(asAgent.propose([callBuilders.native(outsider, parseEther("0.1"))])).rejects.toThrow();
    await expect(asAgent.propose([callBuilders.native(recipient, maxPerTx + 1n)])).rejects.toThrow();
    await expect(asAgent.propose([adminCalls(vault.address).changeThreshold(1)])).rejects.toThrow();
  });
});
