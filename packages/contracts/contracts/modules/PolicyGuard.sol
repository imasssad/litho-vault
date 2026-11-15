// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {LithoVaultBase} from "../core/LithoVaultBase.sol";
import {AssetLimit, Call, OutflowSnapshot, Spend} from "../core/LithoVaultTypes.sol";

/// @title PolicyGuard
/// @notice Account-wide transaction policy (LEP100-15 §36-37). Unlike an opt-in policy, it applies
/// to every proposal: target deny/allow lists and per-transaction limits for native LITHO and for
/// LEP100/ERC-20 tokens.
/// @dev Two layers protect token limits:
/// 1. Declared spends: amounts decoded from ERC-20/LEP100 `transfer`, `transferFrom` (from this
///    account), `approve` and `increaseAllowance` calldata, checked when a proposal is created.
/// 2. Measured outflows: for every token with a limit, the account's balance is read before and
///    after the batch, and any decrease beyond the declared amount is charged too (see
///    BudgetGuard). This catches swaps, bridge burns and `transferAndCall`-style patterns.
/// Self-calls are configuration changes and are exempt from the target lists, but still pass the
/// timelock and quorum.
abstract contract PolicyGuard is LithoVaultBase {
    /// @notice Spending limits per asset; address(0) is native LITHO. Zero means no limit.
    mapping(address asset => AssetLimit) public assetLimit;
    uint256 public constant MAX_LIMITED_ASSETS = 16;
    /// @dev Tokens (not native LITHO) that have a limit; their balances are measured on execution.
    address[] internal _limitedAssets;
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
    error TooManyLimitedAssets();

    function setAssetLimit(address asset, uint128 maxPerTx, uint128 maxPerDay) external onlySelf {
        assetLimit[asset] = AssetLimit(maxPerTx, maxPerDay);
        if (asset != address(0)) _trackLimitedAsset(asset, maxPerTx != 0 || maxPerDay != 0);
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

    function limitedAssets() external view returns (address[] memory) {
        return _limitedAssets;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal checks
    // ---------------------------------------------------------------------------------------------

    /// @dev Native LITHO is index 0 of every snapshot, so it is always accounted for — though not
    /// by balance: `_chargeSpends` compares before and after only for `i != 0`, and index 0 carries
    /// the limit alone (Autha O-05). It needs no balance comparison because the only way native
    /// LITHO leaves this account is a call's `value`, and every one of those is declared by
    /// `SpendOracle.collectSpends`, so there is nothing a measurement could catch that the
    /// declaration does not. A token is measured only while it carries an account-wide limit,
    /// which is exactly the condition `setAssetLimit` tracks it on.
    function _assetMeasured(address asset) internal view virtual override returns (bool) {
        if (asset == address(0)) return true;
        AssetLimit storage l = assetLimit[asset];
        return l.maxPerTx != 0 || l.maxPerDay != 0;
    }

    function _trackLimitedAsset(address asset, bool limited) private {
        uint256 n = _limitedAssets.length;
        for (uint256 i; i < n; ++i) {
            if (_limitedAssets[i] == asset) {
                if (!limited) {
                    _limitedAssets[i] = _limitedAssets[n - 1];
                    _limitedAssets.pop();
                }
                return;
            }
        }
        if (limited) {
            if (n >= MAX_LIMITED_ASSETS) revert TooManyLimitedAssets();
            _limitedAssets.push(asset);
        }
    }

    /// @dev Captures native LITHO (index 0) and the limited tokens, their balances and their limits
    /// before a batch runs, so a configuration change inside the same batch cannot change how the
    /// batch is measured.
    function _snapshotLimitedAssets() internal view returns (OutflowSnapshot memory snapshot) {
        uint256 n = _limitedAssets.length + 1;
        snapshot.assets = new address[](n);
        snapshot.balances = new uint256[](n);
        snapshot.limits = new AssetLimit[](n);
        snapshot.limits[0] = assetLimit[address(0)];
        for (uint256 i = 1; i < n; ++i) {
            address asset = _limitedAssets[i - 1];
            snapshot.assets[i] = asset;
            snapshot.balances[i] = _tokenBalance(asset);
            snapshot.limits[i] = assetLimit[asset];
        }
    }

    /// @dev Sentinel for a token whose `balanceOf` cannot be read. No real ERC-20 supply reaches
    /// `type(uint256).max`, so a single `uint256` carries this without a second snapshot array.
    /// Reading it as zero (the old behavior) would hide a real decrease from the measured-outflow
    /// guard (see BudgetGuard); reverting unconditionally instead would let one limited asset that
    /// stops being readable (e.g. a self-destructed or upgraded-away token) permanently block
    /// every future execution on this account, including the proposal that would remove its limit.
    /// BudgetGuard's `_chargeSpends` only reverts when a balance that *was* readable before the
    /// batch stops being readable after it — the actual case this guards against.
    uint256 internal constant BALANCE_UNREADABLE = type(uint256).max;

    function _tokenBalance(address token) internal view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        return ok && ret.length >= 32 ? abi.decode(ret, (uint256)) : BALANCE_UNREADABLE;
    }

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
}
