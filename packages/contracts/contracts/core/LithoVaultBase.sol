// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {Call, Proposal, ProposalStatus, SignerType, Spend} from "./LithoVaultTypes.sol";

/// @title LithoVaultBase
/// @notice Shared storage, events, errors and signer-set internals for the Litho Vault account.
/// @dev Accounts are EIP-1167 clones, so no state here may rely on field initializers or a constructor.
abstract contract LithoVaultBase {
    uint256 public constant MAX_SIGNERS = 50;
    uint256 public constant MAX_CALLS = 64;

    bool internal _initialized;
    bool private _entered;

    // ---------------------------------------------------------------------------------------------
    // Signer configuration
    // ---------------------------------------------------------------------------------------------
    address[] internal _signers;
    mapping(address signer => SignerType) public signerType;
    uint256 public threshold;
    uint256 public minHumanApprovals;
    /// @notice Incremented on every configuration change. Proposals and recovery requests created
    /// under an older epoch can no longer be approved or executed.
    uint64 public configEpoch;
    uint256 internal _humanCount;
    uint256 internal _agentCount;
    uint256 internal _guardianCount;

    // ---------------------------------------------------------------------------------------------
    // Proposals
    // ---------------------------------------------------------------------------------------------
    uint256 public proposalCount;
    mapping(uint256 id => Proposal) internal _proposals;
    mapping(uint256 id => Call[]) internal _proposalCalls;
    mapping(uint256 id => Spend[]) internal _proposalSpends;
    mapping(uint256 id => mapping(address signer => bool)) public isApproved;
    /// @notice Set when a signer revokes. Their off-chain signature for the proposal is then no
    /// longer accepted, so a revocation cannot be undone by replaying it; only the signer's own
    /// on-chain `approve` restores the approval.
    mapping(uint256 id => mapping(address signer => bool)) public approvalRevoked;

    // ---------------------------------------------------------------------------------------------
    // Events (trace recorder: every state change emits a typed event)
    // ---------------------------------------------------------------------------------------------
    event AccountInitialized(address[] signers, SignerType[] signerTypes, uint256 threshold, uint256 minHumanApprovals);
    event Deposit(address indexed sender, uint256 amount);
    event ProposalCreated(
        uint256 indexed proposalId,
        address indexed proposer,
        bytes32 callsHash,
        uint64 executableAt,
        uint64 validUntil,
        bytes32 metadataHash,
        uint64 configEpoch
    );
    event ApprovalAdded(uint256 indexed proposalId, address indexed signer);
    event ApprovalRevoked(uint256 indexed proposalId, address indexed signer);
    event ProposalExecuted(uint256 indexed proposalId, address indexed executor);
    event ProposalCancelled(uint256 indexed proposalId, address indexed cancelledBy);
    event SignerAdded(address indexed signer, SignerType signerType);
    event SignerRemoved(address indexed signer, SignerType signerType);
    event SignerReplaced(address indexed oldSigner, address indexed newSigner, SignerType signerType);
    event ThresholdChanged(uint256 threshold);
    event MinHumanApprovalsChanged(uint256 minHumanApprovals);
    event ConfigurationChanged(uint64 previousEpoch, uint64 newEpoch);

    // ---------------------------------------------------------------------------------------------
    // Errors (LEP100-15 §70 names in comments)
    // ---------------------------------------------------------------------------------------------
    error AlreadyInitialized();
    error OnlySelf(); // LEP15_POLICY_VIOLATION (admin requires self-call)
    error Reentrancy(); // LEP15_REENTRANCY
    error NotAuthorized(); // LEP15_NOT_SIGNER
    error InvalidSigner(address signer);
    error DuplicateSigner(address signer); // LEP15_DUPLICATE_SIGNER
    error TooManySigners();
    error InvalidThreshold(); // LEP15_INVALID_THRESHOLD
    error InvalidCalls(); // LEP15_CALL_FAILED (malformed batch)
    error InvalidValidity(); // LEP15_EXPIRED (validity window cannot be met)
    error ProposalNotFound(); // LEP15_PROPOSAL_NOT_FOUND
    error NotPending(); // LEP15_ALREADY_EXECUTED / LEP15_CANCELLED
    error StaleProposal(); // configuration epoch changed
    error ProposalExpired(); // LEP15_EXPIRED
    error TimelockActive(uint64 executableAt); // LEP15_TIMELOCK_ACTIVE
    error AlreadyApproved(); // LEP15_DUPLICATE_APPROVAL
    error NotApproved();
    error NotReady(); // LEP15_NOT_READY
    error CallFailed(uint256 index, bytes reason); // LEP15_CALL_FAILED

    modifier onlySelf() {
        if (msg.sender != address(this)) revert OnlySelf();
        _;
    }

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    function _requireNotEntered() internal view {
        if (_entered) revert Reentrancy();
    }

    // ---------------------------------------------------------------------------------------------
    // Signer helpers
    // ---------------------------------------------------------------------------------------------
    function _isHuman(SignerType t) internal pure returns (bool) {
        return t == SignerType.KEY || t == SignerType.CONTRACT;
    }

    function _bumpEpoch() internal {
        uint64 previous = configEpoch;
        configEpoch = previous + 1;
        emit ConfigurationChanged(previous, previous + 1);
    }

    function _validateNewSigner(address signer, SignerType t) internal view {
        if (signer == address(0) || signer == address(this) || t == SignerType.NONE) revert InvalidSigner(signer);
        if (signerType[signer] != SignerType.NONE) revert DuplicateSigner(signer);
        if (t == SignerType.CONTRACT && signer.code.length == 0) revert InvalidSigner(signer);
    }

    function _addSigner(address signer, SignerType t) internal {
        _validateNewSigner(signer, t);
        if (_signers.length >= MAX_SIGNERS) revert TooManySigners();
        _signers.push(signer);
        signerType[signer] = t;
        _adjustCount(t, true);
        emit SignerAdded(signer, t);
    }

    function _removeSigner(address signer) internal returns (SignerType t) {
        t = signerType[signer];
        if (t == SignerType.NONE) revert InvalidSigner(signer);
        uint256 length = _signers.length;
        for (uint256 i; i < length; ++i) {
            if (_signers[i] == signer) {
                _signers[i] = _signers[length - 1];
                _signers.pop();
                break;
            }
        }
        delete signerType[signer];
        _adjustCount(t, false);
        _onSignerRemoved(signer, t);
        emit SignerRemoved(signer, t);
    }

    /// @dev Atomic replacement keeps the signer's slot and type (LEP100-15 §33).
    function _replaceSigner(address oldSigner, address newSigner) internal returns (SignerType t) {
        t = signerType[oldSigner];
        if (t == SignerType.NONE) revert InvalidSigner(oldSigner);
        _validateNewSigner(newSigner, t);
        uint256 length = _signers.length;
        for (uint256 i; i < length; ++i) {
            if (_signers[i] == oldSigner) {
                _signers[i] = newSigner;
                break;
            }
        }
        delete signerType[oldSigner];
        signerType[newSigner] = t;
        _onSignerRemoved(oldSigner, t);
        emit SignerReplaced(oldSigner, newSigner, t);
    }

    function _adjustCount(SignerType t, bool increase) private {
        if (_isHuman(t)) {
            increase ? ++_humanCount : --_humanCount;
        } else if (t == SignerType.AGENT) {
            increase ? ++_agentCount : --_agentCount;
        } else {
            increase ? ++_guardianCount : --_guardianCount;
        }
    }

    /// @dev Hook for modules that keep per-signer state (agent envelopes).
    function _onSignerRemoved(address signer, SignerType t) internal virtual;

    /// @dev Whether the measured-outflow guard actually weighs this asset after a batch
    /// (PolicyGuard). An agent cap on an asset this returns false for cannot be enforced
    /// against anything the vault did not decode from calldata, which is LV-01.
    function _assetMeasured(address asset) internal view virtual returns (bool);

    /// @dev Configuration invariants checked after every signer, threshold or guard change.
    /// The threshold is capped by the number of human signers: agents can never approve
    /// configuration changes, so a threshold that needs agents would lock the account's settings.
    /// Agents may still stand in for humans on ordinary payments, within their envelopes.
    function _checkInvariants() internal view virtual {
        if (threshold == 0 || threshold > _humanCount) revert InvalidThreshold();
        if (minHumanApprovals == 0 || minHumanApprovals > _humanCount || minHumanApprovals > threshold) {
            revert InvalidThreshold();
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Proposal helpers
    // ---------------------------------------------------------------------------------------------

    /// @dev A proposal that can still be approved or executed: pending, current epoch, not expired.
    function _requireOpen(uint256 id) internal view returns (Proposal storage p) {
        p = _proposals[id];
        if (p.status == ProposalStatus.NONE) revert ProposalNotFound();
        if (p.status != ProposalStatus.PENDING) revert NotPending();
        if (p.configEpoch != configEpoch) revert StaleProposal();
        if (p.validUntil != 0 && block.timestamp > p.validUntil) revert ProposalExpired();
    }
}
