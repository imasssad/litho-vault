import type {
  AIFailMode,
  AIMode,
  AIRecommendation,
  ProposalState,
  ProposalStatus,
  SignerType,
} from "./constants";

/** A 0x-prefixed, checksummed address. */
export type Address = string;
/** A 0x-prefixed hex string. */
export type Hex = string;

export interface Call {
  target: Address;
  value: bigint;
  data: Hex;
}

export interface Proposal {
  id: bigint;
  proposer: Address;
  status: ProposalStatus;
  configEpoch: bigint;
  createdAt: bigint;
  executableAt: bigint;
  /** 0 = no expiry */
  validUntil: bigint;
  callsHash: Hex;
  metadataHash: Hex;
}

/** Amount of one asset a proposal declares it moves out (address(0) = LITHO). */
export interface Spend {
  asset: Address;
  amount: bigint;
}

export interface SignerInfo {
  address: Address;
  type: SignerType;
}

export interface SignerSignature {
  signer: Address;
  signature: Hex;
}

export interface AssetLimit {
  /** 0 = no limit */
  maxPerTx: bigint;
  /** 0 = no limit */
  maxPerDay: bigint;
}

export interface AgentPermission {
  enabled: boolean;
  canPropose: boolean;
  canApprove: boolean;
  canExecute: boolean;
  requireAIAssessment: boolean;
  minHumanCosigners: number;
  /** 0 = no cap */
  maxTxPerDay: number;
  validAfter: bigint;
  /** 0 = no expiry */
  validUntil: bigint;
}

export interface AIConfig {
  mode: AIMode;
  failMode: AIFailMode;
  attester: Address;
  maxRiskScore: number;
  moderateRisk: number;
  highRisk: number;
  moderateThreshold: number;
  highThreshold: number;
}

export interface AIAssessment {
  riskScore: number;
  recommendation: AIRecommendation;
  issuedAt: bigint;
  expiresAt: bigint;
  reasonHash: Hex;
  receiptHash: Hex;
}

export interface RecoveryConfig {
  enabled: boolean;
  threshold: number;
  delay: bigint;
  window: bigint;
}

export interface RecoveryRequest {
  id: bigint;
  oldSigner: Address;
  newSigner: Address;
  proposer: Address;
  configEpoch: bigint;
  executeAfter: bigint;
  expiresAt: bigint;
  executed: boolean;
  cancelled: boolean;
  approvals: bigint;
}

export interface ApprovalStatus {
  humanApprovals: bigint;
  agentApprovals: bigint;
  requiredApprovals: bigint;
  requiredHumanApprovals: bigint;
  /** 0 ok, 1 AI assessment missing/expired, 2 AI risk too high */
  aiBlock: number;
  thresholdMet: boolean;
}

export interface LimitedAsset {
  asset: Address;
  limit: AssetLimit;
  spentToday: bigint;
}

export interface AgentInfo {
  address: Address;
  permission: AgentPermission;
}

/** Everything a wallet needs to show about a vault, read in one pass from contract state. */
export interface VaultSnapshot {
  address: Address;
  chainId: bigint;
  blockNumber: number;
  blockTimestamp: bigint;
  standard: string;
  standardVersion: number;
  signers: SignerInfo[];
  counts: { humans: bigint; agents: bigint; guardians: bigint };
  threshold: bigint;
  minHumanApprovals: bigint;
  configEpoch: bigint;
  proposalCount: bigint;
  balance: bigint;
  defaultDelay: bigint;
  /** Per-function delays for configuration changes, keyed by admin function name. */
  selfCallDelays: Record<string, bigint>;
  targetAllowlistEnabled: boolean;
  nativeLimit: AssetLimit;
  nativeSpentToday: bigint;
  limitedAssets: LimitedAsset[];
  aiGuard: Address;
  recoveryGuard: Address;
  aiConfig: AIConfig;
  recoveryConfig: RecoveryConfig;
  agents: AgentInfo[];
}

export interface ApprovalEntry {
  signer: Address;
  type: SignerType;
  approved: boolean;
}

export interface ProposalDetails {
  proposal: Proposal;
  calls: Call[];
  spends: Spend[];
  state: ProposalState;
  approvals: ApprovalEntry[];
  status: ApprovalStatus;
  assessment: AIAssessment | null;
  /** EIP-712 digest signers sign to approve off-chain. */
  digest: Hex;
  /** Domain and message hashes a hardware wallet shows for that signature. */
  deviceHashes: { domainHash: Hex; messageHash: Hex };
}

export interface CreateVaultConfig {
  signers: SignerInfo[];
  threshold: bigint | number;
  minHumanApprovals: bigint | number;
  salt: Hex;
}
