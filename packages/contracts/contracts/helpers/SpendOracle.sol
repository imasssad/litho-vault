// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {Call, Spend} from "../core/LithoVaultTypes.sol";
import {AITransactionGuard} from "../guards/AITransactionGuard.sol";
import {FreezeGuard} from "../guards/FreezeGuard.sol";

/// @title SpendOracle
/// @notice Stateless helper, deployed once and shared by every LithoVaultAccount clone (wired
/// through an immutable constructor argument, same as the AI and recovery guards). Moves the
/// ERC-20 spend-decoding and EIP-712 call-hashing logic out of the account's own bytecode, which
/// is otherwise too large to fit under the EIP-170 24,576-byte deployment limit.
/// @dev This is an ordinary contract reached by a plain external call, never a Solidity `library`
/// linked into the account: a linked library's functions compile to DELEGATECALL unconditionally
/// (confirmed empirically — see `10.reentrancy-malicious.test.ts`'s "no DELEGATECALL" check), which
/// would violate the account's core invariant that its bytecode contains none. A `CALL`/`STATICCALL`
/// to this contract shares neither storage nor identity with the caller, so that invariant holds.
/// Every function here is pure, takes the calling account's address explicitly (there is no
/// meaningful `address(this)` to rely on — it would be this contract's own address, not the
/// account's), and holds no state of its own.
/// @dev The account's public `assetLimit` getter: whether the outflow guard weighs an asset
/// after a batch. Read back from the account so the rule above can live here, where there is
/// room for it, rather than in the account's own bytecode.
interface IAssetLimits {
    function assetLimit(address asset) external view returns (uint128 maxPerTx, uint128 maxPerDay);
}

