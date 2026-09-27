import { getAddress, keccak256, toUtf8Bytes, type Signer } from "ethers";
import { AI_MODE_LABEL, AIMode, AIRecommendation, MAX_RISK_SCORE } from "./constants";
import { assessmentTypedData } from "./typed-data";
import type { AIAssessment, AIConfig, Address, Hex } from "./types";

/**
 * Provenance receipt for an AI assessment (LEP100-15 §41–45, LEP100-4). The receipt itself is
 * kept off-chain (by the AI service or the indexer); its hash is signed into the on-chain
 * assessment, so anyone holding the receipt can prove which model produced which result.
 */
export interface ProvenanceReceipt {
  kind: "litho-vault-ai-receipt";
  version: 1;
  chainId: string;
  account: Address;
  proposalId: string;
  callsHash: Hex;
  configEpoch: string;
  model: { provider: string; name: string; version: string };
  /** Hash of the exact input given to the model. */
  inputHash: Hex;
  /** Hash of the model's raw output. */
  outputHash: Hex;
  riskScore: number;
  recommendation: AIRecommendation;
  reasons: string[];
  issuedAt: string;
  expiresAt: string;
  attester: Address;
}

/** Canonical JSON: keys sorted at every level, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function receiptHash(receipt: ProvenanceReceipt): Hex {
  return keccak256(toUtf8Bytes(canonicalJson(receipt)));
}

export function reasonHash(reasons: readonly string[]): Hex {
  return keccak256(toUtf8Bytes(canonicalJson(reasons)));
}

export function assessmentFromReceipt(receipt: ProvenanceReceipt): AIAssessment {
  return {
    riskScore: receipt.riskScore,
    recommendation: receipt.recommendation,
    issuedAt: BigInt(receipt.issuedAt),
    expiresAt: BigInt(receipt.expiresAt),
    reasonHash: reasonHash(receipt.reasons),
    receiptHash: receiptHash(receipt),
  };
}

export interface ReceiptCheck {
  valid: boolean;
  problems: string[];
}

/** Checks that a receipt is the one committed to by the on-chain assessment for this proposal. */
export function verifyReceipt(
  receipt: ProvenanceReceipt,
  onchain: AIAssessment,
  expected: { chainId: bigint; account: Address; proposalId: bigint; callsHash: Hex; configEpoch: bigint; attester: Address },
): ReceiptCheck {
  const problems: string[] = [];
  if (receipt.kind !== "litho-vault-ai-receipt" || receipt.version !== 1) problems.push("Unknown receipt format");
  if (receiptHash(receipt) !== onchain.receiptHash) problems.push("Receipt hash does not match the on-chain assessment");
  if (reasonHash(receipt.reasons) !== onchain.reasonHash) problems.push("Reasons do not match the on-chain assessment");
  if (receipt.riskScore !== onchain.riskScore || receipt.recommendation !== onchain.recommendation) problems.push("Risk result differs from the on-chain assessment");
  if (BigInt(receipt.issuedAt) !== onchain.issuedAt || BigInt(receipt.expiresAt) !== onchain.expiresAt) problems.push("Timestamps differ from the on-chain assessment");
  if (BigInt(receipt.chainId) !== expected.chainId) problems.push("Receipt is for another chain");
  if (getAddress(receipt.account) !== getAddress(expected.account)) problems.push("Receipt is for another vault");
  if (BigInt(receipt.proposalId) !== expected.proposalId) problems.push("Receipt is for another proposal");
  if (receipt.callsHash.toLowerCase() !== expected.callsHash.toLowerCase()) problems.push("Receipt was made for different calls");
  if (BigInt(receipt.configEpoch) !== expected.configEpoch) problems.push("Receipt was made under another configuration");
  if (getAddress(receipt.attester) !== getAddress(expected.attester)) problems.push("Receipt names a different attester than the vault's");
  return { valid: problems.length === 0, problems };
}

/** Signs an assessment as the attester (used by the AI risk service and in tests). */
export async function signAssessment(
  attester: Signer,
  chainId: bigint,
  aiGuard: Address,
  account: Address,
  proposalId: bigint,
  callsHash: Hex,
  configEpoch: bigint,
  assessment: AIAssessment,
): Promise<Hex> {
  if (assessment.riskScore < 0 || assessment.riskScore > MAX_RISK_SCORE) throw new Error("Risk score must be 0–10000");
  const typed = assessmentTypedData(chainId, aiGuard, account, proposalId, callsHash, configEpoch, assessment);
  return attester.signTypedData(typed.domain, typed.types, typed.message);
}

export type AIStatus = "off" | "missing" | "expired" | "valid";

export function assessmentStatus(config: AIConfig, assessment: AIAssessment | null, now: bigint): AIStatus {
  if (config.mode === AIMode.OFF) return "off";
  if (!assessment) return "missing";
  return now > assessment.expiresAt ? "expired" : "valid";
}

export function describeAI(config: AIConfig, assessment: AIAssessment | null, now: bigint): string {
  const status = assessmentStatus(config, assessment, now);
  const mode = AI_MODE_LABEL[config.mode];
  if (status === "off") return "AI transaction guard is off";
  if (status === "missing") return `${mode}: no assessment yet`;
  const risk = (assessment!.riskScore / 100).toFixed(2);
  const rec = ["allow", "review", "block"][assessment!.recommendation] ?? "?";
  return `${mode}: risk ${risk}% (${rec})${status === "expired" ? ", EXPIRED" : ""}`;
}

/** Risk level that decides escalation (mirrors AITransactionGuard.gate for display). */
export function escalationFor(config: AIConfig, riskScore: number): { required: number | null; blocked: boolean } {
  if (config.mode !== AIMode.POLICY_GUARD) return { required: null, blocked: false };
  if (riskScore > config.maxRiskScore) return { required: null, blocked: true };
  if (config.highThreshold !== 0 && riskScore >= config.highRisk) return { required: config.highThreshold, blocked: false };
  if (config.moderateThreshold !== 0 && riskScore >= config.moderateRisk) return { required: config.moderateThreshold, blocked: false };
  return { required: null, blocked: false };
}
