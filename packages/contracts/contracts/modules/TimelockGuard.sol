// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {LithoVaultBase} from "../core/LithoVaultBase.sol";
import {Call} from "../core/LithoVaultTypes.sol";

/// @title TimelockGuard
/// @notice Execution delays (LEP100-15 §35). Every proposal waits `defaultDelay`; a self-call
/// (configuration change) waits at least `selfCallDelay[selector]`, so signer replacement,
/// threshold changes or policy changes can be given longer delays than payments.
/// @dev The delay is fixed when the proposal is created. Changing a delay is itself a self-call
/// subject to the current delay, so a delay cannot be bypassed by lowering it first. Protective
/// actions (see `delayFor`) are exempt.
abstract contract TimelockGuard is LithoVaultBase {
    uint64 public constant MAX_DELAY = 30 days;

    uint64 public defaultDelay;
    mapping(bytes4 selector => uint64) public selfCallDelay;

    event DefaultDelaySet(uint64 delay);
    event SelfCallDelaySet(bytes4 indexed selector, uint64 delay);

    error InvalidDelay();

    function setDefaultDelay(uint64 delay) external onlySelf {
        if (delay > MAX_DELAY) revert InvalidDelay();
        defaultDelay = delay;
        emit DefaultDelaySet(delay);
        _bumpEpoch();
    }

    function setSelfCallDelay(bytes4 selector, uint64 delay) external onlySelf {
        if (delay > MAX_DELAY) revert InvalidDelay();
        selfCallDelay[selector] = delay;
        emit SelfCallDelaySet(selector, delay);
        _bumpEpoch();
    }

    /// @dev The delay a proposal with these calls gets: the longest of the default delay and the
    /// per-function delays of its self-calls. Changing a function's delay also waits for that
    /// function's current delay, so a long delay cannot be skipped by lowering it first. A proposal
    /// made only of protective self-calls (cancelling a proposal or a recovery request, revoking an
    /// agent) runs without delay, so an emergency response is never slowed down by the timelock.
    function delayFor(Call[] calldata calls) internal view returns (uint64 delay) {
        bool protective = true;
        for (uint256 i; i < calls.length; ++i) {
            if (calls[i].target == address(this)) {
                bytes4 selector = _selectorOf(calls[i].data);
                if (!_isProtective(selector)) protective = false;
                uint64 d = selfCallDelay[selector];
                if (d > delay) delay = d;
                if (selector == this.setSelfCallDelay.selector && calls[i].data.length >= 8) {
                    // The first argument (bytes4) is left-aligned in its ABI word.
                    d = selfCallDelay[bytes4(calls[i].data[4:8])];
                    if (d > delay) delay = d;
                }
            } else {
                protective = false;
            }
        }
        if (protective) return 0;
        if (defaultDelay > delay) delay = defaultDelay;
    }

    function _isProtective(bytes4 selector) internal pure virtual returns (bool);

    function _selectorOf(bytes calldata data) internal pure returns (bytes4) {
        return data.length >= 4 ? bytes4(data[:4]) : bytes4(0);
    }
}