contract SpendOracle {
    bytes4 private constant ERC20_TRANSFER = 0xa9059cbb;
    bytes4 private constant ERC20_TRANSFER_FROM = 0x23b872dd;
    bytes4 private constant ERC20_APPROVE = 0x095ea7b3;
    bytes4 private constant ERC20_INCREASE_ALLOWANCE = 0x39509351;
    bytes32 private constant CALL_TYPEHASH = keccak256("Call(address target,uint256 value,bytes data)");
    /// @dev Mirrors LithoVaultBase's own `MAX_CALLS` (a compile-time constant costs nothing to
    /// duplicate — only an external read would).
    uint256 private constant MAX_CALLS = 64;
    bytes4 private constant FREEZE_SET_CONFIG = FreezeGuard.setConfig.selector;

    /// @dev Same selector as LithoVaultBase's own `InvalidCalls` (identical signature), so a
    /// caller checking `revertedWithCustomError(account, "InvalidCalls")` sees no difference.
    error InvalidCalls();
    error AgentCallNotAccountable(); // LEP15_POLICY_VIOLATION

    /// @notice Checks `propose()`'s call-count bound and target blocklist (guards and
    /// FreezeGuard.setConfig are only reachable through self-calls, never directly), and collects
    /// the total amount per asset the call list moves out of `account` — folded together because
    /// all three already need to walk every call, and a second external call per proposal would
    /// cost more than any one of them alone saves.
    function collectSpends(
        Call[] calldata calls,
        address account,
        address aiGuard,
        address recoveryGuard,
        bool agentProposer
    ) external view returns (Spend[] memory spends) {
        if (calls.length == 0 || calls.length > MAX_CALLS) revert InvalidCalls();
        // Read the freeze guard here rather than in the account: one fewer external-call site in
        // the account's own bytecode, which is the scarce resource (EIP-170), at the same cost.
        address freezeGuard = address(AITransactionGuard(aiGuard).freezeGuard());
        Spend[] memory buffer = new Spend[](calls.length * 2);
        uint256 count;
        for (uint256 i; i < calls.length; ++i) {
            address target = calls[i].target;
            if (target == address(0) || target == aiGuard || target == recoveryGuard) revert InvalidCalls();
            if (target == freezeGuard && _selectorOf(calls[i].data) == FREEZE_SET_CONFIG) {
                revert InvalidCalls();
            }
            if (target == account) continue;
            if (agentProposer) _requireAccountable(calls[i], account);
            if (calls[i].value != 0) count = _addSpend(buffer, count, address(0), calls[i].value);
            uint256 tokenAmount = _tokenSpend(calls[i].data, account);
            if (tokenAmount != 0) count = _addSpend(buffer, count, target, tokenAmount);
        }
        spends = new Spend[](count);
        for (uint256 i; i < count; ++i) {
            spends[i] = buffer[i];
        }
    }

    /// @dev An agent may only make a call the vault can account for.
    ///
    /// An agent's per-asset cap and daily budget are enforced against the spend decoded below,
    /// and that decoder reads four ERC-20 shapes. A call of any other shape declares nothing, so
    /// the cap it should have been measured against is never consulted (Autha R2-02). The
    /// measured-outflow guard would catch the movement afterwards, but it only weighs the assets
    /// on the account-wide limited list, which the humans can drop at any time — leaving a stored
    /// agent cap enforcing nothing (R2-01). An allowance is never accountable at all (R2-03): it
    /// is spent later, by someone else, in a transaction the vault never sees, so no cap and no
    /// daily budget here can bound what leaves.
    ///
    /// So an agent's call must be one of: a plain value transfer (native LITHO is always
    /// measured), a shape this decoder reads, a call to a target this account cannot hold a
    /// balance in, or a call to an asset the outflow guard weighs after the batch, where an
    /// undeclared movement is refused in strict mode.
    ///
    /// The limit this does not close: a call to a third contract — a router — that moves a token
    /// held here. The target is not the token, so the balance test above passes it, and only an
    /// account-wide limit on that token puts it in the measured snapshot. A vault whose agents
    /// call routers must set a limit on every token those agents can reach; `docs/
    /// AGENT_INTEGRATION.md` says so, and this is why.
    ///
    /// Decided when the proposal is made, against the policy in force then. Every change to that
    /// policy — an asset limit, an agent's envelope — bumps the account's configuration epoch,
    /// which makes every pending proposal stale, so the decision cannot be undermined afterwards.
    function _requireAccountable(Call calldata c, address account) private view {
        if (c.data.length == 0) return; // a plain value transfer; native LITHO is always measured
        if (c.data.length >= 4) {
            bytes4 selector = bytes4(c.data[:4]);
            if (selector == ERC20_TRANSFER || selector == ERC20_TRANSFER_FROM) return;
            if (selector != ERC20_APPROVE && selector != ERC20_INCREASE_ALLOWANCE) {
                // Not a contract this account can hold a balance in, so the call cannot move one:
                // an ordinary method on an ordinary contract, which LEP100-15 `agent-target`
                // requires an allowlisted agent to be able to use. A plain address answers with
                // no data, and so does a contract without `balanceOf`.
                (bool ok, bytes memory ret) = c.target.staticcall(abi.encodeWithSelector(0x70a08231, account));
                if (!ok || ret.length < 32) return;
                // It is a token: the outflow guard must weigh it, or nothing checks what leaves.
                (uint128 maxPerTx, uint128 maxPerDay) = IAssetLimits(account).assetLimit(c.target);
                if ((maxPerTx | maxPerDay) != 0) return;
            }
        }
        revert AgentCallNotAccountable();
    }

    function _selectorOf(bytes calldata data) private pure returns (bytes4) {
        return data.length >= 4 ? bytes4(data[:4]) : bytes4(0);
    }

    /// @notice EIP-712 hash of a call array, as stored in each proposal. Must match the account's
    /// own `CALL_TYPEHASH` (duplicated here as a constant, not re-imported, since a library-free
    /// constant costs nothing extra to declare twice — only an external read would cost anything).
    function hashCalls(Call[] calldata calls) external pure returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](calls.length);
        for (uint256 i; i < calls.length; ++i) {
            hashes[i] = _hashCall(calls[i]);
        }
        return keccak256(abi.encodePacked(hashes));
    }

    function _hashCall(Call calldata c) private pure returns (bytes32) {
        return keccak256(abi.encode(CALL_TYPEHASH, c.target, c.value, keccak256(c.data)));
    }

    /// @dev Malformed (short) token calldata counts as the maximum amount, so it can never slip
    /// under a configured limit.
    function _tokenSpend(bytes calldata data, address account) private pure returns (uint256) {
        if (data.length < 4) return 0;
        bytes4 selector = bytes4(data[:4]);
        if (selector == ERC20_TRANSFER || selector == ERC20_APPROVE || selector == ERC20_INCREASE_ALLOWANCE) {
            if (data.length < 68) return type(uint256).max;
            return uint256(bytes32(data[36:68]));
        }
        if (selector == ERC20_TRANSFER_FROM) {
            if (data.length < 100) return type(uint256).max;
            address from = address(uint160(uint256(bytes32(data[4:36]))));
            if (from != account) return 0;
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
