// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {PolicyGuard} from "./PolicyGuard.sol";
import {AssetLimit, Spend} from "../core/LithoVaultTypes.sol";

/// @title BudgetGuard
/// @notice Daily spending budgets per asset (LEP100-15 §59), counted on-chain at execution time.
/// @dev Budgets are consumed in the same transaction as the calls, so a failed batch also reverts
/// the budget update. Days are UTC days (`block.timestamp / 1 days`).
abstract contract BudgetGuard is PolicyGuard {
    mapping(address asset => mapping(uint256 day => uint256)) public spentPerDay;

    error BudgetExceeded(address asset, uint256 spent, uint256 limit); // LEP15_POLICY_VIOLATION

    function currentDay() public view returns (uint256) {
        return block.timestamp / 1 days;
    }

    function _consumeAccountBudget(Spend[] storage spends) internal {
        uint256 day = currentDay();
        for (uint256 i; i < spends.length; ++i) {
            address asset = spends[i].asset;
            AssetLimit memory limit = assetLimit[asset];
            if (limit.maxPerDay == 0) continue;
            uint256 spent = spentPerDay[asset][day];
            uint256 amount = spends[i].amount;
            if (amount > limit.maxPerDay || spent > limit.maxPerDay - amount) {
                revert BudgetExceeded(asset, spent, limit.maxPerDay);
            }
            spentPerDay[asset][day] = spent + amount;
        }
    }
}
