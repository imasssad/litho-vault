// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {ILithoVaultAccount} from "../interfaces/ILithoVaultAccount.sol";
import {Call, FreezeConfig, SignerType} from "../core/LithoVaultTypes.sol";

/// @title FreezeGuard
/// @notice Opt-in emergency freeze shared by all Litho Vault accounts (LEP100-15 §74).
/// State is kept per account and written only by that account: settings and early lifting are
/// ordinary proposals that call this contract, so they need the account's approvals and timelock.
/// Accounts need no code of their own for it: the AI Transaction Guard consults `blocks` on every
/// execution.
/// Guarantees:
/// - Trigger: `threshold` distinct human (KEY or CONTRACT) signers call `freeze`, each vote counting
///   for 24 hours. Votes are counted live from the current signer set, and the threshold is capped
///   at the number of human signers so removing signers can never make a freeze impossible.
/// - Effect: while frozen the account executes no call that leaves the account (transfers, token
///   approvals, any external call). Proposals whose calls all target the account itself
///   (configuration changes) or this contract (freeze settings, lifting) still execute with the
///   normal approvals, so owners can rotate compromised keys or withdraw a hash the account signed
///   earlier (`approveHash(hash, false)`): such EIP-1271 signatures are not paused by the freeze.
/// - Lifting: automatically after `duration` (at most MAX_FREEZE), or earlier by an approved
///   proposal of the account calling `lift`.
/// - Abuse limit: the signers whose votes started a freeze cannot vote again until `cooldown`
///   after it ends, so one compromised key cannot keep an account frozen; the owners can also
///   lift the freeze and remove that signer.
contract FreezeGuard {
    uint32 public constant MIN_FREEZE = 1 hours;
    uint32 public constant MAX_FREEZE = 7 days;
    uint32 public constant MAX_COOLDOWN = 30 days;
    uint64 public constant VOTE_TTL = 1 days;

    mapping(address account => FreezeConfig) internal _configs;
    /// @notice End of the current freeze (0 or in the past when not frozen).
    mapping(address account => uint64) public frozenUntil;
    /// @notice Voting round; it moves on when a freeze starts or is lifted, discarding open votes.
    mapping(address account => uint64) public round;
    mapping(address account => mapping(address signer => uint64)) public voteRound;
    mapping(address account => mapping(address signer => uint64)) public votedAt;
    /// @notice Until when a signer whose vote started a freeze cannot vote again.
    mapping(address account => mapping(address signer => uint64)) public cooldownUntil;

    event FreezeConfigured(address indexed account, FreezeConfig config);
    event FreezeVoted(address indexed account, address indexed signer, uint256 votes, uint256 required);
    event Frozen(address indexed account, uint64 until);
    event Unfrozen(address indexed account);

    error FreezeDisabled();
    error InvalidFreezeConfig();
    error NotHumanSigner();
    error AlreadyFrozen();
    error FreezeCooldown(uint64 until);
    error AlreadyVoted();

    /// @notice Set the caller's freeze configuration (an approved proposal of the account).
    function setConfig(FreezeConfig calldata config) external {
        if (config.enabled) {
            if (config.threshold == 0) revert InvalidFreezeConfig();
            if (config.duration < MIN_FREEZE || config.duration > MAX_FREEZE) revert InvalidFreezeConfig();
            if (config.cooldown > MAX_COOLDOWN) revert InvalidFreezeConfig();
        }
        _configs[msg.sender] = config;
        emit FreezeConfigured(msg.sender, config);
    }

    /// @notice Lift the caller's freeze early (an approved proposal of the account).
    function lift() external {
        frozenUntil[msg.sender] = 0;
        ++round[msg.sender];
        emit Unfrozen(msg.sender);
    }

    /// @notice Vote to freeze `account`. Callable by its human signers (a CONTRACT signer such as a
    /// parent vault votes through its own proposal).
    function freeze(address account) external {
        FreezeConfig memory config = _configs[account];
        if (!config.enabled) revert FreezeDisabled();
        if (isFrozen(account)) revert AlreadyFrozen();
        (address[] memory signers, SignerType[] memory types) = ILithoVaultAccount(account).getSigners();
        if (!_isHumanSigner(msg.sender, signers, types)) revert NotHumanSigner();
        uint64 coolUntil = cooldownUntil[account][msg.sender];
        if (block.timestamp < coolUntil) revert FreezeCooldown(coolUntil);

        uint64 currentRound = round[account];
        uint64 now_ = uint64(block.timestamp);
        if (voteRound[account][msg.sender] == currentRound && now_ - votedAt[account][msg.sender] <= VOTE_TTL) {
            revert AlreadyVoted();
        }
        voteRound[account][msg.sender] = currentRound;
        votedAt[account][msg.sender] = now_;

        (uint256 voteCount, uint256 humans) = _countVotes(account, signers, types, currentRound);
        uint256 required = config.threshold > humans ? humans : config.threshold;
        emit FreezeVoted(account, msg.sender, voteCount, required);
        if (voteCount < required) return;

        uint64 until = now_ + config.duration;
        frozenUntil[account] = until;
        round[account] = currentRound + 1;
        uint64 voterCooldown = until + config.cooldown;
        for (uint256 i; i < signers.length; ++i) {
            if (_isHuman(types[i]) && _hasLiveVote(account, signers[i], currentRound)) {
                cooldownUntil[account][signers[i]] = voterCooldown;
            }
        }
        emit Frozen(account, until);
    }

    function isFrozen(address account) public view returns (bool) {
        return block.timestamp < frozenUntil[account];
    }

    /// @dev `approveHash(bytes32,bool)` — the one self-call that moves funds without an outgoing
    /// call of the account's own.
    bytes4 private constant APPROVE_HASH = 0x9e37b9b7;

    /// @notice Whether a freeze stops `proposalId` of `account`: frozen, and at least one call
    /// either targets something other than the account itself or this contract, or signs a new
    /// hash as the account.
    ///
    /// Signing is included because of Autha LVT-02. A freeze is the minority's way to stop a
    /// proposal that already has its approvals, and the product tells signers that nothing new
    /// can leave while it holds. A queued `approveHash(h, true)` is a self-call, so the exemption
    /// let it execute, and the signature it created then moved funds through a counterparty —
    /// a Permit2-style puller, a marketplace order, a child vault's proposal — with no outgoing
    /// call from this account at all. Withdrawing a hash, `approveHash(h, false)`, stays allowed:
    /// it only ever takes authority away, which is what a frozen vault should still be able to do.
    function blocks(address account, uint256 proposalId) external view returns (bool) {
        if (!isFrozen(account)) return false;
        Call[] memory calls = ILithoVaultAccount(account).proposalCalls(proposalId);
        for (uint256 i; i < calls.length; ++i) {
            if (calls[i].target != account && calls[i].target != address(this)) return true;
            bytes memory data = calls[i].data;
            // approveHash(hash, true): 4 selector + 32 hash + 32 bool, and the bool is non-zero.
            if (data.length >= 68 && bytes4(data) == APPROVE_HASH) {
                bool approving;
                assembly ("memory-safe") {
                    approving := iszero(iszero(mload(add(data, 68))))
                }
                if (approving) return true;
            }
        }
        return false;
    }

    function configOf(address account) external view returns (FreezeConfig memory) {
        return _configs[account];
    }

    /// @notice Live votes in the current round from current human signers, and the vote needed.
    function votes(address account) external view returns (uint256 count, uint256 required) {
        (address[] memory signers, SignerType[] memory types) = ILithoVaultAccount(account).getSigners();
        uint256 humans;
        (count, humans) = _countVotes(account, signers, types, round[account]);
        uint8 threshold = _configs[account].threshold;
        required = threshold > humans ? humans : threshold;
    }

    function _countVotes(address account, address[] memory signers, SignerType[] memory types, uint64 currentRound)
        private
        view
        returns (uint256 count, uint256 humans)
    {
        for (uint256 i; i < signers.length; ++i) {
            if (!_isHuman(types[i])) continue;
            ++humans;
            if (_hasLiveVote(account, signers[i], currentRound)) ++count;
        }
    }

    function _hasLiveVote(address account, address signer, uint64 currentRound) private view returns (bool) {
        return voteRound[account][signer] == currentRound && votedAt[account][signer] != 0
            && block.timestamp - votedAt[account][signer] <= VOTE_TTL;
    }

    function _isHumanSigner(address who, address[] memory signers, SignerType[] memory types)
        private
        pure
        returns (bool)
    {
        for (uint256 i; i < signers.length; ++i) {
            if (signers[i] == who) return _isHuman(types[i]);
        }
        return false;
    }

    function _isHuman(SignerType t) private pure returns (bool) {
        return t == SignerType.KEY || t == SignerType.CONTRACT;
    }
}
