// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {LithoVaultBase} from "../core/LithoVaultBase.sol";
import {AssetLimit, Call, Spend} from "../core/LithoVaultTypes.sol";

/// @title PolicyGuard
/// @notice Account-wide transaction policy (LEP100-15 §36-37). Unlike an opt-in policy, it applies
/// to every proposal: target deny/allow lists and per-transaction limits for native LITHO and for
/// LEP100/ERC-20 tokens.
/// @dev Token amounts are decoded from ERC-20 `transfer`, `transferFrom` (from this account),
/// `approve` and `increaseAllowance` calldata. Other token-moving patterns (for example router swaps)
/// are not decoded; restrict those with the target allowlist. Self-calls are configuration changes
/// and are exempt from the target lists, but still pass the timelock and quorum.
abstract contract PolicyGuard is LithoVaultBase {
    bytes4 internal constant ERC20_TRANSFER = 0xa9059cbb;
    bytes4 internal constant ERC20_TRANSFER_FROM = 0x23b872dd;
    bytes4 internal constant ERC20_APPROVE = 0x095ea7b3;
    bytes4 internal constant ERC20_INCREASE_ALLOWANCE = 0x39509351;

    /// @notice Spending limits per asset; address(0) is native LITHO. Zero means no limit.
    mapping(address asset => AssetLimit) public assetLimit;
    bool public targetAllowlistEnabled;
    mapping(address target => bool) public targetAllowed;
    mapping(address target => bool) public targetDenied;

    event AssetLimitSet(address indexed asset, uint128 maxPerTx, uint128 maxPerDay);
    event TargetAllowlistEnabled(bool enabled);
    event TargetAllowedSet(address indexed target, bool allowed);
    event TargetDeniedSet(address indexed target, bool denied);

    error InvalidTarget(address target);
    error TargetDenied(address target); // LEP15_POLICY_VIOLATION
    error TargetNotAllowed(address target); // LEP15_POLICY_VIOLATION
    error TxLimitExceeded(address asset, uint256 amount, uint256 limit); // LEP15_POLICY_VIOLATION

    function setAssetLimit(address asset, uint128 maxPerTx, uint128 maxPerDay) external onlySelf {
        assetLimit[asset] = AssetLimit(maxPerTx, maxPerDay);
        emit AssetLimitSet(asset, maxPerTx, maxPerDay);
        _bumpEpoch();
    }

    function setTargetAllowlistEnabled(bool enabled) external onlySelf {
        targetAllowlistEnabled = enabled;
        emit TargetAllowlistEnabled(enabled);
        _bumpEpoch();
    }

    function setTargetAllowed(address target, bool allowed) external onlySelf {
        if (target == address(0) || target == address(this)) revert InvalidTarget(target);
        targetAllowed[target] = allowed;
        emit TargetAllowedSet(target, allowed);
        _bumpEpoch();
    }

    function setTargetDenied(address target, bool denied) external onlySelf {
        if (target == address(0) || target == address(this)) revert InvalidTarget(target);
        targetDenied[target] = denied;
        emit TargetDeniedSet(target, denied);
        _bumpEpoch();
    }

    // ---------------------------------------------------------------------------------------------
    // Internal checks
    // ---------------------------------------------------------------------------------------------

    function _checkTargets(Call[] calldata calls) internal view {
        for (uint256 i; i < calls.length; ++i) {
            address target = calls[i].target;
            if (target == address(this)) continue;
            if (targetDenied[target]) revert TargetDenied(target);
            if (targetAllowlistEnabled && !targetAllowed[target]) revert TargetNotAllowed(target);
        }
    }

    function _checkTxLimits(Spend[] memory spends) internal view {
        for (uint256 i; i < spends.length; ++i) {
            AssetLimit memory limit = assetLimit[spends[i].asset];
            if (limit.maxPerTx != 0 && spends[i].amount > limit.maxPerTx) {
                revert TxLimitExceeded(spends[i].asset, spends[i].amount, limit.maxPerTx);
            }
        }
    }

    /// @dev Total amount per asset a call list moves out of this account.
    function _collectSpends(Call[] calldata calls) internal view returns (Spend[] memory spends) {
        Spend[] memory buffer = new Spend[](calls.length * 2);
        uint256 count;
        for (uint256 i; i < calls.length; ++i) {
            if (calls[i].target == address(this)) continue;
            if (calls[i].value != 0) count = _addSpend(buffer, count, address(0), calls[i].value);
            uint256 tokenAmount = _tokenSpend(calls[i].data);
            if (tokenAmount != 0) count = _addSpend(buffer, count, calls[i].target, tokenAmount);
        }
        spends = new Spend[](count);
        for (uint256 i; i < count; ++i) {
            spends[i] = buffer[i];
        }
    }

    /// @dev Malformed (short) token calldata counts as the maximum amount, so it can never slip
    /// under a configured limit.
    function _tokenSpend(bytes calldata data) internal view returns (uint256) {
        if (data.length < 4) return 0;
        bytes4 selector = bytes4(data[:4]);
        if (selector == ERC20_TRANSFER || selector == ERC20_APPROVE || selector == ERC20_INCREASE_ALLOWANCE) {
            if (data.length < 68) return type(uint256).max;
            return uint256(bytes32(data[36:68]));
        }
        if (selector == ERC20_TRANSFER_FROM) {
            if (data.length < 100) return type(uint256).max;
            address from = address(uint160(uint256(bytes32(data[4:36]))));
            if (from != address(this)) return 0;
            return uint256(bytes32(data[68:100]));
        }
        return 0;
    }

    function _addSpend(Spend[] memory buffer, uint256 count, address asset, uint256 amount)
        private
        pure
        returns (uint256)
    {
        for (uint256 i; i < count; ++i) {
            if (buffer[i].asset == asset) {
                // Saturate instead of overflowing: an absurd total must still hit the limit check.
                unchecked {
                    uint256 sum = buffer[i].amount + amount;
                    buffer[i].amount = sum < amount ? type(uint256).max : sum;
                }
                return count;
            }
        }
        buffer[count] = Spend(asset, amount);
        return count + 1;
    }
}
