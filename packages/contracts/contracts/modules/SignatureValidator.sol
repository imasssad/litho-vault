// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {LithoVaultBase} from "../core/LithoVaultBase.sol";
import {SignatureOracle} from "../helpers/SignatureOracle.sol";
import {Proposal, SignerSignature} from "../core/LithoVaultTypes.sol";

/// @title SignatureValidator
/// @notice EIP-712 approval digests, signer verification (EOA and EIP-1271 contract signers) and
/// the account's own EIP-1271 interface for multisig nesting (LEP100-15 §17-21).
///
/// @dev The digest binds chain ID and account address (EIP-712 domain), the proposal ID, the full
/// call list, validity window and configuration epoch, so a signature cannot be replayed on another
/// chain, account, proposal or configuration.
///
/// The construction and checking of those digests lives in SignatureOracle, reached by an external
/// CALL. The account is at the EIP-170 size limit and the upgrade path needed the room; the digests
/// are byte-identical to the ones OpenZeppelin's EIP712 produced here before, so signatures already
/// issued stay valid. What remains in the account is what must: the per-proposal state, and the
/// hashes this account has approved through its own quorum.
abstract contract SignatureValidator is LithoVaultBase, IERC1271 {
    /// @notice Stateless digest/verification helper, fixed at deployment. Immutable on purpose: a
    /// configurable verifier would let a quorum point the account at a contract that says every
    /// signature is valid, which is the one substitution that would break approval entirely.
    SignatureOracle public immutable signatureOracle;

    bytes4 internal constant ERC1271_MAGIC = 0x1626ba7e;

    /// @notice Hashes this account has approved through its own quorum (EIP-1271 for nesting).
    mapping(bytes32 hash => bool) public approvedHashes;

    event HashApproved(bytes32 indexed hash, bool approved);

    /// @dev Declared here although SignatureOracle is what reverts with them. The oracle's own
    /// declarations have identical signatures, so the 4-byte selectors match and the revert that
    /// bubbles up through the account decodes against the account's ABI exactly as before this
    /// path moved out. Keeping them on the account is what makes that true for the SDK, the apps
    /// and the tests, and declaring an error adds nothing to the runtime bytecode.
    error InvalidSignature(address signer); // LEP15_INVALID_SIGNATURE
    error UnsortedSignatures(); // LEP15_DUPLICATE_APPROVAL for duplicated signers in a bundle

    constructor(SignatureOracle signatureOracle_) {
        if (address(signatureOracle_).code.length == 0) revert NotAuthorized();
        signatureOracle = signatureOracle_;
    }

    /// @notice The digest each signer signs (EIP-712 typed data) to approve a proposal off-chain.
    function approvalDigest(uint256 proposalId) public view returns (bytes32) {
        Proposal storage p = _proposals[proposalId];
        if (p.createdAt == 0) revert ProposalNotFound();
        return signatureOracle.approvalDigest(
            address(this), proposalId, p.callsHash, p.metadataHash, p.executableAt, p.validUntil, p.configEpoch
        );
    }

    /// @dev Reverts with InvalidSignature(signer) or UnsortedSignatures() from the oracle. Those
    /// errors keep the signatures they had when they were declared here, so their selectors -- and
    /// anything matching on them -- are unchanged.
    function _checkSignatures(bytes32 digest, SignerSignature[] calldata signatures) internal view {
        signatureOracle.checkSignatures(digest, signatures);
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
