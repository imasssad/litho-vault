// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {ILithoVaultAccount} from "../interfaces/ILithoVaultAccount.sol";
import {RecoveryConfig, RecoveryRequest, SignerType} from "../core/LithoVaultTypes.sol";

/// @title RecoveryGuard
/// @notice Opt-in delayed signer recovery shared by all Litho Vault accounts (LEP100-15 §71-73).
/// State is kept per account; an account's configuration can only be written by that account, and
/// accounts refuse proposals that call this contract directly, so it is only reachable through the
/// account's own timelocked self-calls.
/// @dev Function names deliberately avoid ERC-20 selectors (e.g. `approve(address,uint256)`) so
/// wallets and decoders never mistake a recovery action for a token approval.
/// Guarantees:
/// - Recovery is disabled until the account enables it through a self-call.
/// - Guardians are the account's RECOVERY signers. They can only replace a KEY or CONTRACT signer;
///   they cannot move funds, touch policies, or replace guardians or agents.
/// - A request can execute once a guardian quorum has approved and `delay` has passed since it was
///   proposed, and must execute within `window` after that. Owners are alerted when a request is
///   proposed, so the delay is their time to cancel.
/// - Requests are bound to the account's configuration epoch: any configuration change (including
///   the owners removing a guardian) voids every pending request, and executing one voids the rest.
/// - Approvals are counted live from the account's current guardians.
/// - Owners can cancel a request at any time through a self-call.
contract RecoveryGuard {
    uint64 public constant MIN_RECOVERY_DELAY = 1 days;
    uint64 public constant MIN_RECOVERY_WINDOW = 1 days;
    uint64 public constant MAX_RECOVERY_PERIOD = 90 days;

    mapping(address account => RecoveryConfig) internal _configs;
    mapping(address account => uint256) public recoveryCount;
    mapping(address account => mapping(uint256 requestId => RecoveryRequest)) internal _requests;
    mapping(address account => mapping(uint256 requestId => mapping(address guardian => bool))) public
        recoveryApprovedBy;

    event RecoveryConfigured(address indexed account, RecoveryConfig config);
    event RecoveryProposed(
        address indexed account,
        uint256 indexed requestId,
        address indexed guardian,
        address oldSigner,
        address newSigner,
        uint64 executeAfter,
        uint64 expiresAt
    );
    event RecoveryApproved(address indexed account, uint256 indexed requestId, address indexed guardian);
    event RecoveryCancelled(address indexed account, uint256 indexed requestId);
    event RecoveryExecuted(address indexed account, uint256 indexed requestId, address oldSigner, address newSigner);

    error RecoveryDisabled();
    error NotGuardian();
    error InvalidRecoveryConfig();
    error InvalidRecoveryTarget(address signer);
    error RecoveryNotFound();
    error RecoveryNotOpen();
    error RecoveryNotReady();
    error AlreadyApproved();

    /// @notice Set the caller's recovery configuration. Accounts call this from a self-call and
    /// then check that the threshold fits their guardian set.
    function setConfig(RecoveryConfig calldata config) external {
        if (config.enabled) {
            if (config.threshold == 0) revert InvalidRecoveryConfig();
            if (config.delay < MIN_RECOVERY_DELAY || config.window < MIN_RECOVERY_WINDOW) revert InvalidRecoveryConfig();
            if (config.delay > MAX_RECOVERY_PERIOD || config.window > MAX_RECOVERY_PERIOD) revert InvalidRecoveryConfig();
        }
        _configs[msg.sender] = config;
        emit RecoveryConfigured(msg.sender, config);
    }

    /// @notice Cancel one of the caller's requests. Accounts call this from a self-call.
    function cancelRequest(uint256 requestId) external {
        RecoveryRequest storage request = _requests[msg.sender][requestId];
        if (request.proposer == address(0)) revert RecoveryNotFound();
        if (request.executed || request.cancelled) revert RecoveryNotOpen();
        request.cancelled = true;
        emit RecoveryCancelled(msg.sender, requestId);
    }

    function proposeRecovery(address account, address oldSigner, address newSigner) external returns (uint256 requestId) {
        RecoveryConfig memory config = _configs[account];
        if (!config.enabled) revert RecoveryDisabled();
        ILithoVaultAccount vault = ILithoVaultAccount(account);
        if (vault.signerType(msg.sender) != SignerType.RECOVERY) revert NotGuardian();
        SignerType oldType = vault.signerType(oldSigner);
        if (oldType != SignerType.KEY && oldType != SignerType.CONTRACT) revert InvalidRecoveryTarget(oldSigner);
        if (newSigner == address(0) || newSigner == account || vault.signerType(newSigner) != SignerType.NONE) {
            revert InvalidRecoveryTarget(newSigner);
        }

        requestId = ++recoveryCount[account];
        uint64 executeAfter = uint64(block.timestamp) + config.delay;
        uint64 expiresAt = executeAfter + config.window;
        _requests[account][requestId] = RecoveryRequest({
            oldSigner: oldSigner,
            newSigner: newSigner,
            proposer: msg.sender,
            configEpoch: vault.configEpoch(),
            executeAfter: executeAfter,
            expiresAt: expiresAt,
            executed: false,
            cancelled: false
        });
        emit RecoveryProposed(account, requestId, msg.sender, oldSigner, newSigner, executeAfter, expiresAt);
        _approve(account, requestId, msg.sender);
    }

    function approveRecovery(address account, uint256 requestId) external {
        if (ILithoVaultAccount(account).signerType(msg.sender) != SignerType.RECOVERY) revert NotGuardian();
        _approve(account, requestId, msg.sender);
    }

    /// @notice Execute a matured request. Anyone may call it; the guardian quorum is the authority.
    function executeRecovery(address account, uint256 requestId) external {
        RecoveryConfig memory config = _configs[account];
        if (!config.enabled) revert RecoveryDisabled();
        RecoveryRequest storage request = _requireOpen(account, requestId);
        if (block.timestamp < request.executeAfter) revert RecoveryNotReady();
        if (approvals(account, requestId) < config.threshold) revert RecoveryNotReady();
        request.executed = true;
        emit RecoveryExecuted(account, requestId, request.oldSigner, request.newSigner);
        ILithoVaultAccount(account).applyRecovery(request.oldSigner, request.newSigner);
    }

    function configOf(address account) external view returns (RecoveryConfig memory) {
        return _configs[account];
    }

    function requestOf(address account, uint256 requestId) external view returns (RecoveryRequest memory) {
        return _requests[account][requestId];
    }

    /// @notice Approvals on a request from accounts that are still guardians now.
    function approvals(address account, uint256 requestId) public view returns (uint256 count) {
        (address[] memory signers, SignerType[] memory types) = ILithoVaultAccount(account).getSigners();
        for (uint256 i; i < signers.length; ++i) {
            if (types[i] == SignerType.RECOVERY && recoveryApprovedBy[account][requestId][signers[i]]) ++count;
        }
    }

    function _approve(address account, uint256 requestId, address guardian) private {
        _requireOpen(account, requestId);
        if (recoveryApprovedBy[account][requestId][guardian]) revert AlreadyApproved();
        recoveryApprovedBy[account][requestId][guardian] = true;
        emit RecoveryApproved(account, requestId, guardian);
    }

    function _requireOpen(address account, uint256 requestId) private view returns (RecoveryRequest storage request) {
        request = _requests[account][requestId];
        if (request.proposer == address(0)) revert RecoveryNotFound();
        if (request.executed || request.cancelled || request.configEpoch != ILithoVaultAccount(account).configEpoch()) {
            revert RecoveryNotOpen();
        }
        if (block.timestamp > request.expiresAt) revert RecoveryNotOpen();
    }
}
