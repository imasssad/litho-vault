// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

/// @title VaultImplementationRegistry
/// @notice The list of implementations this project has published, so a vault can refuse to be
/// pointed at code nobody published.
///
/// @dev This is the one component in the system where a party outside a vault holds any influence,
/// and it is written to be as small as that influence can be made:
///
/// - APPEND-ONLY. There is no function that removes or replaces an entry, by anyone. Once an
///   implementation is published, every vault pinned to this registry can always upgrade to it.
/// - It CANNOT upgrade anything. It answers one question and holds no authority over any vault.
/// - It CANNOT stop a vault staying exactly as it is.
/// - It CANNOT reach funds.
///
/// So the publisher decides which implementations are *offerable*, never which a vault takes: that
/// is the vault's own threshold plus its timelock. And a vault is not forced to trust this
/// registry at all -- `LithoVaultAccount.setImplementationRegistry` lets a vault's signers point at
/// a different registry or clear it entirely and accept any implementation, which is Safe's model.
/// The registry is a rail a vault opts into, not a gate someone else holds over it.
contract VaultImplementationRegistry {
    /// @notice Who may append to the list. Immutable: it cannot be transferred, so the trust
    /// assumption a vault takes on when it pins itself here cannot change under it afterwards.
    address public immutable publisher;

    mapping(address implementation => bool) public isPublishedImplementation;
    address[] private _published;

    event ImplementationPublished(address indexed implementation, string version);

    error NotPublisher();
    error AlreadyPublished();
    error NotAContract();
    error InvalidPublisher();

    constructor(address publisher_) {
        if (publisher_ == address(0)) revert InvalidPublisher();
        publisher = publisher_;
    }

    /// @notice Append an implementation. Deliberately has no counterpart that removes one.
    function publish(address implementation, string calldata version) external {
        if (msg.sender != publisher) revert NotPublisher();
        if (implementation.code.length == 0) revert NotAContract();
        if (isPublishedImplementation[implementation]) revert AlreadyPublished();
        isPublishedImplementation[implementation] = true;
        _published.push(implementation);
        emit ImplementationPublished(implementation, version);
    }

    function published() external view returns (address[] memory) {
        return _published;
    }

    function publishedCount() external view returns (uint256) {
        return _published.length;
    }
}
