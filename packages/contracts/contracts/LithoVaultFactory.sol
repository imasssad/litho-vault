// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {LithoVaultAccount} from "./LithoVaultAccount.sol";
import {LithoVaultProxy} from "./proxy/LithoVaultProxy.sol";
import {SignerType} from "./core/LithoVaultTypes.sol";

/// @title LithoVaultFactory
/// @notice Permissionless, deterministic factory for Litho Vault accounts (LEP100-15 §63).
/// @dev Each account is an ERC-1967 proxy (LithoVaultProxy) created with CREATE2 and initialized
/// in the same transaction, so nobody can front-run initialization. The address commits to the
/// creator, the chosen salt and the initial signer configuration. The factory has no owner and no
/// rights over the accounts it creates -- in particular it CANNOT upgrade one: that is `onlySelf`
/// on the account, meaning the vault's own signers.
///
/// A vault created here keeps its address for life. Earlier factories deployed EIP-1167 clones,
/// whose implementation sat in immutable bytecode; vaults created by those factories cannot be
/// upgraded at all and are the one closed set that still has to migrate.
contract LithoVaultFactory {
    address public immutable implementation;
    /// @notice Registry a new vault starts pinned to, or address(0) for none. The vault's signers
    /// can repoint or clear it afterwards.
    address public immutable implementationRegistry;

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

    constructor(address implementation_, address implementationRegistry_) {
        if (implementation_.code.length == 0) revert InvalidImplementation();
        implementation = implementation_;
        // slither-disable-next-line missing-zero-check
        implementationRegistry = implementationRegistry_;
    }

    function createAccount(
        address[] calldata signers,
        SignerType[] calldata types,
        uint256 threshold,
        uint256 minHumanApprovals,
        bytes32 salt
    ) external returns (address account) {
        bytes32 effectiveSalt = _effectiveSalt(msg.sender, signers, types, threshold, minHumanApprovals, salt);
        account = Create2.deploy(0, effectiveSalt, _proxyCreationCode());
        isAccount[account] = true;
        emit AccountCreated(account, msg.sender, salt, signers, types, threshold, minHumanApprovals);
        LithoVaultAccount(payable(account)).initialize(
            signers, types, threshold, minHumanApprovals, implementationRegistry
        );
    }

    function predictAddress(
        address creator,
        address[] calldata signers,
        SignerType[] calldata types,
        uint256 threshold,
        uint256 minHumanApprovals,
        bytes32 salt
    ) external view returns (address) {
        return Create2.computeAddress(
            _effectiveSalt(creator, signers, types, threshold, minHumanApprovals, salt),
            keccak256(_proxyCreationCode()),
            address(this)
        );
    }

    /// @dev The proxy's creation code with its constructor argument. A vault's address commits to
    /// this, so it differs from what an EIP-1167 factory produced for the same inputs -- correct,
    /// because it is a different contract, but it means anything that pre-computes a vault address
    /// must do so against THIS factory.
    function _proxyCreationCode() private view returns (bytes memory) {
        return abi.encodePacked(type(LithoVaultProxy).creationCode, abi.encode(implementation));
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
