// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {LithoVaultAccount} from "./LithoVaultAccount.sol";
import {SignerType} from "./core/LithoVaultTypes.sol";

/// @title LithoVaultFactory
/// @notice Permissionless, deterministic factory for Litho Vault accounts (LEP100-15 §63).
/// @dev Each account is an EIP-1167 clone of one audited implementation, created with CREATE2 and
/// initialized in the same transaction, so nobody can front-run initialization. The address
/// commits to the creator, the chosen salt and the initial signer configuration. The factory has
/// no owner and no rights over the accounts it creates.
contract LithoVaultFactory {
    address public immutable implementation;
    mapping(address account => bool) public isAccount;

    event AccountCreated(
        address indexed account,
        address indexed creator,
        bytes32 indexed salt,
        address[] signers,
        SignerType[] signerTypes,
        uint256 threshold,
        uint256 minHumanApprovals
    );

    error InvalidImplementation();

    constructor(address implementation_) {
        if (implementation_.code.length == 0) revert InvalidImplementation();
        implementation = implementation_;
    }

    function createAccount(
        address[] calldata signers,
        SignerType[] calldata types,
        uint256 threshold,
        uint256 minHumanApprovals,
        bytes32 salt
    ) external returns (address account) {
        bytes32 effectiveSalt = _effectiveSalt(msg.sender, signers, types, threshold, minHumanApprovals, salt);
        account = Clones.cloneDeterministic(implementation, effectiveSalt);
        isAccount[account] = true;
        emit AccountCreated(account, msg.sender, salt, signers, types, threshold, minHumanApprovals);
        LithoVaultAccount(payable(account)).initialize(signers, types, threshold, minHumanApprovals);
    }

    function predictAddress(
        address creator,
        address[] calldata signers,
        SignerType[] calldata types,
        uint256 threshold,
        uint256 minHumanApprovals,
        bytes32 salt
    ) external view returns (address) {
        return Clones.predictDeterministicAddress(
            implementation, _effectiveSalt(creator, signers, types, threshold, minHumanApprovals, salt)
        );
    }

    function _effectiveSalt(
        address creator,
        address[] calldata signers,
        SignerType[] calldata types,
        uint256 threshold,
        uint256 minHumanApprovals,
        bytes32 salt
    ) private pure returns (bytes32) {
        return keccak256(abi.encode(creator, salt, keccak256(abi.encode(signers, types, threshold, minHumanApprovals))));
    }
}
