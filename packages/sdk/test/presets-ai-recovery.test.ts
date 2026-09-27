import { Contract, getAddress, parseEther } from "ethers";
import { describe, expect, it } from "vitest";
import {
  AIMode,
  AITransactionGuardAbi,
  ProposalState,
  RecoveryGuardClient,
  SECURITY_PRESETS,
  SignerType,
  adminCalls,
  assessmentFromReceipt,
  callBuilders,
  canonicalJson,
  describeEvent,
  escalationFor,
  presetSetupCalls,
  presetThresholds,
  proposalIdFromReceipt,
  receiptHash,
  recoveryRequestState,
  signAssessment,
  vaultHistory,
  verifyReceipt,
  type ProvenanceReceipt,
} from "../src";
import { account, addresses, createVault, increaseTime, keys, latestTimestamp, provider, randomWallet } from "./helpers";

const alice = account(1);
const bob = account(2);
const carol = account(3);
const attester = account(9);
const g1 = account(10);
const g2 = account(11);

describe("security presets", () => {
  for (const preset of Object.values(SECURITY_PRESETS)) {
    it(`${preset.name}: applies in one proposal and the vault reports the preset's settings`, async () => {
      const signers = [...keys(1, 2, 3, 4, 5), { address: g1.address, type: SignerType.RECOVERY }, { address: g2.address, type: SignerType.RECOVERY }];
      const { vault } = await createVault(signers, 1, 1, parseEther("1"));
      const calls = presetSetupCalls(vault.address, preset, signers, {
        aiAttester: attester.address,
        allowedTargets: [addresses.recorder],
        nativeDailyLimit: parseEther("100"),
      });
      const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose(calls)).wait());
      await (await vault.withSigner(alice).execute(id)).wait();
      const snap = await vault.snapshot();
      expect(snap.defaultDelay).toBe(BigInt(preset.defaultDelay));
      expect(snap.selfCallDelays.replaceSigner).toBe(BigInt(preset.signerChangeDelay));
      expect(snap.selfCallDelays.setAIConfig).toBe(BigInt(preset.adminDelay));
      expect(snap.targetAllowlistEnabled).toBe(preset.targetAllowlist);
      expect(snap.aiConfig.mode).toBe(preset.aiMode);
      expect(snap.recoveryConfig.enabled).toBe(Boolean(preset.recovery));
      expect(snap.nativeLimit.maxPerDay).toBe(parseEther("100"));
      if (preset.targetAllowlist) expect(await vault.targetAllowed(addresses.recorder)).toBe(true);

      const { threshold, minHumanApprovals } = presetThresholds(preset, signers);
      expect(threshold).toBeGreaterThanOrEqual(1);
      expect(threshold).toBeLessThanOrEqual(5);
      expect(minHumanApprovals).toBeLessThanOrEqual(threshold);
    });
  }

  it("requires an attester for presets that use AI", () => {
    expect(() => presetSetupCalls(alice.address, SECURITY_PRESETS.treasury, keys(1, 2, 3))).toThrow(/attester/);
  });
});

