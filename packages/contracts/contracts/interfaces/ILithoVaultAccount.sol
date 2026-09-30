// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {Call, Proposal, SignerType} from "../core/LithoVaultTypes.sol";

/// @notice The account surface the shared guard contracts read from and call into.
interface ILithoVaultAccount {
    function signerType(address signer) external view returns (SignerType);
    function configEpoch() external view returns (uint64);
    function getSigners() external view returns (address[] memory signers, SignerType[] memory types);
    function proposal(uint256 id) external view returns (Proposal memory);
    function proposalCalls(uint256 id) external view returns (Call[] memory);
    function applyRecovery(address oldSigner, address newSigner) external;
}
