// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

/// @notice Signer classes (LEP100-15 §7).
/// KEY covers normal wallets and hardware/HSM/MPC keys, which all sign as an address on the EVM.
/// CONTRACT is an EIP-1271 contract signer (multisig nesting, passkey or post-quantum verifiers).
/// AGENT is an automated signer bounded by an agent permission envelope.
/// RECOVERY is a guardian that can only take part in delayed signer recovery.
enum SignerType {
    NONE,
    KEY,
    CONTRACT,
    AGENT,
    RECOVERY
}

enum ProposalStatus {
    NONE,
    PENDING,
    EXECUTED,
    CANCELLED
}

/// @notice Lifecycle view of a proposal (LEP100-15 §14-15, plus STALE and QUEUED).
enum ProposalState {
    NONE,
    PENDING, // below the approval requirement
    QUEUED, // approvals met, timelock still running
    READY, // executable now
    EXECUTED,
    CANCELLED,
    EXPIRED,
    STALE // created under an older configuration epoch
}

enum AIMode {
    OFF,
    ADVISORY, // recorded and shown, never affects execution
    REQUIRED_REVIEW, // a valid assessment must exist before execution
    POLICY_GUARD // assessment required; risk can raise the approval requirement or block
}

enum AIFailMode {
    FAIL_CLOSED, // no override: missing or too-risky assessment blocks execution
    HUMAN_OVERRIDE // unanimous human approval overrides a missing or too-risky assessment
}

struct Call {
    address target;
    uint256 value;
    bytes data;
}

struct Proposal {
    address proposer;
    ProposalStatus status;
    uint64 configEpoch;
    uint64 createdAt;
    uint64 executableAt;
    uint64 validUntil; // 0 = no expiry
    bytes32 callsHash; // EIP-712 hash of the call array
    bytes32 metadataHash;
}

/// @notice Amount of one asset a proposal moves out of the account. address(0) is native LITHO.
struct Spend {
    address asset;
    uint256 amount;
}

/// @notice Balances and limits of the limited tokens, captured before a batch runs (memory only).
struct OutflowSnapshot {
    address[] assets;
    uint256[] balances;
    AssetLimit[] limits;
}

struct SignerSignature {
    address signer;
    bytes signature;
}

/// @notice Spending limits for one asset. Zero means "no limit" for account policy,
/// and "nothing allowed" for agent envelopes (agents fail closed).
struct AssetLimit {
    uint128 maxPerTx;
    uint128 maxPerDay;
}

struct AgentPermission {
    bool enabled;
    bool canPropose;
    bool canApprove;
    /// canExecute governs only whether the agent may call `execute()` under its own identity.
    /// It is NOT a control on execution happening: the trigger for a fully approved, matured
    /// proposal is permissionless by policy (anyone can replay a published approval signature
    /// through `executeWithSignatures` — Autha LVT-09). canPropose and canApprove are the real
    /// controls, because they gate what reaches the quorum with the agent's authority.
    bool canExecute;
    bool requireAIAssessment;
    uint8 minHumanCosigners;
    uint32 maxTxPerDay; // 0 = no transaction-count cap
    uint64 validAfter;
    uint64 validUntil; // 0 = no expiry
}

struct AIConfig {
    AIMode mode;
    AIFailMode failMode;
    address attester; // EOA or EIP-1271 contract that signs assessments (LEP100-4 provenance)
    uint16 maxRiskScore; // above this the proposal is blocked (unless overridden)
    uint16 moderateRisk; // risk at or above this raises the requirement to moderateThreshold
    uint16 highRisk; // risk at or above this raises the requirement to highThreshold
    uint8 moderateThreshold;
    uint8 highThreshold;
}

struct AIAssessment {
    uint16 riskScore; // 0-10000
    uint8 recommendation; // 0 ALLOW, 1 REVIEW, 2 BLOCK (informational)
    uint64 issuedAt;
    uint64 expiresAt;
    bytes32 reasonHash;
    bytes32 receiptHash; // provenance receipt hash
}

struct RecoveryConfig {
    bool enabled;
    uint8 threshold;
    uint64 delay;
    uint64 window; // how long after the delay the request can still be executed
}

/// @notice Emergency freeze settings (LEP100-15 §74), kept per account in the FreezeGuard.
struct FreezeConfig {
    bool enabled;
    uint8 threshold; // distinct human signers whose votes, each within 24 hours, start a freeze
    uint32 duration; // how long a freeze lasts (1 hour to 7 days)
    uint32 cooldown; // after a freeze ends, how long its voters cannot vote again (0 to 30 days)
}

struct RecoveryRequest {
    address oldSigner;
    address newSigner;
    address proposer;
    uint64 configEpoch;
    uint64 executeAfter;
    uint64 expiresAt;
    bool executed;
    bool cancelled;
}

struct ApprovalStatus {
    uint256 humanApprovals;
    uint256 agentApprovals; // agent approvals that currently count
    uint256 requiredApprovals;
    uint256 requiredHumanApprovals;
    bool aiBlocked;
    bool thresholdMet;
}
