import { adminCalls, type AdminFunction } from "./calls";
import { AIFailMode, AIMode, DAY_SECONDS, SignerType, isHumanSigner, type AIMode as AIModeType } from "./constants";
import type { Address, Call, SignerInfo } from "./types";

export type PresetId = "personal" | "business" | "treasury" | "high-security";

export interface SecurityPreset {
  id: PresetId;
  name: string;
  summary: string;
  /** Threshold as a function of the number of human signers. */
  threshold: (humans: number) => number;
  minHumanApprovals: (threshold: number) => number;
  defaultDelay: number;
  /** Delay for signer, threshold, policy and guard changes. */
  adminDelay: number;
  /** Signer and threshold changes get this delay (at least adminDelay). */
  signerChangeDelay: number;
  targetAllowlist: boolean;
  aiMode: AIModeType;
  recovery: { enabled: boolean; delay: number; window: number } | null;
  recommendedSigners: string;
}

const HOUR = 3_600;

export const SECURITY_PRESETS: Record<PresetId, SecurityPreset> = {
  personal: {
    id: "personal",
    name: "Personal",
    summary: "2-of-3 for one person's keys across devices. Short delay on settings, guardian recovery if you add guardians.",
    threshold: (h) => Math.min(h, 2),
    minHumanApprovals: (t) => Math.min(t, 1),
    defaultDelay: 0,
    adminDelay: DAY_SECONDS,
    signerChangeDelay: DAY_SECONDS,
    targetAllowlist: false,
    aiMode: AIMode.OFF,
    recovery: { enabled: true, delay: 3 * DAY_SECONDS, window: 7 * DAY_SECONDS },
    recommendedSigners: "3 keys on separate devices (e.g. phone, laptop, hardware wallet), plus 2–3 guardians",
  },
  business: {
    id: "business",
    name: "Business",
    summary: "Majority of officers, 1-hour delay on payments, 2-day delay on settings, AI assessments shown as advice.",
    threshold: (h) => Math.max(1, Math.min(h, Math.floor(h / 2) + 1)),
    minHumanApprovals: (t) => Math.min(t, 2),
    defaultDelay: HOUR,
    adminDelay: 2 * DAY_SECONDS,
    signerChangeDelay: 2 * DAY_SECONDS,
    targetAllowlist: false,
    aiMode: AIMode.ADVISORY,
    recovery: null,
    recommendedSigners: "3-of-5 officers, at least one on a hardware wallet",
  },
  treasury: {
    id: "treasury",
    name: "Protocol Treasury",
    summary: "Supermajority, 1-day delay on payments, 7-day delay on settings, allow-listed contracts only, AI review required.",
    threshold: (h) => Math.max(1, Math.min(h, Math.ceil((h * 2) / 3))),
    minHumanApprovals: (t) => Math.max(1, t - 1),
    defaultDelay: DAY_SECONDS,
    adminDelay: 7 * DAY_SECONDS,
    signerChangeDelay: 7 * DAY_SECONDS,
    targetAllowlist: true,
    aiMode: AIMode.REQUIRED_REVIEW,
    recovery: null,
    recommendedSigners: "5-of-7 or more, independent organizations, hardware wallets or HSMs",
  },
  "high-security": {
    id: "high-security",
    name: "High Security",
    summary: "Every approval from humans, 2-day delay on payments, 14-day delay on settings, allow list and AI policy guard.",
    threshold: (h) => Math.max(1, Math.min(h, Math.ceil((h * 3) / 4))),
    minHumanApprovals: (t) => t,
    defaultDelay: 2 * DAY_SECONDS,
    adminDelay: 14 * DAY_SECONDS,
    signerChangeDelay: 14 * DAY_SECONDS,
    targetAllowlist: true,
    aiMode: AIMode.POLICY_GUARD,
    recovery: { enabled: true, delay: 14 * DAY_SECONDS, window: 14 * DAY_SECONDS },
    recommendedSigners: "Hardware wallets or HSMs only, geographically separated, plus guardians under separate control",
  },
};

export interface PresetOptions {
  /** Required for AI modes other than OFF. */
  aiAttester?: Address;
  /** Contracts to put on the allow list when the preset turns it on. */
  allowedTargets?: Address[];
  /** Daily LITHO budget (wei); 0/undefined = none. */
  nativeDailyLimit?: bigint;
  nativePerTxLimit?: bigint;
}

