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
    /// @notice High-water mark of every per-selector delay ever configured. Monotonic on purpose:
    /// it is the floor the upgrade waits (see `delayFor`), and a floor the owners could lower in
    /// the same breath as the upgrade would not be one (Autha LVT-07). Lowering a selector's
    /// delay later does not lower this.
    uint64 public maxSelfCallDelay;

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
        if (delay > maxSelfCallDelay) maxSelfCallDelay = delay;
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
        bool upgrade;
        for (uint256 i; i < calls.length; ++i) {
            if (calls[i].target == address(this)) {
                bytes4 selector = _selectorOf(calls[i].data);
                if (!_isProtective(selector)) protective = false;
                if (_isUpgrade(selector)) upgrade = true;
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
        // Replacing the implementation replaces every rule the vault has, so a proposal that
        // contains it never waits LESS than the longest delay this vault has ever configured —
        // whatever else is in the batch, and whether or not anyone remembered to give the upgrade
        // selectors a delay of their own. Without this, every preset gave the upgrade the 1-day
        // payment delay while a single token limit took 7 (Autha LVT-07, harness LVT-H8:
        // `[setImplementationRegistry(0), upgradeTo(evil)]` swept 1,000x the daily limit after
        // one day). The floor is `maxSelfCallDelay`, which only ever rises, so the quorum cannot
        // lower it in the same proposal — or any proposal.
        if (upgrade && maxSelfCallDelay > delay) delay = maxSelfCallDelay;
    }

    function _isProtective(bytes4 selector) internal pure virtual returns (bool);

    /// @dev Whether `selector` repoints the vault's code or its registry; see the floor above.
    function _isUpgrade(bytes4 selector) internal pure virtual returns (bool);

    function _selectorOf(bytes calldata data) internal pure returns (bytes4) {
        return data.length >= 4 ? bytes4(data[:4]) : bytes4(0);
    }
}
