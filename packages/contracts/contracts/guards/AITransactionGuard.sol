// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ILithoVaultAccount} from "../interfaces/ILithoVaultAccount.sol";
import {FreezeGuard} from "./FreezeGuard.sol";
import {AIAssessment, AIConfig, AIFailMode, AIMode, Call, Proposal, ProposalStatus} from "../core/LithoVaultTypes.sol";

/// @title AITransactionGuard
/// @notice Optional AI risk assessment guard shared by all Litho Vault accounts (LEP100-15 §38-48, §57).
/// State is kept per account; an account's configuration can only be written by that account.
/// @dev Guarantees:
/// - An assessment is accepted only when signed by the account's configured attester (EOA or
///   EIP-1271), over an EIP-712 digest bound to this chain, the account, the proposal ID, its call
///   list and its configuration epoch. A mutated proposal or another account cannot reuse it.
/// - Assessments expire; an expired one counts as missing.
/// - A newer assessment (later `issuedAt`) replaces an older one, never the reverse, so nobody can
///   swap in an earlier, lower-risk result.
/// - AI never adds approvals. In POLICY_GUARD mode it can only raise the required approvals or
///   block; HUMAN_OVERRIDE lets unanimous human approval override a missing or too-risky result.
/// - Whatever the fail mode, unanimous human approval overrides a missing or too-risky result for
///   a proposal made only of calls to the account itself, so a lost or failing attester can never
///   lock an account's configuration (the owners can always turn the AI guard off or change it).
contract AITransactionGuard is EIP712 {
    uint16 public constant MAX_RISK_SCORE = 10_000;
    uint8 public constant AI_OK = 0;
    uint8 public constant AI_MISSING = 1;
    uint8 public constant AI_TOO_RISKY = 2;
    /// @notice The account is frozen and the proposal calls out of it (see FreezeGuard).
    uint8 public constant FROZEN = 3;

    /// @notice Emergency freeze state, consulted on every execution so accounts need no extra code.
    FreezeGuard public immutable freezeGuard;

    bytes32 public constant ASSESSMENT_TYPEHASH = keccak256(
        "Assessment(address account,uint256 proposalId,bytes32 callsHash,uint64 configEpoch,uint16 riskScore,"
        "uint8 recommendation,bytes32 reasonHash,bytes32 receiptHash,uint64 issuedAt,uint64 expiresAt)"
    );

    mapping(address account => AIConfig) internal _configs;
    mapping(address account => mapping(uint256 proposalId => AIAssessment)) internal _assessments;

    event AIConfigSet(address indexed account, AIConfig config);
    event AIAssessmentRecorded(
        address indexed account,
        uint256 indexed proposalId,
        uint16 riskScore,
        uint8 recommendation,
        bytes32 receiptHash,
        uint64 expiresAt
    );

    error AIDisabled();
    error InvalidAIConfig();
    error ProposalNotOpen();
    error InvalidAssessment(); // LEP15_AI_RECEIPT_INVALID
    error AssessmentExpired(); // LEP15_AI_ASSESSMENT_EXPIRED
    error StaleAssessment(); // an equal or newer assessment is already recorded
    error InvalidAttesterSignature(); // LEP15_AI_RECEIPT_INVALID

    constructor(FreezeGuard freezeGuard_) EIP712("LithoVault AI Guard", "1") {
        freezeGuard = freezeGuard_;
    }

    /// @notice Set the caller's AI configuration. Accounts call this from a self-call.
    function setConfig(AIConfig calldata config) external {
        if (config.mode != AIMode.OFF && config.attester == address(0)) revert InvalidAIConfig();
        if (
            config.maxRiskScore > MAX_RISK_SCORE || config.highRisk > MAX_RISK_SCORE
                || config.moderateRisk > config.highRisk
        ) revert InvalidAIConfig();
        if (config.highThreshold != 0 && config.moderateThreshold > config.highThreshold) revert InvalidAIConfig();
        _configs[msg.sender] = config;
        emit AIConfigSet(msg.sender, config);
    }

    function configOf(address account) external view returns (AIConfig memory) {
        return _configs[account];
    }

    function assessmentOf(address account, uint256 proposalId) external view returns (AIAssessment memory) {
        return _assessments[account][proposalId];
    }

    function assessmentDigest(address account, uint256 proposalId, AIAssessment calldata a)
        public
        view
        returns (bytes32)
    {
        Proposal memory p = ILithoVaultAccount(account).proposal(proposalId);
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    ASSESSMENT_TYPEHASH,
                    account,
                    proposalId,
                    p.callsHash,
                    p.configEpoch,
                    a.riskScore,
                    a.recommendation,
                    a.reasonHash,
                    a.receiptHash,
                    a.issuedAt,
                    a.expiresAt
                )
            )
        );
    }

    /// @notice Record an attester-signed assessment for an open proposal. Anyone may submit it;
    /// only the attester's signature gives it authority.
    function recordAssessment(address account, uint256 proposalId, AIAssessment calldata a, bytes calldata signature)
        external
    {
        AIConfig storage config = _configs[account];
        if (config.mode == AIMode.OFF) revert AIDisabled();
        Proposal memory p = ILithoVaultAccount(account).proposal(proposalId);
        if (
            p.status != ProposalStatus.PENDING || p.configEpoch != ILithoVaultAccount(account).configEpoch()
                || (p.validUntil != 0 && block.timestamp > p.validUntil)
        ) revert ProposalNotOpen();
        if (a.riskScore > MAX_RISK_SCORE || a.issuedAt < p.createdAt || a.issuedAt > block.timestamp) {
            revert InvalidAssessment();
        }
        if (a.expiresAt <= block.timestamp) revert AssessmentExpired();
        if (a.issuedAt <= _assessments[account][proposalId].issuedAt) revert StaleAssessment();
        if (!SignatureChecker.isValidSignatureNow(config.attester, assessmentDigest(account, proposalId, a), signature)) {
            revert InvalidAttesterSignature();
        }
        _assessments[account][proposalId] = a;
        emit AIAssessmentRecorded(account, proposalId, a.riskScore, a.recommendation, a.receiptHash, a.expiresAt);
    }

    function hasValidAssessment(address account, uint256 proposalId) public view returns (bool) {
        AIAssessment storage a = _assessments[account][proposalId];
        return a.issuedAt != 0 && block.timestamp <= a.expiresAt;
    }

    /// @notice Evaluate the AI policy for a proposal.
    /// @param unanimousHumans whether every human signer of the account has approved.
    /// @return blockReason AI_OK, AI_MISSING, AI_TOO_RISKY or FROZEN (checked first).
    /// @return escalated a raised approval requirement (0 = no escalation).
    /// @return assessed whether a valid, unexpired assessment exists.
    function gate(address account, uint256 proposalId, bool unanimousHumans)
        external
        view
        returns (uint8 blockReason, uint256 escalated, bool assessed)
    {
        AIConfig memory config = _configs[account];
        assessed = hasValidAssessment(account, proposalId);
        if (freezeGuard.blocks(account, proposalId)) return (FROZEN, 0, assessed);
        if (config.mode == AIMode.OFF || config.mode == AIMode.ADVISORY) return (AI_OK, 0, assessed);
        if (!assessed) return (_canOverride(config, account, proposalId, unanimousHumans) ? AI_OK : AI_MISSING, 0, false);
        if (config.mode == AIMode.REQUIRED_REVIEW) return (AI_OK, 0, true);

        uint16 risk = _assessments[account][proposalId].riskScore;
        if (risk > config.maxRiskScore) {
            return (_canOverride(config, account, proposalId, unanimousHumans) ? AI_OK : AI_TOO_RISKY, 0, true);
        }
        if (config.highThreshold != 0 && risk >= config.highRisk) return (AI_OK, config.highThreshold, true);
        if (config.moderateThreshold != 0 && risk >= config.moderateRisk) {
            return (AI_OK, config.moderateThreshold, true);
        }
        return (AI_OK, 0, true);
    }

    function _canOverride(AIConfig memory config, address account, uint256 proposalId, bool unanimousHumans)
        private
        view
        returns (bool)
    {
        if (!unanimousHumans) return false;
        if (config.failMode == AIFailMode.HUMAN_OVERRIDE) return true;
        Call[] memory calls = ILithoVaultAccount(account).proposalCalls(proposalId);
        for (uint256 i; i < calls.length; ++i) {
            if (calls[i].target != account) return false;
        }
        return true;
    }
}