describe("AI assessments and provenance", () => {
  it("records a signed assessment, raises the requirement and verifies the receipt", async () => {
    const { vault } = await createVault(keys(1, 2, 3), 1, 1, parseEther("1"));
    const cfg = {
      mode: AIMode.POLICY_GUARD,
      failMode: 0 as const,
      attester: attester.address,
      maxRiskScore: 9000,
      moderateRisk: 3000,
      highRisk: 7000,
      moderateThreshold: 2,
      highThreshold: 3,
    };
    const setup = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([adminCalls(vault.address).setAIConfig(cfg)])).wait());
    await (await vault.withSigner(alice).execute(setup)).wait();

    const id = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([callBuilders.native(bob.address, 1n)])).wait());
    expect((await vault.proposalDetails(id)).status.aiBlock).toBe(1);
    const p = await vault.proposal(id);
    const now = await latestTimestamp();
    const receipt: ProvenanceReceipt = {
      kind: "litho-vault-ai-receipt",
      version: 1,
      chainId: "31337",
      account: vault.address,
      proposalId: id.toString(),
      callsHash: p.callsHash,
      configEpoch: p.configEpoch.toString(),
      model: { provider: "test", name: "risk-model", version: "1" },
      inputHash: `0x${"11".repeat(32)}`,
      outputHash: `0x${"22".repeat(32)}`,
      riskScore: 7500,
      recommendation: 1,
      reasons: ["New recipient", "Large share of balance"],
      issuedAt: now.toString(),
      expiresAt: (now + 3600n).toString(),
      attester: attester.address,
    };
    const assessment = assessmentFromReceipt(receipt);
    const signature = await signAssessment(attester, 31337n, addresses.aiGuard, vault.address, id, p.callsHash, p.configEpoch, assessment);
    const guard = new Contract(addresses.aiGuard, AITransactionGuardAbi as never, bob);
    await (await guard.getFunction("recordAssessment")(vault.address, id, assessment, signature)).wait();

    const d = await vault.proposalDetails(id);
    expect(d.assessment?.riskScore).toBe(7500);
    expect(d.status.requiredApprovals).toBe(3n);
    expect(escalationFor(cfg, 7500)).toEqual({ required: 3, blocked: false });
    expect(escalationFor(cfg, 9500)).toEqual({ required: null, blocked: true });
    expect(d.state).toBe(ProposalState.PENDING);

    const expected = { chainId: 31337n, account: vault.address, proposalId: id, callsHash: p.callsHash, configEpoch: p.configEpoch, attester: attester.address };
    expect(verifyReceipt(receipt, d.assessment!, expected)).toEqual({ valid: true, problems: [] });
    const tampered = { ...receipt, riskScore: 100 };
    expect(verifyReceipt(tampered, d.assessment!, expected).problems).toEqual(
      expect.arrayContaining(["Receipt hash does not match the on-chain assessment", "Risk result differs from the on-chain assessment"]),
    );
    expect(verifyReceipt(receipt, d.assessment!, { ...expected, proposalId: id + 1n }).valid).toBe(false);
  });

  it("hashes receipts canonically regardless of key order", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
    const r = { kind: "litho-vault-ai-receipt", version: 1 } as unknown as ProvenanceReceipt;
    expect(receiptHash(r)).toBe(receiptHash(JSON.parse(JSON.stringify({ version: 1, kind: "litho-vault-ai-receipt" }))));
  });
});

describe("recovery", () => {
  it("guardians replace a lost key after the delay; history records every step", async () => {
    const signers = [...keys(1, 2), { address: g1.address, type: SignerType.RECOVERY }, { address: g2.address, type: SignerType.RECOVERY }];
    const { vault } = await createVault(signers, 1, 1, parseEther("1"));
    const fromBlock = await provider.getBlockNumber();
    const cfg = { enabled: true, threshold: 2, delay: 86_400n, window: 86_400n };
    const setup = proposalIdFromReceipt(await (await vault.withSigner(alice).propose([adminCalls(vault.address).configureRecovery(cfg)])).wait());
    await (await vault.withSigner(alice).execute(setup)).wait();

    const guard = new RecoveryGuardClient(addresses.recoveryGuard, provider);
    expect(await guard.config(vault.address)).toEqual({ enabled: true, threshold: 2, delay: 86_400n, window: 86_400n });
    const replacement = randomWallet().address;
    const receipt = await (await guard.withSigner(g1).propose(vault.address, bob.address, replacement)).wait();
    const requestId = RecoveryGuardClient.requestIdFromLogs(receipt!.logs);
    await (await guard.withSigner(g2).approve(vault.address, requestId)).wait();
    const epoch = await vault.configEpoch();
    let request = await guard.request(vault.address, requestId);
    expect(request.approvals).toBe(2n);
    expect(recoveryRequestState(request, epoch, 2, await latestTimestamp())).toBe("pending");
    await increaseTime(86_401);
    expect(recoveryRequestState(request, epoch, 2, await latestTimestamp())).toBe("ready");
    await (await guard.withSigner(carol).execute(vault.address, requestId)).wait();
    request = await guard.request(vault.address, requestId);
    expect(recoveryRequestState(request, await vault.configEpoch(), 2, await latestTimestamp())).toBe("executed");
    expect((await vault.signers()).map((s) => s.address)).toContain(getAddress(replacement));
    expect(await guard.requests(vault.address)).toHaveLength(1);

    const events = await vaultHistory(provider, vault.address, { aiGuard: addresses.aiGuard, recoveryGuard: addresses.recoveryGuard }, { fromBlock });
    const names = events.map((e) => e.name);
    expect(names).toEqual(
      expect.arrayContaining(["RecoveryConfigured", "RecoveryProposed", "RecoveryApproved", "RecoveryExecuted", "SignerReplaced", "ProposalExecuted"]),
    );
    expect(events[0]!.blockNumber).toBeGreaterThanOrEqual(events[events.length - 1]!.blockNumber);
    expect(describeEvent(events.find((e) => e.name === "SignerReplaced")!)).toContain("replaced by");
  });
});
