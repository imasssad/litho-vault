import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  AIFailMode,
  AIMode,
  NATIVE,
  SignerType,
  baseFixture,
  call,
  createAccount,
  govern,
  governBatch,
  increaseTime,
  makeAssessment,
  proposeAndApprove,
  selfCall,
  signAssessment,
  approvalStatus,
} from "./helpers";

function aiConfig(attester: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    mode: AIMode.POLICY_GUARD,
    failMode: AIFailMode.FAIL_CLOSED,
    attester,
    maxRiskScore: 9000,
    moderateRisk: 5000,
    highRisk: 7500,
    moderateThreshold: 3,
    highThreshold: 3,
    ...overrides,
  };
}

describe("09 · AI transaction guard", function () {
  async function aiFixture() {
    const f = await baseFixture();
    return { ...f, attester: f.grace };
  }

  async function record(f: Awaited<ReturnType<typeof aiFixture>>, id: bigint, risk: number, ttl = 3600n) {
    const a = await makeAssessment(risk, ttl);
    const sig = await signAssessment(f.attester, f.aiGuard, f.account, id, a);
    await f.aiGuard.recordAssessment(await f.account.getAddress(), id, a, sig);
    return a;
  }

  it("validates the AI configuration", async function () {
    const { account, alice, bob, attester } = await loadFixture(aiFixture);
    for (const bad of [
      aiConfig(ethers.ZeroAddress),
      aiConfig(attester.address, { maxRiskScore: 10001 }),
      aiConfig(attester.address, { highRisk: 10001 }),
      aiConfig(attester.address, { moderateRisk: 8000, highRisk: 7000 }),
      aiConfig(attester.address, { moderateThreshold: 3, highThreshold: 2 }),
    ]) {
      const id = await proposeAndApprove(account, alice, [await selfCall(account, "setAIConfig", [bad])], [bob]);
      await expect(account.connect(alice).execute(id)).to.be.revertedWithCustomError(account, "CallFailed");
    }
  });

  it("is off by default: no assessments accepted and execution unaffected", async function () {
    const f = await loadFixture(aiFixture);
    const id = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)], [f.bob]);
    const a = await makeAssessment(100);
    await expect(
      f.aiGuard.recordAssessment(await f.account.getAddress(), id, a, await signAssessment(f.attester, f.aiGuard, f.account, id, a)),
    ).to.be.revertedWithCustomError(f.aiGuard, "AIDisabled");
    await f.account.connect(f.alice).execute(id);
  });

  it("ADVISORY mode records assessments but never affects execution", async function () {
    const f = await loadFixture(aiFixture);
    await govern(f.account, [f.alice, f.bob], "setAIConfig", [aiConfig(f.attester.address, { mode: AIMode.ADVISORY })]);
    const id = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)], [f.bob]);
    await record(f, id, 9999);
    expect((await f.aiGuard.assessmentOf(await f.account.getAddress(), id)).riskScore).to.equal(9999n);
    await f.account.connect(f.alice).execute(id);
  });

  it("REQUIRED_REVIEW: a valid, unexpired assessment must exist", async function () {
    const f = await loadFixture(aiFixture);
    await govern(f.account, [f.alice, f.bob], "setAIConfig", [aiConfig(f.attester.address, { mode: AIMode.REQUIRED_REVIEW })]);
    const id = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)], [f.bob]);
    expect((await approvalStatus(f.account, id)).aiBlocked).to.equal(true);
    await expect(f.account.connect(f.alice).execute(id)).to.be.revertedWithCustomError(f.account, "AIAssessmentRequired");
    await record(f, id, 9999, 100n);
    await increaseTime(200); // expired counts as missing
    await expect(f.account.connect(f.alice).execute(id)).to.be.revertedWithCustomError(f.account, "AIAssessmentRequired");
    await record(f, id, 9999);
    await f.account.connect(f.alice).execute(id);
  });

  it("POLICY_GUARD: blocks above the maximum risk and escalates approvals by risk band", async function () {
    const f = await loadFixture(aiFixture);
    await govern(f.account, [f.alice, f.bob], "setAIConfig", [aiConfig(f.attester.address)]);
    const low = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)], [f.bob]);
    const moderate = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 2n)], [f.bob]);
    const blocked = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 3n)], [f.bob]);
    await record(f, low, 1000);
    await record(f, moderate, 6000);
    await record(f, blocked, 9500);

    await f.account.connect(f.alice).execute(low);

    expect((await approvalStatus(f.account, moderate)).requiredApprovals).to.equal(3n);
    await expect(f.account.connect(f.alice).execute(moderate)).to.be.revertedWithCustomError(f.account, "NotReady");
    await f.account.connect(f.carol).approve(moderate);
    await f.account.connect(f.alice).execute(moderate);

    await f.account.connect(f.carol).approve(blocked); // even unanimous humans cannot override in FAIL_CLOSED
    await expect(f.account.connect(f.alice).execute(blocked)).to.be.revertedWithCustomError(f.account, "AIRiskTooHigh");
  });

  it("escalation is capped at the number of human signers (always reachable)", async function () {
    const f = await loadFixture(aiFixture);
    await govern(f.account, [f.alice, f.bob], "setAIConfig", [aiConfig(f.attester.address, { moderateThreshold: 5, highThreshold: 7 })]);
    const id = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)], [f.bob]);
    await record(f, id, 8000);
    expect((await approvalStatus(f.account, id)).requiredApprovals).to.equal(3n);
  });

  it("HUMAN_OVERRIDE: unanimous humans override a missing or too-risky assessment", async function () {
    const f = await loadFixture(aiFixture);
    await govern(f.account, [f.alice, f.bob], "setAIConfig", [aiConfig(f.attester.address, { failMode: AIFailMode.HUMAN_OVERRIDE })]);
    const missing = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)], [f.bob]);
    await expect(f.account.connect(f.alice).execute(missing)).to.be.revertedWithCustomError(f.account, "AIAssessmentRequired");
    await f.account.connect(f.carol).approve(missing);
    await f.account.connect(f.alice).execute(missing);

    const risky = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 2n)], [f.bob]);
    await record(f, risky, 9900);
    await expect(f.account.connect(f.alice).execute(risky)).to.be.revertedWithCustomError(f.account, "AIRiskTooHigh");
    await f.account.connect(f.carol).approve(risky);
    await f.account.connect(f.alice).execute(risky);
  });

  it("FAIL_CLOSED: unanimous humans can still change the vault's own settings, but not move funds", async function () {
    const f = await loadFixture(aiFixture);
    await govern(f.account, [f.alice, f.bob], "setAIConfig", [aiConfig(f.attester.address, { mode: AIMode.REQUIRED_REVIEW })]);
    // The attester is gone: no assessment will ever arrive.
    const pay = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)], [f.bob, f.carol]);
    await expect(f.account.connect(f.alice).execute(pay)).to.be.revertedWithCustomError(f.account, "AIAssessmentRequired");
    const off = aiConfig(ethers.ZeroAddress, { mode: AIMode.OFF, maxRiskScore: 0, moderateRisk: 0, highRisk: 0, moderateThreshold: 0, highThreshold: 0 });
    const turnOff = await proposeAndApprove(f.account, f.alice, [await selfCall(f.account, "setAIConfig", [off])], [f.bob]);
    await expect(f.account.connect(f.alice).execute(turnOff)).to.be.revertedWithCustomError(f.account, "AIAssessmentRequired");
    await f.account.connect(f.carol).approve(turnOff);
    await f.account.connect(f.alice).execute(turnOff);
    expect((await f.aiGuard.configOf(await f.account.getAddress())).mode).to.equal(BigInt(AIMode.OFF));
  });

  it("an AI-raised requirement must be met by humans; agent approvals do not count toward it", async function () {
    const f = await loadFixture(aiFixture);
    const [agent] = [f.dave];
    const account = await createAccount(
      f.factory,
      [f.alice.address, f.bob.address, f.carol.address, agent.address],
      [SignerType.KEY, SignerType.KEY, SignerType.KEY, SignerType.AGENT],
      2,
    );
    await f.alice.sendTransaction({ to: await account.getAddress(), value: 10n });
    await governBatch(account, [f.alice, f.bob], [
      await selfCall(account, "setAgentPermission", [agent.address, { enabled: true, canPropose: false, canApprove: true, canExecute: false, requireAIAssessment: false, minHumanCosigners: 1, maxTxPerDay: 0, validAfter: 0, validUntil: 0 }]),
      await selfCall(account, "setAgentTarget", [agent.address, f.frank.address, true]),
      await selfCall(account, "setAgentSelector", [agent.address, "0x00000000", true]),
      await selfCall(account, "setAgentAssetLimit", [agent.address, NATIVE, 10n, 10n]),
      await selfCall(account, "setAIConfig", [aiConfig(f.attester.address, { failMode: AIFailMode.HUMAN_OVERRIDE })]),
    ]);
    const id = await proposeAndApprove(account, f.alice, [call(f.frank.address, "0x", 1n)], [f.bob, agent]);
    const a = await makeAssessment(8000); // high risk: all 3 humans required
    await f.aiGuard.recordAssessment(await account.getAddress(), id, a, await signAssessment(f.attester, f.aiGuard, account, id, a));
    const status = await approvalStatus(account, id);
    expect([status.requiredApprovals, status.humanApprovals, status.agentApprovals]).to.deep.equal([3n, 2n, 0n]);
    await expect(account.connect(f.alice).execute(id)).to.be.revertedWithCustomError(account, "NotReady");
    await account.connect(f.carol).approve(id);
    await expect(account.connect(f.alice).execute(id)).to.changeEtherBalance(f.frank, 1n);
  });

  it("AI never adds approvals", async function () {
    const f = await loadFixture(aiFixture);
    await govern(f.account, [f.alice, f.bob], "setAIConfig", [aiConfig(f.attester.address)]);
    const id = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)]);
    await record(f, id, 0);
    const status = await approvalStatus(f.account, id);
    expect([status.humanApprovals, status.agentApprovals, status.thresholdMet]).to.deep.equal([1n, 0n, false]);
    await expect(f.account.connect(f.alice).execute(id)).to.be.revertedWithCustomError(f.account, "NotReady");
  });

  it("rejects invalid, forged, mutated, stale and expired assessments", async function () {
    const f = await loadFixture(aiFixture);
    await govern(f.account, [f.alice, f.bob], "setAIConfig", [aiConfig(f.attester.address)]);
    const addr = await f.account.getAddress();
    const id = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)]);
    const base = await makeAssessment(1000);

    // Wrong signer.
    await expect(f.aiGuard.recordAssessment(addr, id, base, await signAssessment(f.eve, f.aiGuard, f.account, id, base))).to.be.revertedWithCustomError(
      f.aiGuard,
      "InvalidAttesterSignature",
    );
    // Signed for another account, for other calls, or for another epoch.
    for (const o of [{ account: f.eve.address }, { callsHash: ethers.id("other") }, { configEpoch: 99n }]) {
      await expect(
        f.aiGuard.recordAssessment(addr, id, base, await signAssessment(f.attester, f.aiGuard, f.account, id, base, o)),
      ).to.be.revertedWithCustomError(f.aiGuard, "InvalidAttesterSignature");
    }
    // Bad fields.
    const p = await f.account.proposal(id);
    for (const bad of [
      { ...base, riskScore: 10001 },
      { ...base, issuedAt: p.createdAt - 1n },
      { ...base, issuedAt: base.issuedAt + 1000n },
    ]) {
      await expect(
        f.aiGuard.recordAssessment(addr, id, bad, await signAssessment(f.attester, f.aiGuard, f.account, id, bad)),
      ).to.be.revertedWithCustomError(f.aiGuard, "InvalidAssessment");
    }
    const expired = { ...base, expiresAt: base.issuedAt };
    await expect(
      f.aiGuard.recordAssessment(addr, id, expired, await signAssessment(f.attester, f.aiGuard, f.account, id, expired)),
    ).to.be.revertedWithCustomError(f.aiGuard, "AssessmentExpired");

    // A newer assessment replaces an older one, never the reverse.
    await increaseTime(10);
    const newer = await makeAssessment(8000);
    await f.aiGuard.recordAssessment(addr, id, newer, await signAssessment(f.attester, f.aiGuard, f.account, id, newer));
    await expect(
      f.aiGuard.recordAssessment(addr, id, base, await signAssessment(f.attester, f.aiGuard, f.account, id, base)),
    ).to.be.revertedWithCustomError(f.aiGuard, "StaleAssessment");
    expect((await f.aiGuard.assessmentOf(addr, id)).riskScore).to.equal(8000n);
  });

  it("assessments cannot be recorded for closed or stale proposals", async function () {
    const f = await loadFixture(aiFixture);
    await govern(f.account, [f.alice, f.bob], "setAIConfig", [aiConfig(f.attester.address, { mode: AIMode.ADVISORY })]);
    const addr = await f.account.getAddress();
    const done = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)], [f.bob]);
    await f.account.connect(f.alice).execute(done);
    const stale = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)]);
    await govern(f.account, [f.alice, f.bob], "changeThreshold", [2]);
    for (const id of [done, stale, 999n]) {
      const a = await makeAssessment(1);
      await expect(f.aiGuard.recordAssessment(addr, id, a, "0x")).to.be.revertedWithCustomError(f.aiGuard, "ProposalNotOpen");
    }
  });

  it("accepts an EIP-1271 attester (provider receipts signed by a contract)", async function () {
    const f = await loadFixture(aiFixture);
    const attesterContract = await (await ethers.getContractFactory("MockContractSigner")).deploy(f.attester.address);
    await govern(f.account, [f.alice, f.bob], "setAIConfig", [aiConfig(await attesterContract.getAddress(), { mode: AIMode.REQUIRED_REVIEW })]);
    const id = await proposeAndApprove(f.account, f.alice, [call(f.frank.address, "0x", 1n)], [f.bob]);
    await record(f, id, 100);
    await f.account.connect(f.alice).execute(id);
  });

  it("an agent requiring an AI receipt only counts with a valid assessment", async function () {
    const f = await loadFixture(aiFixture);
    const [, , , , agent] = await ethers.getSigners();
    const acc = await createAccount(f.factory, [f.alice.address, f.bob.address, agent.address], [SignerType.KEY, SignerType.KEY, SignerType.AGENT], 2, 1, ethers.id("ai-agent"));
    await f.deployer.sendTransaction({ to: await acc.getAddress(), value: 10n });
    await governBatch(acc, [f.alice, f.bob], [
      await selfCall(acc, "setAIConfig", [aiConfig(f.attester.address, { mode: AIMode.ADVISORY })]),
      await selfCall(acc, "setAgentPermission", [
        agent.address,
        { enabled: true, canPropose: true, canApprove: true, canExecute: false, requireAIAssessment: true, minHumanCosigners: 1, maxTxPerDay: 0, validAfter: 0, validUntil: 0 },
      ]),
      await selfCall(acc, "setAgentTarget", [agent.address, f.frank.address, true]),
      await selfCall(acc, "setAgentSelector", [agent.address, "0x00000000", true]),
      await selfCall(acc, "setAgentAssetLimit", [agent.address, NATIVE, 5, 5]),
    ]);
    const id = await proposeAndApprove(acc, agent, [call(f.frank.address, "0x", 1n)], [f.alice]);
    expect((await approvalStatus(acc, id)).agentApprovals).to.equal(0n);
    const a = await makeAssessment(10);
    await f.aiGuard.recordAssessment(await acc.getAddress(), id, a, await signAssessment(f.attester, f.aiGuard, acc, id, a));
    expect((await approvalStatus(acc, id)).agentApprovals).to.equal(1n);
    await acc.connect(f.alice).execute(id);
  });

  it("only the account writes its own AI configuration in the shared guard", async function () {
    const f = await loadFixture(aiFixture);
    await f.aiGuard.connect(f.eve).setConfig(aiConfig(f.eve.address));
    expect((await f.aiGuard.configOf(f.eve.address)).mode).to.equal(AIMode.POLICY_GUARD);
    expect((await f.aiGuard.configOf(await f.account.getAddress())).mode).to.equal(AIMode.OFF);
  });
});
