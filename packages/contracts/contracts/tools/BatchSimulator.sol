// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {Call} from "../core/LithoVaultTypes.sol";

/// @title BatchSimulator
/// @notice Off-chain simulation helper; never deployed. SDKs place its runtime code at a vault's
/// address through an `eth_call` state override, so a proposal's calls run in order with the vault
/// as `msg.sender` and against the vault's real balances, as `execute` would run them.
/// @dev Self-calls (configuration changes) cannot run here because the vault's code is replaced;
/// they are reported as skipped and the SDK simulates them separately against the real vault.
contract BatchSimulator {
    uint8 internal constant OK = 0;
    uint8 internal constant FAILED = 1;
    uint8 internal constant SKIPPED = 2;
    uint8 internal constant NOT_RUN = 3;

    struct CallResult {
        uint8 status;
        uint256 gasUsed;
        bytes returnData;
    }

    /// @param tokens tokens whose vault balance is measured before and after the batch.
    /// @return results one result per call; calls after the first failure are NOT_RUN, as the
    /// vault reverts the whole batch at the first failure.
    /// @return balancesBefore native LITHO balance first, then one entry per token.
    /// @return balancesAfter same layout as `balancesBefore`, after the batch.
    function simulate(Call[] calldata calls, address[] calldata tokens)
        external
        returns (CallResult[] memory results, uint256[] memory balancesBefore, uint256[] memory balancesAfter)
    {
        balancesBefore = _balances(tokens);
        results = new CallResult[](calls.length);
        bool failed;
        for (uint256 i; i < calls.length; ++i) {
            if (failed) {
                results[i].status = NOT_RUN;
                continue;
            }
            if (calls[i].target == address(this)) {
                results[i].status = SKIPPED;
                continue;
            }
            uint256 start = gasleft();
            (bool ok, bytes memory ret) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            results[i] = CallResult(ok ? OK : FAILED, start - gasleft(), ret);
            if (!ok) failed = true;
        }
        balancesAfter = _balances(tokens);
    }

    function _balances(address[] calldata tokens) private view returns (uint256[] memory balances) {
        balances = new uint256[](tokens.length + 1);
        balances[0] = address(this).balance;
        for (uint256 i; i < tokens.length; ++i) {
            (bool ok, bytes memory ret) = tokens[i].staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
            if (ok && ret.length >= 32) balances[i + 1] = abi.decode(ret, (uint256));
        }
    }

    // The vault accepts LITHO and NFTs; the simulator must too, or refunds would fail only here.
    receive() external payable {}

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return 0x150b7a02;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return 0xf23a6e61;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return 0xbc197c81;
    }
}
