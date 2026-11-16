// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

/// @notice The single question an account asks a registry before accepting an implementation.
interface IVaultImplementationRegistry {
    function isPublishedImplementation(address implementation) external view returns (bool);
}
