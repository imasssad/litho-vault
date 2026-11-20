// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IERC1155Receiver} from "@openzeppelin/contracts/token/ERC1155/IERC1155Receiver.sol";

import {LithoVaultBase} from "./core/LithoVaultBase.sol";
import {
    AgentPermission,
    AIConfig,
    OutflowSnapshot,
    Call,
    FreezeConfig,
    Proposal,
    ProposalStatus,
    RecoveryConfig,
    SignerSignature,
    SignerType,
    Spend
} from "./core/LithoVaultTypes.sol";
import {AITransactionGuard} from "./guards/AITransactionGuard.sol";
import {FreezeGuard} from "./guards/FreezeGuard.sol";
import {RecoveryGuard} from "./guards/RecoveryGuard.sol";
import {SpendOracle} from "./helpers/SpendOracle.sol";
import {SignatureOracle} from "./helpers/SignatureOracle.sol";
import {AgentGuard} from "./modules/AgentGuard.sol";
import {BudgetGuard} from "./modules/BudgetGuard.sol";
import {SignatureValidator} from "./modules/SignatureValidator.sol";
import {TimelockGuard} from "./modules/TimelockGuard.sol";
import {IVaultImplementationRegistry} from "./interfaces/IVaultImplementationRegistry.sol";

/// @title LithoVaultAccount
/// @notice LEP100-15 multisignature smart account for Lithosphere (EVM profile).
/// @dev Deployed behind an ERC-1967 proxy (LithoVaultProxy) by LithoVaultFactory, so a vault
/// keeps ONE ADDRESS for its whole life and takes a new contract version in place. The
/// implementation is repointed only by `upgradeTo`, which is `onlySelf`: a proposal at this
/// vault's own threshold, delayed by the timelock, voiding every pending proposal. No owner, no
/// admin and no key outside the signer set can reach it.
///
/// Proposals can only CALL; this contract contains no DELEGATECALL, CALLCODE or SELFDESTRUCT (the
/// proxy's delegatecall is the proxy's, and its target is only ever changed by the rule above).
/// Every configuration change is a self-call that must pass the same proposal, approval, timelock
/// and execution lifecycle as a payment.
contract LithoVaultAccount is
    SignatureValidator,
    TimelockGuard,
    BudgetGuard,
    AgentGuard,
    IERC721Receiver,
    IERC1155Receiver
{
    string internal constant STANDARD = "LEP100-15";
    uint32 internal constant STANDARD_VERSION = 1;

    /// @notice Shared guard contracts. Their per-account settings are written only by self-calls.
    AITransactionGuard public immutable aiGuard;
    RecoveryGuard public immutable recoveryGuard;
    /// @notice Stateless spend-decoding/call-hashing helper, shared by every clone and reached by
    /// an ordinary external call (never a Solidity `library`, never DELEGATECALL — see its own
    /// doc comment). Exists only because the account's own bytecode cannot fit this logic and
    /// still stay under the EIP-170 deployment limit.
    SpendOracle public immutable spendOracle;

    /// @notice Registry consulted before accepting a new implementation, or address(0) to accept
    /// any. Set by the factory at creation and changeable only by this vault's own signers.
    address public implementationRegistry;

    error AIAssessmentRequired(); // LEP15_AI_REQUIRED / LEP15_AI_ASSESSMENT_EXPIRED
    error AIRiskTooHigh(); // LEP15_AI_RISK_EXCEEDED
    error AccountFrozen(); // LEP15_FROZEN: emergency freeze, only configuration changes run
    error InvalidRecoveryConfig();
    error InvalidImplementation();
    error UnknownImplementation(); // the registry this vault trusts has not published it

    event Upgraded(address indexed implementation);
    event ImplementationRegistryChanged(address registry);

    /// @dev Locks the implementation contract; clones are initialized by the factory. Clones share
    /// the implementation's code, so they share these immutable guard addresses.
    constructor(
        AITransactionGuard aiGuard_,
        RecoveryGuard recoveryGuard_,
        SpendOracle spendOracle_,
        SignatureOracle signatureOracle_
    ) SignatureValidator(signatureOracle_) {
        if (
            address(aiGuard_).code.length == 0 || address(recoveryGuard_).code.length == 0
                || address(spendOracle_).code.length == 0
        ) revert NotAuthorized();
        aiGuard = aiGuard_;
        recoveryGuard = recoveryGuard_;
        spendOracle = spendOracle_;
        _initialized = true;
    }

    function initialize(
        address[] calldata signers,
        SignerType[] calldata types,
        uint256 threshold_,
        uint256 minHumanApprovals_,
        address implementationRegistry_
    ) external {
        if (_initialized) revert AlreadyInitialized();
        _initialized = true;
        // slither-disable-next-line missing-zero-check
        implementationRegistry = implementationRegistry_;
        if (signers.length == 0 || signers.length != types.length) revert InvalidThreshold();
        for (uint256 i; i < signers.length; ++i) {
            _addSigner(signers[i], types[i]);
        }
        threshold = threshold_;
        minHumanApprovals = minHumanApprovals_;
        configEpoch = 1;
        _checkInvariants();
        emit AccountInitialized(signers, types, threshold_, minHumanApprovals_);
    }

    receive() external payable {
        emit Deposit(msg.sender, msg.value);
    }

    // =============================================================================================
    // Proposal lifecycle
    // =============================================================================================

    /// @notice Create a proposal: an atomic batch of calls. The proposer's approval is added.
    /// @param validAfter earliest execution time (0 = as soon as the timelock allows).
    /// @param validUntil latest execution time (0 = no expiry).
    function propose(Call[] calldata calls, uint64 validAfter, uint64 validUntil, bytes32 metadataHash)
        external
        nonReentrant
        returns (uint256 id)
    {
        SignerType proposerType = signerType[msg.sender];
        bool isAgent = proposerType == SignerType.AGENT;
        if (!_isHuman(proposerType)) {
            if (!isAgent || !_agentActive(msg.sender) || !_agentPermission[msg.sender].canPropose) {
                revert NotAuthorized();
            }
        }
        // The call-count bound, the shared-guard target blocklist and the FreezeGuard.setConfig
        // check are all enforced inside SpendOracle.collectSpends (folded into the same external
        // call as the spend count below, since all three already need to walk every call).
        _checkTargets(calls);
        // collectSpends also enforces the per-transaction asset limits against the spends it just
        // built (TxLimitExceeded): one walk, and ~150 bytes this contract does not have (EIP-170).
        Spend[] memory spends =
            spendOracle.collectSpends(calls, address(this), address(aiGuard), address(recoveryGuard), isAgent ? msg.sender : address(0));

        uint64 earliest = uint64(block.timestamp) + delayFor(calls);
        uint64 executableAt = validAfter > earliest ? validAfter : earliest;
        if (validUntil != 0 && validUntil < executableAt) revert InvalidValidity();

        id = ++proposalCount;
        Proposal storage p = _proposals[id];
        p.proposer = msg.sender;
        p.status = ProposalStatus.PENDING;
        p.configEpoch = configEpoch;
        p.createdAt = uint64(block.timestamp);
        p.executableAt = executableAt;
        p.validUntil = validUntil;
        p.callsHash = spendOracle.hashCalls(calls);
        p.metadataHash = metadataHash;

        Call[] storage storedCalls = _proposalCalls[id];
        for (uint256 i; i < calls.length; ++i) {
            Call storage c = storedCalls.push();
            c.target = calls[i].target;
            c.value = calls[i].value;
            c.data = calls[i].data;
        }
        Spend[] storage storedSpends = _proposalSpends[id];
        for (uint256 i; i < spends.length; ++i) {
            storedSpends.push(spends[i]);
        }

        emit ProposalCreated(id, msg.sender, p.callsHash, executableAt, validUntil, metadataHash, p.configEpoch);

        if (isAgent) {
            _checkAgentEnvelope(msg.sender, id);
            if (_agentPermission[msg.sender].canApprove) _recordApproval(id, msg.sender);
        } else {
            _recordApproval(id, msg.sender);
        }
    }

    function approve(uint256 id) external nonReentrant {
        _requireOpen(id);
        _approveAs(id, msg.sender);
        approvalRevoked[id][msg.sender] = false;
    }

    /// @notice Record approvals signed off-chain (EIP-712). Anyone may submit them.
    /// @dev Signatures must be sorted by strictly increasing signer address. Signers who already
    /// approved, or who revoked their approval of this proposal, are skipped.
    function approveWithSignatures(uint256 id, SignerSignature[] calldata signatures) external nonReentrant {
        _approveWithSignatures(id, signatures);
    }

    function revoke(uint256 id) external nonReentrant {
        Proposal storage p = _proposals[id];
        if (p.status == ProposalStatus.NONE) revert ProposalNotFound();
        if (p.status != ProposalStatus.PENDING) revert NotPending();
        if (!isApproved[id][msg.sender]) revert NotApproved();
        isApproved[id][msg.sender] = false;
        approvalRevoked[id][msg.sender] = true;
        emit ApprovalRevoked(id, msg.sender);
    }

    /// @notice Cancel a pending proposal. The proposer may cancel their own proposal directly;
    /// any proposal can be cancelled by the account itself through an approved self-call.
    function cancel(uint256 id) external {
        Proposal storage p = _proposals[id];
        if (p.status == ProposalStatus.NONE) revert ProposalNotFound();
        if (p.status != ProposalStatus.PENDING) revert NotPending();
        if (msg.sender != address(this)) {
            _requireNotEntered();
            if (msg.sender != p.proposer) revert NotAuthorized();
        }
        p.status = ProposalStatus.CANCELLED;
        emit ProposalCancelled(id, msg.sender);
    }

    /// @notice Execute a ready proposal.
    ///
    /// @dev THE EXECUTION TRIGGER IS PERMISSIONLESS BY POLICY (Autha LVT-09). What execution
    /// needs is the quorum's recorded approvals, the timelock and the gates — all checked in
    /// `_execute` — not any property of the caller. This function still refuses non-signers,
    /// but that is a convenience against mistaken calls, NOT a control: approval signatures are
    /// served publicly by the indexer and are not bound to any caller, so anyone holding one —
    /// an outsider, or an agent whose owners set `canExecute` false — can trigger the same
    /// execution through `executeWithSignatures` by replaying it. An earlier revision claimed a
    /// non-empty bundle "authenticates the relayer"; it does not, and the claim is withdrawn.
    /// What the permissionless trigger CANNOT do: add approvals, change the calls, or skip the
    /// timelock, the quorum, the AI gate or the freeze. What it CAN do: choose WHEN a fully
    /// approved, matured proposal runs. A signer who no longer wants a matured proposal to run
    /// must cancel or revoke BEFORE it matures, not race the trigger.
    function execute(uint256 id) external nonReentrant returns (bytes[] memory results) {
        SignerType t = signerType[msg.sender];
        if (!_isHuman(t)) {
            if (t != SignerType.AGENT || !_agentActive(msg.sender) || !_agentPermission[msg.sender].canExecute) {
                revert NotAuthorized();
            }
        }
        return _execute(id);
    }

    /// @notice Record off-chain approvals and execute in one transaction (relayer friendly).
    /// @dev Callable by anyone, including with an empty bundle: see `execute` — the trigger is
    /// permissionless by policy, and a bundle check would only pretend otherwise.
    function executeWithSignatures(uint256 id, SignerSignature[] calldata signatures)
        external
        nonReentrant
        returns (bytes[] memory results)
    {
        _approveWithSignatures(id, signatures);
        return _execute(id);
    }

    // =============================================================================================
    // Signer administration (self-call only)
    // =============================================================================================

    function addSigner(address signer, SignerType t, uint256 newThreshold) external onlySelf {
        _addSigner(signer, t);
        _setThreshold(newThreshold);
        _afterConfigChange();
    }

    function removeSigner(address signer, uint256 newThreshold) external onlySelf {
        _removeSigner(signer);
        _setThreshold(newThreshold);
        _afterConfigChange();
    }

    function replaceSigner(address oldSigner, address newSigner) external onlySelf {
        _replaceSigner(oldSigner, newSigner);
        _afterConfigChange();
    }

    function changeThreshold(uint256 newThreshold) external onlySelf {
        _setThreshold(newThreshold);
        _afterConfigChange();
    }

    function setMinHumanApprovals(uint256 value) external onlySelf {
        minHumanApprovals = value;
        emit MinHumanApprovalsChanged(value);
        _afterConfigChange();
    }

    // =============================================================================================
    // Guard configuration (self-call only; stored in the shared guard contracts)
    // =============================================================================================

    function setAIConfig(AIConfig calldata config) external onlySelf {
        _bumpEpoch();
        aiGuard.setConfig(config);
    }

    function configureRecovery(RecoveryConfig calldata config) external onlySelf {
        _bumpEpoch();
        recoveryGuard.setConfig(config);
        _checkInvariants();
    }

    function cancelRecovery(uint256 requestId) external onlySelf {
        recoveryGuard.cancelRequest(requestId);
    }

    /// @notice Set this account's emergency-freeze configuration (shared FreezeGuard). A direct
    /// proposal call to FreezeGuard.setConfig is refused (see `propose`): only this self-call gets
    /// the account's own administrative delay and epoch bump, same as any other configuration
    /// change. Lifting an active freeze (FreezeGuard.lift) is unaffected — it is not itself a
    /// configuration change that could make any approval stale, so it is still reachable directly.
    function configureFreeze(FreezeConfig calldata config) external onlySelf {
        _bumpEpoch();
        _freeze().setConfig(config);
    }

    function _freeze() private view returns (FreezeGuard) {
        return aiGuard.freezeGuard();
    }

    /// @notice Called by the RecoveryGuard to replace a KEY or CONTRACT signer after a guardian
    /// quorum and delay.
    function applyRecovery(address oldSigner, address newSigner) external nonReentrant {
        if (msg.sender != address(recoveryGuard)) revert NotAuthorized();
        if (!_isHuman(signerType[oldSigner])) revert InvalidSigner(oldSigner);
        _replaceSigner(oldSigner, newSigner);
        _afterConfigChange();
    }

    // =============================================================================================
    // Views
    // =============================================================================================

    function standard() external pure returns (string memory) {
        return STANDARD;
    }

    function standardVersion() external pure returns (uint32) {
        return STANDARD_VERSION;
    }

    function getSigners() external view returns (address[] memory signers, SignerType[] memory types) {
        signers = _signers;
        types = new SignerType[](signers.length);
        for (uint256 i; i < signers.length; ++i) {
            types[i] = signerType[signers[i]];
        }
    }

    function signerCounts() external view returns (uint256 humans, uint256 agents, uint256 guardians) {
        return (_humanCount, _agentCount, _guardianCount);
    }

    function proposal(uint256 id) external view returns (Proposal memory) {
        return _proposals[id];
    }

    function proposalCalls(uint256 id) external view returns (Call[] memory) {
        return _proposalCalls[id];
    }

    /// @notice Amount per asset the proposal moves out of the account (policy and budget input).
    function proposalSpends(uint256 id) external view returns (Spend[] memory) {
        return _proposalSpends[id];
    }

    /// @notice The live approval evaluation used by `execute`, for off-chain readers and
    /// LithoVaultLens: approvals that count now, the AI gate result and the requirement.
    /// @return humans human approvals from current signers
    /// @return agents agent approvals that count now
    /// @return aiBlock 0 = not blocked, 1 = AI assessment missing or expired, 2 = AI risk too high,
    /// 3 = the account is frozen and the proposal calls out of it
    /// @return required approvals required (threshold, possibly raised by AI escalation)
    function evaluate(uint256 id) external view returns (uint256 humans, uint256 agents, uint8 aiBlock, uint256 required) {
        (humans, agents,, aiBlock, required) = _evaluate(id);
    }

    // =============================================================================================
    // Token receivers and interface detection
    // =============================================================================================

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(IERC165).interfaceId || interfaceId == type(IERC721Receiver).interfaceId
            || interfaceId == type(IERC1155Receiver).interfaceId || interfaceId == type(IERC1271).interfaceId;
    }

    // =============================================================================================
    // Internals
    // =============================================================================================

    function _execute(uint256 id) internal returns (bytes[] memory results) {
        Proposal storage p = _requireOpen(id);
        if (block.timestamp < p.executableAt) revert TimelockActive(p.executableAt);

        (uint256 humans, uint256 agents, address[] memory countedAgents, uint8 aiBlock, uint256 required) =
            _evaluate(id);
        if (aiBlock == 1) revert AIAssessmentRequired();
        if (aiBlock == 2) revert AIRiskTooHigh();
        if (aiBlock == 3) revert AccountFrozen();
        if (humans < minHumanApprovals || humans + agents < required) revert NotReady();

        // Balances of limited tokens before the calls, to catch outflows calldata does not declare.
        OutflowSnapshot memory snapshot = _snapshotLimitedAssets();

        // Effects before interactions: the proposal is consumed and agent budgets are charged
        // before any external call. A failing call or budget check reverts all of it.
        p.status = ProposalStatus.EXECUTED;
        for (uint256 i; i < agents; ++i) {
            _consumeAgentBudget(countedAgents[i], id);
        }

        Call[] storage calls = _proposalCalls[id];
        results = new bytes[](calls.length);
        bool outgoing;
        for (uint256 i; i < calls.length; ++i) {
            address target = calls[i].target;
            if (target != address(this)) outgoing = true;
            (bool ok, bytes memory ret) = target.call{value: calls[i].value}(calls[i].data);
            if (!ok) revert CallFailed(i, ret);
            results[i] = ret;
        }
        // Charge the account's budgets with declared and measured outflows; for agent-approved
        // executions, refuse any limited-token outflow the calldata did not declare. A batch of
        // nothing but self-calls moved no funds, so there is nothing to charge and nothing to
        // measure — and skipping it is what keeps an unreadable token from freezing the account
        // out of its own configuration (see BudgetGuard).
        if (outgoing) _chargeSpends(_proposalSpends[id], snapshot, agents != 0);
        emit ProposalExecuted(id, msg.sender);
    }

    function _approveWithSignatures(uint256 id, SignerSignature[] calldata signatures) internal {
        _requireOpen(id);
        _checkSignatures(approvalDigest(id), signatures);
        for (uint256 i; i < signatures.length; ++i) {
            address signer = signatures[i].signer;
            if (isApproved[id][signer] || approvalRevoked[id][signer]) continue;
            _approveAs(id, signer);
        }
    }

    /// @dev Caller must have checked that the proposal is open.
    function _approveAs(uint256 id, address signer) internal {
        SignerType t = signerType[signer];
        if (t == SignerType.AGENT) {
            if (!_agentActive(signer) || !_agentPermission[signer].canApprove) revert AgentNotAuthorized(signer);
            _checkAgentEnvelope(signer, id);
        } else if (!_isHuman(t)) {
            revert NotAuthorized();
        }
        if (isApproved[id][signer]) revert AlreadyApproved();
        _recordApproval(id, signer);
    }

    function _recordApproval(uint256 id, address signer) internal {
        isApproved[id][signer] = true;
        emit ApprovalAdded(id, signer);
    }

    /// @dev Counts approvals live from the current signer set, so removed signers, revoked or
    /// expired agents, and agents without human cosigners or budget never count. Then applies the
    /// AI gate: the requirement is the threshold, raised (never lowered) by AI escalation. A raised
    /// requirement must be met by humans: agent approvals never make up for an AI risk escalation.
    /// `aiBlock`: 0 = not blocked, 1 = assessment missing or expired, 2 = risk too high,
    /// 3 = frozen (the AI guard consults the FreezeGuard, see AITransactionGuard.gate).
    function _evaluate(uint256 id)
        internal
        view
        returns (uint256 humans, uint256 agents, address[] memory counted, uint8 aiBlock, uint256 required)
    {
        uint256 n = _signers.length;
        for (uint256 i; i < n; ++i) {
            address s = _signers[i];
            if (isApproved[id][s] && _isHuman(signerType[s])) ++humans;
        }
        uint256 escalated;
        bool assessed;
        (aiBlock, escalated, assessed) = aiGuard.gate(address(this), id, humans == _humanCount);
        required = threshold;
        counted = new address[](n);
        if (escalated > required) {
            required = escalated > _humanCount ? _humanCount : escalated;
            return (humans, 0, counted, aiBlock, required);
        }
        for (uint256 i; i < n; ++i) {
            address s = _signers[i];
            if (signerType[s] == SignerType.AGENT && isApproved[id][s] && _agentApprovalCounts(s, id, humans, assessed)) {
                counted[agents++] = s;
            }
        }
    }

    function _agentApprovalCounts(address agent, uint256 id, uint256 humans, bool assessed) internal view returns (bool) {
        AgentPermission storage perm = _agentPermission[agent];
        if (!_agentActive(agent) || !perm.canApprove) return false;
        if (humans < perm.minHumanCosigners) return false;
        if (perm.requireAIAssessment && !assessed) return false;
        return _agentBudgetAvailable(agent, id);
    }

    function _setThreshold(uint256 newThreshold) private {
        threshold = newThreshold;
        emit ThresholdChanged(newThreshold);
    }

    function _afterConfigChange() private {
        _bumpEpoch();
        _checkInvariants();
    }

    /// @dev Also keeps an enabled recovery quorum reachable when guardians are removed.
    function _checkInvariants() internal view override {
        super._checkInvariants();
        RecoveryConfig memory recovery = recoveryGuard.configOf(address(this));
        if (recovery.enabled && recovery.threshold > _guardianCount) revert InvalidRecoveryConfig();
    }

    /// @dev Emergency actions that only reduce what the account can do run without a timelock.
    // =============================================================================================
    // Upgrades (the vault's address never changes)
    // =============================================================================================

    /// @dev keccak256("eip1967.proxy.implementation") - 1, matching LithoVaultProxy.
    bytes32 private constant _IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    // There is deliberately no `implementation()` view: the ERC-1967 slot IS the public
    // interface (eth_getStorageAt, the SDK's proxyImplementation, explorers all read it), and the
    // ~40 bytes the getter cost were needed for the LVT-01 approval-door check. EIP-170 budgeting:
    // every byte here is spent twice before it is spent once.

    /// @notice Take a new contract version. The vault's address does not change.
    ///
    /// @dev `onlySelf` carries the whole authorisation model: this can only arrive as a proposal
    /// that met this vault's threshold and minimum human approvals, waited out
    /// `selfCallDelay[upgradeTo]` (or `defaultDelay`), and was visible on the review screen the
    /// whole time. There is no admin path and no privileged key.
    ///
    /// Refused while the vault is frozen. A freeze otherwise stops only calls that leave the
    /// account, which would have let a quorum swap the implementation during an emergency and so
    /// skip the freeze-lift delay entirely. The emergency brake has to hold the most powerful
    /// action in the contract, so the order is: lift the freeze, wait its delay, then upgrade.
    ///
    /// Every pending proposal is voided by `_bumpEpoch()`: they were reviewed against different
    /// code, so re-approval under the new version is required rather than optional.
    function upgradeTo(address newImplementation) external onlySelf {
        if (newImplementation.code.length == 0) revert InvalidImplementation();
        _requireNotFrozen();

        address registry = implementationRegistry;
        if (registry != address(0) && !IVaultImplementationRegistry(registry).isPublishedImplementation(newImplementation))
        {
            revert UnknownImplementation();
        }

        assembly {
            sstore(_IMPLEMENTATION_SLOT, newImplementation)
        }
        _bumpEpoch();
        emit Upgraded(newImplementation);
    }

    function _requireNotFrozen() private view {
        if (aiGuard.freezeGuard().isFrozen(address(this))) revert AccountFrozen();
    }

    /// @notice Choose which registry, if any, this vault will accept implementations from.
    ///
    /// @dev address(0) accepts any implementation the signers approve, which is Safe's model. This
    /// exists so the registry is a rail the vault opts into rather than a gate held over it: no
    /// party outside the signer set can pin this vault to a list, and none can stop it leaving one.
    function setImplementationRegistry(address registry) external onlySelf {
        // slither-disable-next-line missing-zero-check
        implementationRegistry = registry;
        _bumpEpoch();
        emit ImplementationRegistryChanged(registry);
    }

    function _isProtective(bytes4 selector) internal pure override returns (bool) {
        return selector == this.cancel.selector || selector == this.cancelRecovery.selector
            || selector == this.revokeAgent.selector;
    }

    function _isUpgrade(bytes4 selector) internal pure override returns (bool) {
        return selector == this.upgradeTo.selector || selector == this.setImplementationRegistry.selector;
    }

    function _onSignerRemoved(address signer, SignerType t) internal override {
        if (t == SignerType.AGENT) _clearAgent(signer);
    }
}
