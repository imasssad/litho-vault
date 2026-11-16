// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

/// @title LithoVaultProxy
/// @notice The vault itself: an ERC-1967 proxy that delegates every call to an implementation
/// address held in STORAGE, so a vault keeps one address for its whole life.
///
/// @dev This replaces the EIP-1167 clone the factory used to deploy. The difference is the whole
/// point of the change: a clone carries its implementation inside immutable runtime bytecode, so a
/// new contract version meant a new vault at a new address, and every integrator, counterparty and
/// published deposit address had to be told. Here the implementation is a storage slot the
/// account's own logic can rewrite, so taking a new version is an ordinary proposal at the vault's
/// threshold and the address never moves.
///
/// The proxy deliberately has NO owner, NO admin, NO ProxyAdmin and no functions of its own. The
/// only code that can change the implementation slot is the implementation itself, reached through
/// `LithoVaultAccount.upgradeTo`, which is `onlySelf` -- meaning a proposal this vault's own
/// signers approved. Nothing outside the signer set can reach it, which keeps the property the
/// original design existed to protect while dropping the part that was merely a side effect of
/// EIP-1167: that the signers could not either.
// slither-disable-next-line locked-ether
contract LithoVaultProxy {
    /// @dev keccak256("eip1967.proxy.implementation") - 1. The standard slot, derived so it cannot
    /// collide with the account's own sequentially-allocated storage.
    bytes32 private constant _IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    event Upgraded(address indexed implementation);

    error InvalidImplementation();

    constructor(address implementation_) {
        if (implementation_.code.length == 0) revert InvalidImplementation();
        assembly {
            sstore(_IMPLEMENTATION_SLOT, implementation_)
        }
        emit Upgraded(implementation_);
    }

    /// @dev Every call, including a plain LITHO transfer with empty calldata, is delegated. There
    /// is no `receive()` on purpose: an empty-calldata transfer lands here and delegates onward, so
    /// the implementation's own `receive()` runs and emits `Deposit`. Defining a `receive()` here
    /// would swallow it instead.
    fallback() external payable {
        assembly {
            let impl := sload(_IMPLEMENTATION_SLOT)
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}
