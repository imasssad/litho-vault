// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {LithoVaultBase} from "../core/LithoVaultBase.sol";
import {Call, Proposal} from "../core/LithoVaultTypes.sol";

/// @title SignatureValidator
/// @notice EIP-712 approval digests, signer verification (EOA and EIP-1271 contract signers) and
/// the account's own EIP-1271 interface for multisig nesting (LEP100-15 §17-21).
/// @dev The digest binds chain ID and account address (EIP-712 domain), the proposal ID, the full
/// call list, validity window and configuration epoch, so a signature cannot be replayed on another
/// chain, account, proposal or configuration.
abstract contract SignatureValidator is LithoVaultBase, EIP712, IERC1271 {
    bytes32 public constant CALL_TYPEHASH = keccak256("Call(address target,uint256 value,bytes data)");
    bytes32 public constant APPROVAL_TYPEHASH = keccak256(
        "Approval(uint256 proposalId,Call[] calls,bytes32 metadataHash,uint64 executableAt,uint64 validUntil,uint64 configEpoch)"
        "Call(address target,uint256 value,bytes data)"
    );

    bytes4 internal constant ERC1271_MAGIC = 0x1626ba7e;

    /// @notice Hashes this account has approved through its own quorum (EIP-1271 for nesting).
    mapping(bytes32 hash => bool) public approvedHashes;

    event HashApproved(bytes32 indexed hash, bool approved);

    error InvalidSignature(address signer); // LEP15_INVALID_SIGNATURE
    error UnsortedSignatures(); // LEP15_DUPLICATE_APPROVAL for duplicated signers in a bundle

    function hashCall(Call calldata c) internal pure returns (bytes32) {
        return keccak256(abi.encode(CALL_TYPEHASH, c.target, c.value, keccak256(c.data)));
    }

    /// @notice EIP-712 hash of a call array, as stored in each proposal.
    function hashCalls(Call[] calldata calls) internal pure returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](calls.length);
        for (uint256 i; i < calls.length; ++i) {
            hashes[i] = hashCall(calls[i]);
        }
        return keccak256(abi.encodePacked(hashes));
    }

    /// @notice The digest each signer signs (EIP-712 typed data) to approve a proposal off-chain.
    function approvalDigest(uint256 proposalId) public view returns (bytes32) {
        Proposal storage p = _proposals[proposalId];
        if (p.createdAt == 0) revert ProposalNotFound();
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    APPROVAL_TYPEHASH,
                    proposalId,
                    p.callsHash,
                    p.metadataHash,
                    p.executableAt,
                    p.validUntil,
                    p.configEpoch
                )
            )
        );
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    /// @dev EOA signatures go through OpenZeppelin ECDSA (rejects malleable s and invalid v);
    /// contract signers are checked with EIP-1271 `isValidSignature`.
    function _isValidSignatureOf(address signer, bytes32 digest, bytes calldata signature) internal view returns (bool) {
        return SignatureChecker.isValidSignatureNow(signer, digest, signature);
    }

    /// @notice Approve or withdraw a hash as signed by this account (self-call only).
    function approveHash(bytes32 hash, bool approved) external onlySelf {
        approvedHashes[hash] = approved;
        emit HashApproved(hash, approved);
    }

    /// @inheritdoc IERC1271
    function isValidSignature(bytes32 hash, bytes calldata) external view returns (bytes4) {
        return approvedHashes[hash] ? ERC1271_MAGIC : bytes4(0xffffffff);
    }
}
