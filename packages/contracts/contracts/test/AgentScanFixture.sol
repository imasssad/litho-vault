// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentPermission, SignerType} from "../core/LithoVaultTypes.sol";

/// @title Fixtures for scripts/audit-agent-selectors.mjs
/// @notice The scanner has to read two deployed shapes of the agent target allowlist: the one on
/// chain 9005 today (v1.0.1, a boolean) and the one the LVT-01 fix builds (a level). Removing
/// `agentTargetAllowed` and widening the `AgentTargetSet` event changed both the call and the
/// event's topic0, which silently broke the scan against mainnet — the view threw and the log
/// filter matched nothing. These stand in for an account of each shape on a local chain so that
/// break cannot come back unnoticed. They are test-only and never deployed.
///
/// Only what the scanner reads is implemented, with the signatures taken from the account it
/// stands in for: `AgentPermission` and `SignerType` are imported from the real types so the
/// tuple the scanner decodes cannot drift from the account's.
abstract contract AgentScanAccountBase {
    event AgentSelectorSet(address indexed agent, bytes4 indexed selector, bool allowed);

    address[] internal _signers;
    SignerType[] internal _types;
    mapping(address => mapping(bytes4 => bool)) internal _selector;
    mapping(address => AgentPermission) internal _permission;
    mapping(address => uint128) internal _maxPerTx;
    mapping(address => uint128) internal _maxPerDay;

    function addSigner(address signer, SignerType signerType) external {
        _signers.push(signer);
        _types.push(signerType);
    }

    function getSigners() external view returns (address[] memory signers, SignerType[] memory types) {
        return (_signers, _types);
    }

    function setAgentSelector(address agent, bytes4 selector, bool allowed) external {
        _selector[agent][selector] = allowed;
        emit AgentSelectorSet(agent, selector, allowed);
    }

    function agentSelectorAllowed(address agent, bytes4 selector) external view returns (bool) {
        return _selector[agent][selector];
    }

    function setAgentPermission(address agent, AgentPermission calldata permission) external {
        _permission[agent] = permission;
    }

    function agentPermission(address agent) external view returns (AgentPermission memory) {
        return _permission[agent];
    }

    function setAssetLimit(address asset, uint128 maxPerTx, uint128 maxPerDay) external {
        _maxPerTx[asset] = maxPerTx;
        _maxPerDay[asset] = maxPerDay;
    }

    function assetLimit(address asset) external view returns (uint128 maxPerTx, uint128 maxPerDay) {
        return (_maxPerTx[asset], _maxPerDay[asset]);
    }
}

/// @notice The v1.0.1 shape, as deployed on chain 9005: a boolean allowlist.
contract AgentScanLegacyAccount is AgentScanAccountBase {
    event AgentTargetSet(address indexed agent, address indexed target, bool allowed);

    mapping(address => mapping(address => bool)) internal _target;

    function setAgentTarget(address agent, address target, bool allowed) external {
        _target[agent][target] = allowed;
        emit AgentTargetSet(agent, target, allowed);
    }

    function agentTargetAllowed(address agent, address target) external view returns (bool) {
        return _target[agent][target];
    }
}

/// @notice The v1.2.0 shape: a level allowlist, but the build still guards only the propose door
/// and excuses opaque calls on limited targets — both Autha LVT-01 paths are open on it. The
/// scanner tells it from the twin-rule build by the ABSENCE of `maxSelfCallDelay`.
contract AgentScanLevelAccount is AgentScanAccountBase {
    event AgentTargetSet(address indexed agent, address indexed target, uint8 level);

    mapping(address => mapping(address => uint8)) internal _target;

    function setAgentTarget(address agent, address target, uint8 level) external {
        _target[agent][target] = level;
        emit AgentTargetSet(agent, target, level);
    }

    function agentTargetLevel(address agent, address target) external view returns (uint8) {
        return _target[agent][target];
    }
}

/// @notice The twin-rule shape: the same level allowlist, in a build that applies the
/// accountability rule at propose AND approval (LVT-01 closed). `maxSelfCallDelay` arrived in the
/// same release (the LVT-07 floor), so answering it is how the scanner tells this build apart.
contract AgentScanTwinRuleAccount is AgentScanLevelAccount {
    uint64 public maxSelfCallDelay;
}

/// @notice Emits the factory event the scanner enumerates vaults from.
contract AgentScanFactory {
    event AccountCreated(
        address indexed account,
        address indexed creator,
        bytes32 indexed salt,
        address[] signers,
        SignerType[] signerTypes,
        uint256 threshold,
        uint256 minHumanApprovals
    );

    function announce(address account, address[] calldata signers, SignerType[] calldata signerTypes) external {
        emit AccountCreated(account, msg.sender, bytes32(0), signers, signerTypes, 1, 0);
    }
}
