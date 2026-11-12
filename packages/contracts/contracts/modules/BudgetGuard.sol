// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {PolicyGuard} from "./PolicyGuard.sol";
import {AssetLimit, OutflowSnapshot, Spend} from "../core/LithoVaultTypes.sol";

/// @title BudgetGuard
/// @notice Daily spending budgets per asset (LEP100-15 §59), counted on-chain at execution time.
/// @dev Budgets are charged in the same transaction as the calls, so a failed batch also reverts
/// the budget update. Days are UTC days (`block.timestamp / 1 days`).
abstract contract BudgetGuard is PolicyGuard {
    mapping(address asset => mapping(uint256 day => uint256)) public spentPerDay;

    error BudgetExceeded(address asset, uint256 spent, uint256 limit); // LEP15_POLICY_VIOLATION
    error UndeclaredOutflow(address asset, uint256 declared, uint256 actual); // LEP15_AGENT_LIMIT_EXCEEDED
    error LimitedAssetBalanceUnreadable(address asset);

    function currentDay() public view returns (uint256) {
        return block.timestamp / 1 days;
    }

    /// @dev Runs after a batch. For native LITHO and each limited token, the amount charged is the
    /// larger of the declared amount (decoded from calldata) and the measured balance decrease, so
    /// swaps, bridge burns and `transferAndCall`-style outflows count too. It is checked against the
    /// per-transaction limit and charged to the daily budget, using the limits captured before the
    /// batch. When an agent's approval counted, any undeclared outflow is refused (`strict`).
    /// A token whose balance was unreadable before the batch stays unmeasured (nothing to compare
    /// against, and it must stay possible to govern this account out of that state); one that was
    /// readable before and stops being readable after reverts the whole batch — that is the actual
    /// hidden-decrease case this guards against. A failed check reverts the whole batch, including
    /// every call.
    function _chargeSpends(Spend[] storage declared, OutflowSnapshot memory snapshot, bool strict) internal {
        uint256 day = currentDay();
        for (uint256 i; i < snapshot.assets.length; ++i) {
            address asset = snapshot.assets[i];
            uint256 amount = _declaredAmount(declared, asset);
            if (i != 0 && snapshot.balances[i] != BALANCE_UNREADABLE) {
                uint256 afterBalance = _tokenBalance(asset);
                if (afterBalance == BALANCE_UNREADABLE) revert LimitedAssetBalanceUnreadable(asset);
                if (afterBalance < snapshot.balances[i]) {
                    uint256 measured = snapshot.balances[i] - afterBalance;
                    if (measured > amount) {
                        if (strict) revert UndeclaredOutflow(asset, amount, measured);
                        amount = measured;
                    }
                }
            }
            if (amount == 0) continue;
            AssetLimit memory limit = snapshot.limits[i];
            if (limit.maxPerTx != 0 && amount > limit.maxPerTx) revert TxLimitExceeded(asset, amount, limit.maxPerTx);
            if (limit.maxPerDay == 0) continue;
            uint256 spent = spentPerDay[asset][day];
            if (amount > limit.maxPerDay || spent > limit.maxPerDay - amount) {
                revert BudgetExceeded(asset, spent, limit.maxPerDay);
            }
            spentPerDay[asset][day] = spent + amount;
        }
    }

    function _declaredAmount(Spend[] storage declared, address asset) private view returns (uint256) {
        for (uint256 i; i < declared.length; ++i) {
            if (declared[i].asset == asset) return declared[i].amount;
        }
        return 0;
    }
}
