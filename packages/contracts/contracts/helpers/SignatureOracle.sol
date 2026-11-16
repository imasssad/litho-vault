// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {SignerSignature} from "../core/LithoVaultTypes.sol";

/// @title SignatureOracle
/// @notice Stateless EIP-712 digest construction and signer verification for Litho Vault accounts.
///
/// @dev Shares SpendOracle's reason for existing and its rules. The account is at the EIP-170
/// contract size limit, and adding the upgrade path to it required ~900 bytes it did not have, so
/// this path moved out: EIP-712 domain and digest construction, EOA recovery, EIP-1271 contract
/// signers, and the sorted-signature bundle check.
///
/// Reached by an ordinary external CALL -- never a Solidity `library`, never DELEGATECALL. It holds
/// no state and no authority: it answers questions about bytes a caller hands it and cannot approve
/// anything, change an account, or move a token. An account that called a malicious contract in its
/// place would be told a signature is valid when it is not, which is exactly why this address is
/// `immutable` on the account and fixed at deployment rather than configurable.
///
/// The digest binds chain ID and account address (EIP-712 domain), the proposal ID, the call-list
/// hash, the validity window and the configuration epoch, so a signature cannot be replayed on
/// another chain, account, proposal or configuration. The domain is computed here from the same
/// constants OpenZeppelin's EIP712 used ("LithoVault", version "1") with `verifyingContract` set to
/// the account, so every digest is byte-identical to the ones the previous implementation produced
/// and signatures already held by wallets and the SDK stay valid.
contract SignatureOracle {
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("LithoVault");
    bytes32 private constant VERSION_HASH = keccak256("1");

    bytes32 public constant CALL_TYPEHASH = keccak256("Call(address target,uint256 value,bytes data)");
    bytes32 public constant APPROVAL_TYPEHASH = keccak256(
        "Approval(uint256 proposalId,Call[] calls,bytes32 metadataHash,uint64 executableAt,uint64 validUntil,uint64 configEpoch)"
        "Call(address target,uint256 value,bytes data)"
    );

    /// @dev Same signatures as the account declared before this moved out, so the 4-byte selectors
    /// are unchanged and a caller matching on either error keeps working.
    error InvalidSignature(address signer); // LEP15_INVALID_SIGNATURE
    error UnsortedSignatures(); // LEP15_DUPLICATE_APPROVAL for duplicated signers in a bundle

    /// @notice ERC-5267 domain description for `account`, so a wallet can still discover the
    /// domain it must sign under.
    ///
    /// @dev This used to be `eip712Domain()` on the account itself, inherited from OpenZeppelin's
    /// EIP712. It moved here with the rest of the digest construction when the account ran out of
    /// EIP-170 room, which means A VAULT NO LONGER IMPLEMENTS ERC-5267 DIRECTLY -- a caller reads
    /// it from the account's `signatureOracle()` instead. The values are unchanged, so the domain a
    /// wallet signs under is identical.
    function eip712Domain(address account)
        external
        view
        returns (
            bytes1 fields,
            string memory name,
            string memory version,
            uint256 chainId,
            address verifyingContract,
            bytes32 salt,
            uint256[] memory extensions
        )
    {
        return (hex"0f", "LithoVault", "1", block.chainid, account, bytes32(0), new uint256[](0));
    }

    /// @notice The EIP-712 domain separator for `account` on this chain.
    function domainSeparator(address account) public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, account));
    }

    /// @notice The digest a signer signs to approve a proposal off-chain.
    function approvalDigest(
        address account,
        uint256 proposalId,
        bytes32 callsHash,
        bytes32 metadataHash,
        uint64 executableAt,
        uint64 validUntil,
        uint64 configEpoch
    ) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(APPROVAL_TYPEHASH, proposalId, callsHash, metadataHash, executableAt, validUntil, configEpoch)
        );
        return MessageHashUtils.toTypedDataHash(domainSeparator(account), structHash);
    }

    /// @notice Verify a bundle of signatures over `digest`, reverting on the first problem.
    ///
    /// @dev Signers must be strictly increasing. That is what makes one signer counting twice
    /// impossible, so it is enforced here rather than left to the caller.
    function checkSignatures(bytes32 digest, SignerSignature[] calldata signatures) external view {
        address previous;
        for (uint256 i; i < signatures.length; ++i) {
            address signer = signatures[i].signer;
            if (signer <= previous) revert UnsortedSignatures();
            previous = signer;
            if (!SignatureChecker.isValidSignatureNow(signer, digest, signatures[i].signature)) {
                revert InvalidSignature(signer);
            }
        }
    }

    /// @notice Single-signature check, for callers that verify one at a time.
    function isValidSignatureOf(address signer, bytes32 digest, bytes calldata signature)
        external
        view
        returns (bool)
    {
        return SignatureChecker.isValidSignatureNow(signer, digest, signature);
    }
}
