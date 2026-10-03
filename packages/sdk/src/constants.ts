import { ZeroAddress, ZeroHash } from "ethers";

/** Signer classes (LEP100-15 §7), matching `SignerType` in LithoVaultTypes.sol. */
export const SignerType = { NONE: 0, KEY: 1, CONTRACT: 2, AGENT: 3, RECOVERY: 4 } as const;
export type SignerType = (typeof SignerType)[keyof typeof SignerType];

export const SIGNER_TYPE_LABEL: Record<SignerType, string> = {
  0: "None",
  1: "Key",
  2: "Contract",
  3: "Agent",
  4: "Recovery guardian",
};

export const SIGNER_TYPE_DESCRIPTION: Record<SignerType, string> = {
  0: "Not a signer",
  1: "A normal wallet, hardware wallet, HSM or MPC key that signs as an address",
  2: "A smart contract that approves through EIP-1271, such as another Litho Vault",
  3: "An automated agent limited by a permission envelope; never approves configuration changes",
  4: "A recovery guardian; can only take part in delayed key recovery and never moves funds",
};

/** Human signers count toward the threshold and the human minimum. */
export function isHumanSigner(type: SignerType): boolean {
  return type === SignerType.KEY || type === SignerType.CONTRACT;
}

export const ProposalStatus = { NONE: 0, PENDING: 1, EXECUTED: 2, CANCELLED: 3 } as const;
export type ProposalStatus = (typeof ProposalStatus)[keyof typeof ProposalStatus];

/** Lifecycle state, identical to `LithoVaultLens.proposalState`. */
export const ProposalState = {
  NONE: 0,
  PENDING: 1,
  QUEUED: 2,
  READY: 3,
  EXECUTED: 4,
  CANCELLED: 5,
  EXPIRED: 6,
  STALE: 7,
} as const;
export type ProposalState = (typeof ProposalState)[keyof typeof ProposalState];

export const PROPOSAL_STATE_LABEL: Record<ProposalState, string> = {
  0: "Not found",
  1: "Needs approvals",
  2: "Timelock running",
  3: "Ready to execute",
  4: "Executed",
  5: "Cancelled",
  6: "Expired",
  7: "Stale (configuration changed)",
};

export const AIMode = { OFF: 0, ADVISORY: 1, REQUIRED_REVIEW: 2, POLICY_GUARD: 3 } as const;
export type AIMode = (typeof AIMode)[keyof typeof AIMode];
export const AI_MODE_LABEL: Record<AIMode, string> = {
  0: "Off",
  1: "Advisory",
  2: "Required review",
  3: "Policy guard",
};

export const AIFailMode = { FAIL_CLOSED: 0, HUMAN_OVERRIDE: 1 } as const;
export type AIFailMode = (typeof AIFailMode)[keyof typeof AIFailMode];

/** `evaluate().aiBlock` values. */
/** Why the AI guard blocks execution; FROZEN comes from the emergency freeze (FreezeGuard). */
export const AIBlock = { OK: 0, MISSING: 1, TOO_RISKY: 2, FROZEN: 3 } as const;
export type AIBlock = (typeof AIBlock)[keyof typeof AIBlock];

export const AIRecommendation = { ALLOW: 0, REVIEW: 1, BLOCK: 2 } as const;
export type AIRecommendation = (typeof AIRecommendation)[keyof typeof AIRecommendation];

/** address(0) stands for native LITHO in limits, spends and balance changes. */
export const NATIVE_ASSET = ZeroAddress;
export const ZERO_HASH = ZeroHash;

export const MAX_SIGNERS = 50;
export const MAX_CALLS = 64;
export const MAX_DELAY_SECONDS = 30 * 24 * 60 * 60;
export const MAX_LIMITED_ASSETS = 16;
export const MAX_RISK_SCORE = 10_000;
export const DAY_SECONDS = 24 * 60 * 60;

export const STANDARD = "LEP100-15";
export const STANDARD_VERSION = 1;

/** EIP-1271 magic value. */
export const ERC1271_MAGIC = "0x1626ba7e";