const SIGNER_FUNCTIONS: AdminFunction[] = ["addSigner", "removeSigner", "replaceSigner", "changeThreshold", "setMinHumanApprovals"];

/**
 * Replacing the implementation replaces every rule the vault has, so the upgrade selectors get
 * the LONGEST delay the preset configures, never less. Leaving them off this list was Autha
 * LVT-07: every preset gave the upgrade the payment delay (1 day under Treasury) while a single
 * token-limit change took 7. The contract now enforces the same thing on-chain — any proposal
 * containing an upgrade selector waits at least `maxSelfCallDelay`, the high-water mark of every
 * per-selector delay ever set — so this list is the preset saying it on purpose rather than the
 * floor catching the omission.
 */
const UPGRADE_FUNCTIONS: AdminFunction[] = ["upgradeTo", "setImplementationRegistry"];

/** Threshold and human minimum the preset recommends for a signer set. */
export function presetThresholds(preset: SecurityPreset, signers: readonly SignerInfo[]) {
  const humans = signers.filter((s) => isHumanSigner(s.type)).length;
  const threshold = Math.max(1, preset.threshold(humans));
  return { threshold, minHumanApprovals: Math.max(1, Math.min(threshold, preset.minHumanApprovals(threshold))) };
}

/**
 * The configuration batch that applies a preset to a vault. It is an ordinary proposal: it needs
 * the vault's current quorum (and delays, if any). Delays are set last so the batch itself is not
 * slowed down by the delays it sets.
 */
export function presetSetupCalls(vault: Address, preset: SecurityPreset, signers: readonly SignerInfo[], options: PresetOptions = {}): Call[] {
  const admin = adminCalls(vault);
  const calls: Call[] = [];
  const guardians = signers.filter((s) => s.type === SignerType.RECOVERY).length;

  if (preset.targetAllowlist) {
    for (const t of options.allowedTargets ?? []) calls.push(admin.setTargetAllowed(t, true));
    calls.push(admin.setTargetAllowlistEnabled(true));
  }
  if (options.nativeDailyLimit || options.nativePerTxLimit) {
    calls.push(admin.setAssetLimit("0x0000000000000000000000000000000000000000", options.nativePerTxLimit ?? 0n, options.nativeDailyLimit ?? 0n));
  }
  if (preset.aiMode !== AIMode.OFF) {
    if (!options.aiAttester) throw new Error(`${preset.name} uses AI assessments: set the attester address first`);
    const humans = signers.filter((s) => isHumanSigner(s.type)).length;
    const { threshold } = presetThresholds(preset, signers);
    calls.push(
      admin.setAIConfig({
        mode: preset.aiMode,
        failMode: AIFailMode.HUMAN_OVERRIDE,
        attester: options.aiAttester,
        maxRiskScore: 8_000,
        moderateRisk: 4_000,
        highRisk: 7_000,
        moderateThreshold: Math.min(humans, threshold + 1),
        highThreshold: humans,
      }),
    );
  }
  if (preset.recovery && guardians > 0) {
    calls.push(
      admin.configureRecovery({
        enabled: true,
        threshold: Math.max(1, Math.ceil(guardians / 2 + 0.01)),
        delay: BigInt(preset.recovery.delay),
        window: BigInt(preset.recovery.window),
      }),
    );
  }
  for (const fn of SIGNER_FUNCTIONS) calls.push(admin.setSelfCallDelay(fn, Math.max(preset.signerChangeDelay, preset.adminDelay)));
  for (const fn of UPGRADE_FUNCTIONS) calls.push(admin.setSelfCallDelay(fn, Math.max(preset.signerChangeDelay, preset.adminDelay)));
  for (const fn of [
    "setDefaultDelay",
    "setSelfCallDelay",
    "setAssetLimit",
    "setTargetAllowlistEnabled",
    "setTargetAllowed",
    "setTargetDenied",
    "setAgentPermission",
    "setAgentTarget",
    "setAgentSelector",
    "setAgentAssetLimit",
    "setAIConfig",
    "configureRecovery",
    "approveHash",
  ] as AdminFunction[]) {
    calls.push(admin.setSelfCallDelay(fn, preset.adminDelay));
  }
  calls.push(admin.setDefaultDelay(preset.defaultDelay));
  return calls;
}
