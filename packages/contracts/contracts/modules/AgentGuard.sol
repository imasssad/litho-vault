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
/// - Asset limits fail closed: an unset limit allows nothing.
/// - Every envelope change bumps the configuration epoch, so revoking an agent also voids every
///   pending proposal it approved.
/// - Removing or replacing an agent bumps its generation, so re-adding it later does not revive
///   old allowlists or limits.
abstract contract AgentGuard is LithoVaultBase {
    // Mirrors PolicyGuard's selectors: the only calldata shapes the budget system can read an
    // amount out of. An agent call with any other selector cannot be accounted for, so it is
    // refused outright below rather than allowed through on the hope that the measured-outflow
    // guard (BudgetGuard) catches it after the fact.
    bytes4 private constant AGENT_ERC20_TRANSFER = 0xa9059cbb;
    bytes4 private constant AGENT_ERC20_TRANSFER_FROM = 0x23b872dd;
    bytes4 private constant AGENT_ERC20_APPROVE = 0x095ea7b3;
    bytes4 private constant AGENT_ERC20_INCREASE_ALLOWANCE = 0x39509351;

    mapping(address agent => AgentPermission) internal _agentPermission;
    mapping(address agent => uint256) public agentGeneration;
    mapping(address agent => mapping(uint256 generation => mapping(address target => bool))) internal _agentTarget;
    mapping(address agent => mapping(uint256 generation => mapping(bytes4 selector => bool))) internal _agentSelector;
    mapping(address agent => mapping(uint256 generation => mapping(address asset => AssetLimit))) internal
        _agentAssetLimit;
    mapping(address agent => mapping(address asset => mapping(uint256 day => uint256))) public agentSpentPerDay;
    mapping(address agent => mapping(uint256 day => uint256)) public agentTxPerDay;

    event AgentPermissionSet(address indexed agent, AgentPermission permission);
    event AgentTargetSet(address indexed agent, address indexed target, bool allowed);
    event AgentSelectorSet(address indexed agent, bytes4 indexed selector, bool allowed);
    event AgentAssetLimitSet(address indexed agent, address indexed asset, uint128 maxPerTx, uint128 maxPerDay);
    event AgentRevoked(address indexed agent);
    event AgentActivity(address indexed agent, uint256 indexed proposalId);

    error NotAgent(address account);
    error AgentNotAuthorized(address agent); // LEP15_AGENT_NOT_AUTHORIZED
    error AgentCannotCallSelf(); // agents may not touch account configuration
    error AgentTargetNotAllowed(address agent, address target); // LEP15_AGENT_NOT_AUTHORIZED
    error AgentSelectorNotAllowed(address agent, bytes4 selector); // LEP15_AGENT_NOT_AUTHORIZED
    error AgentLimitExceeded(address agent, address asset, uint256 amount, uint256 limit); // LEP15_AGENT_LIMIT_EXCEEDED
    error AgentUnaccountedCall(address agent, bytes4 selector);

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

    function setAgentTarget(address agent, address target, bool allowed) external onlySelf onlyAgentSigner(agent) {
        if (target == address(this)) revert AgentCannotCallSelf();
        _agentTarget[agent][agentGeneration[agent]][target] = allowed;
        emit AgentTargetSet(agent, target, allowed);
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

    function agentTargetAllowed(address agent, address target) external view returns (bool) {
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
            if (!_agentTarget[agent][generation][target]) revert AgentTargetNotAllowed(agent, target);
            bytes4 selector = _storedSelector(calls[i].data);
            if (!_agentSelector[agent][generation][selector]) revert AgentSelectorNotAllowed(agent, selector);
            if (
                selector != bytes4(0) && selector != AGENT_ERC20_TRANSFER && selector != AGENT_ERC20_TRANSFER_FROM
                    && selector != AGENT_ERC20_APPROVE && selector != AGENT_ERC20_INCREASE_ALLOWANCE
            ) {
                revert AgentUnaccountedCall(agent, selector);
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
