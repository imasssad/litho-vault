// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {LithoVaultBase} from "../core/LithoVaultBase.sol";
import {AgentPermission, AssetLimit, Call, SignerType, Spend} from "../core/LithoVaultTypes.sol";

/// @title AgentGuard
/// @notice Bounded agent signers (LEP100-15 §51-55). Every agent has a permission envelope:
/// validity window, allowed targets, allowed function selectors, per-asset per-transaction and
/// per-day limits, a daily transaction cap and a minimum number of human cosigners.
/// @dev Guarantees:
/// - Envelope changes are self-calls, so an agent can never raise its own permissions.
/// - Agents can never propose or approve a proposal that calls this account (no admin actions).
/// - Asset limits fail closed: an unset limit allows nothing. That claim was once only true of
///   the calls the spend decoder reads (internal self-review R2-02); an agent may now only make a call this
///   account can account for, which SpendOracle decides and documents.
/// - Every envelope change bumps the configuration epoch, so revoking an agent also voids every
///   pending proposal it approved.
/// - Removing or replacing an agent bumps its generation, so re-adding it later does not revive
///   old allowlists or limits.
abstract contract AgentGuard is LithoVaultBase {
    mapping(address agent => AgentPermission) internal _agentPermission;
    mapping(address agent => uint256) public agentGeneration;
    /// @dev 0 = not allowed. 1 = allowed for calls this account can account for. 2 = also allowed
    /// for calls it cannot (see `setAgentTarget`). Autha LVT-01 is why the level exists.
    mapping(address agent => mapping(uint256 generation => mapping(address target => uint8))) internal _agentTarget;
    mapping(address agent => mapping(uint256 generation => mapping(bytes4 selector => bool))) internal _agentSelector;
    mapping(address agent => mapping(uint256 generation => mapping(address asset => AssetLimit))) internal
        _agentAssetLimit;
    mapping(address agent => mapping(address asset => mapping(uint256 day => uint256))) public agentSpentPerDay;
    mapping(address agent => mapping(uint256 day => uint256)) public agentTxPerDay;


    event AgentPermissionSet(address indexed agent, AgentPermission permission);
    event AgentTargetSet(address indexed agent, address indexed target, uint8 level);
    event AgentSelectorSet(address indexed agent, bytes4 indexed selector, bool allowed);
    event AgentAssetLimitSet(address indexed agent, address indexed asset, uint128 maxPerTx, uint128 maxPerDay);

    /// @dev Reverted by SpendOracle when an agent proposes a call this account cannot account
    /// for; declared here so the account's ABI can decode it, as with `InvalidCalls`.
    error AgentCallNotAccountable(); // LEP15_POLICY_VIOLATION

    /// @dev Must equal SpendOracle's constants: the two copies of the accountability rule (there
    /// at propose, here at approval) have to accept and refuse identical sets. transferFrom's
    /// selector is deliberately absent since Autha LVT-11: it is no longer special anywhere in
    /// the rule — it takes the level-2 opt-in like every other non-`transfer` call.
    bytes4 private constant ERC20_TRANSFER = 0xa9059cbb;
    bytes4 private constant ERC20_APPROVE = 0x095ea7b3;
    bytes4 private constant ERC20_INCREASE_ALLOWANCE = 0x39509351;
    error InvalidAgentTargetLevel(); // LEP15_POLICY_VIOLATION
    event AgentRevoked(address indexed agent);
    event AgentActivity(address indexed agent, uint256 indexed proposalId);

    error NotAgent(address account);
    error AgentNotAuthorized(address agent); // LEP15_AGENT_NOT_AUTHORIZED
    error AgentCannotCallSelf(); // agents may not touch account configuration
    error AgentTargetNotAllowed(address agent, address target); // LEP15_AGENT_NOT_AUTHORIZED
    error AgentSelectorNotAllowed(address agent, bytes4 selector); // LEP15_AGENT_NOT_AUTHORIZED
    error AgentLimitExceeded(address agent, address asset, uint256 amount, uint256 limit); // LEP15_AGENT_LIMIT_EXCEEDED

    modifier onlyAgentSigner(address agent) {
        if (signerType[agent] != SignerType.AGENT) revert NotAgent(agent);
        _;
    }

    // ---------------------------------------------------------------------------------------------
    // Configuration (self-call only)
    // ---------------------------------------------------------------------------------------------

    function setAgentPermission(address agent, AgentPermission calldata permission)
        external
        onlySelf
        onlyAgentSigner(agent)
    {
        if (permission.validUntil != 0 && permission.validUntil < permission.validAfter) {
            revert AgentNotAuthorized(agent);
        }
        _agentPermission[agent] = permission;
        emit AgentPermissionSet(agent, permission);
        _bumpEpoch();
    }

    /// @notice Allow `agent` to call `target`, and say how much that permission carries.
    /// @param level 0 refuses it. 1 allows calls this account can account for: a plain value
    /// transfer, or a decoded `transfer`/`transferFrom` measured against the agent's caps —
    /// nothing else, whether or not the asset carries an account-wide limit (the limited-target
    /// escape was Autha LVT-H7's hole; an allowance moves nothing during the batch, so
    /// measurement excused it). 2 additionally allows calls it cannot account for, and means:
    /// **the agent's per-asset caps and daily budget do not bound what this target can move.**
    /// Use 2 for a target that moves nothing (an ordinary contract method, which LEP100-15's
    /// `agent-target` vector needs), or where the owners accept that bound being absent — a DEX
    /// router holding a standing allowance is the case Autha LVT-01 Attack B drains.
    function setAgentTarget(address agent, address target, uint8 level) external onlySelf onlyAgentSigner(agent) {
        if (target == address(this)) revert AgentCannotCallSelf();
        // Input validation, not a security control: every read treats the level only as `>= 2`,
        // so a stored 3 would behave exactly like 2 (Autha O-14; their mutant N05, which drops
        // this line, is equivalent in effect and survives the suite for that reason). The bound
        // exists so the stored value, the event and the scanner all speak the same two-level
        // language — delete it and nothing is bypassed, but every off-chain reader of the event
        // would need to know that 7 means 2.
        if (level > 2) revert InvalidAgentTargetLevel();
        _agentTarget[agent][agentGeneration[agent]][target] = level;
        emit AgentTargetSet(agent, target, level);
        _bumpEpoch();
    }

    /// @dev Use selector 0x00000000 to allow plain value transfers (empty calldata).
    function setAgentSelector(address agent, bytes4 selector, bool allowed) external onlySelf onlyAgentSigner(agent) {
        _agentSelector[agent][agentGeneration[agent]][selector] = allowed;
        emit AgentSelectorSet(agent, selector, allowed);
        _bumpEpoch();
    }

    function setAgentAssetLimit(address agent, address asset, uint128 maxPerTx, uint128 maxPerDay)
        external
        onlySelf
        onlyAgentSigner(agent)
    {
        // A cap on an asset the outflow guard does not weigh is not refused here: a setter
        // precondition is not an invariant (internal self-review R2-01). Enforcement lives where the agent acts — the
        // accountability rule in SpendOracle._requireAccountable when an agent proposes, and its
        // twin in _checkAgentEnvelope below when an agent approves. An earlier form of this
        // comment claimed the propose-time rule was re-decided here before that was true, and
        // Autha quoted it back (LVT-H6); the claim is now the code.
        _agentAssetLimit[agent][agentGeneration[agent]][asset] = AssetLimit(maxPerTx, maxPerDay);
        emit AgentAssetLimitSet(agent, asset, maxPerTx, maxPerDay);
        _bumpEpoch();
    }

    function revokeAgent(address agent) external onlySelf onlyAgentSigner(agent) {
        _agentPermission[agent].enabled = false;
        emit AgentRevoked(agent);
        _bumpEpoch();
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function agentPermission(address agent) external view returns (AgentPermission memory) {
        return _agentPermission[agent];
    }

    /// @notice How much this agent's permission on `target` carries; see `setAgentTarget`.
    /// Zero means it may not call the target at all, so this is also the allowlist read. It
    /// replaces the earlier boolean `agentTargetAllowed`, which the level subsumes — two getters
    /// for one mapping do not fit under EIP-170 beside the level itself.
    function agentTargetLevel(address agent, address target) external view returns (uint8) {
        return _agentTarget[agent][agentGeneration[agent]][target];
    }

    function agentSelectorAllowed(address agent, bytes4 selector) external view returns (bool) {
        return _agentSelector[agent][agentGeneration[agent]][selector];
    }

    function agentAssetLimit(address agent, address asset) external view returns (AssetLimit memory) {
        return _agentAssetLimit[agent][agentGeneration[agent]][asset];
    }

    // ---------------------------------------------------------------------------------------------
    // Internal checks
    // ---------------------------------------------------------------------------------------------

    function _agentActive(address agent) internal view returns (bool) {
        AgentPermission storage perm = _agentPermission[agent];
        return perm.enabled && block.timestamp >= perm.validAfter
            && (perm.validUntil == 0 || block.timestamp <= perm.validUntil);
    }

    /// @dev Reverts unless every call and every spend of proposal `id` fits the agent's envelope.
    function _checkAgentEnvelope(address agent, uint256 id) internal view {
        uint256 generation = agentGeneration[agent];
        Call[] storage calls = _proposalCalls[id];
        for (uint256 i; i < calls.length; ++i) {
            address target = calls[i].target;
            if (target == address(this)) revert AgentCannotCallSelf();
            uint8 level = _agentTarget[agent][generation][target];
            if (level == 0) revert AgentTargetNotAllowed(agent, target);
            bytes4 selector = _storedSelector(calls[i].data);
            if (!_agentSelector[agent][generation][selector]) revert AgentSelectorNotAllowed(agent, selector);
            // The accountability rule, identical to SpendOracle._requireAccountable, because an
            // agent's approval carries the same authority as an agent's proposal. With it only at
            // propose, a human proposed the exact R1 attacks and the agent's approval met the
            // threshold (Autha LVT-H6): nothing weighed either asset, and the vault drained.
            // The level-1 set is exactly what the caps provably measure: a plain value transfer,
            // and a decoded `transfer`. transferFrom is NOT in it (Autha LVT-11): its third word
            // is an amount only on a true ERC-20, and a hybrid token in the ERC-404 pattern —
            // which answers decimals() and so looks like one — reads that word as an NFT ID and
            // moves a whole unit per charged base unit. The from-is-the-vault refinement of the
            // LVT-08 round could not see that, so the selector now takes the level-2 opt-in
            // outright; a decoded transferFrom is still MEASURED there (the spends loop below
            // charges it against the agent's caps). Decoded allowance grants are refused at
            // every level; everything else non-empty takes level 2.
            if (calls[i].data.length != 0 && selector != ERC20_TRANSFER) {
                if (level < 2 || selector == ERC20_APPROVE || selector == ERC20_INCREASE_ALLOWANCE) {
                    revert AgentCallNotAccountable();
                }
            }
        }
        Spend[] storage spends = _proposalSpends[id];
        for (uint256 i; i < spends.length; ++i) {
            AssetLimit storage limit = _agentAssetLimit[agent][generation][spends[i].asset];
            if (spends[i].amount > limit.maxPerTx) {
                revert AgentLimitExceeded(agent, spends[i].asset, spends[i].amount, limit.maxPerTx);
            }
        }
    }

    /// @dev Whether executing proposal `id` today stays within the agent's daily caps.
    function _agentBudgetAvailable(address agent, uint256 id) internal view returns (bool) {
        uint256 day = block.timestamp / 1 days;
        uint32 maxTx = _agentPermission[agent].maxTxPerDay;
        if (maxTx != 0 && agentTxPerDay[agent][day] >= maxTx) return false;
        uint256 generation = agentGeneration[agent];
        Spend[] storage spends = _proposalSpends[id];
        for (uint256 i; i < spends.length; ++i) {
            uint256 limit = _agentAssetLimit[agent][generation][spends[i].asset].maxPerDay;
            uint256 spent = agentSpentPerDay[agent][spends[i].asset][day];
            if (spends[i].amount > limit || spent > limit - spends[i].amount) return false;
        }
        return true;
    }

    function _consumeAgentBudget(address agent, uint256 id) internal {
        uint256 day = block.timestamp / 1 days;
        agentTxPerDay[agent][day] += 1;
        Spend[] storage spends = _proposalSpends[id];
        for (uint256 i; i < spends.length; ++i) {
            agentSpentPerDay[agent][spends[i].asset][day] += spends[i].amount;
        }
        emit AgentActivity(agent, id);
    }

    function _clearAgent(address agent) internal {
        delete _agentPermission[agent];
        agentGeneration[agent] += 1;
    }

    function _storedSelector(bytes storage data) private view returns (bytes4) {
        if (data.length < 4) return bytes4(0);
        bytes memory copy = data;
        return bytes4(copy);
    }
}
