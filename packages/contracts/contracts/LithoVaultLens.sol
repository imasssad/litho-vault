// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {ApprovalStatus, Proposal, ProposalState, ProposalStatus} from "./core/LithoVaultTypes.sol";

interface ILithoVaultRead {
    function proposal(uint256 id) external view returns (Proposal memory);
    function configEpoch() external view returns (uint64);
    function minHumanApprovals() external view returns (uint256);
    function evaluate(uint256 id) external view returns (uint256 humans, uint256 agents, uint8 aiBlock, uint256 required);
}

/// @title LithoVaultLens
/// @notice Stateless read helper for wallets, SDKs and indexers. It derives a proposal's approval
/// status and lifecycle state from the account's own `evaluate` view, which runs the same counting
/// code as execution, so the lens cannot disagree with what `execute` will enforce.
contract LithoVaultLens {
    function approvalStatus(address account, uint256 id) public view returns (ApprovalStatus memory s) {
        ILithoVaultRead vault = ILithoVaultRead(account);
        uint8 aiBlock;
        (s.humanApprovals, s.agentApprovals, aiBlock, s.requiredApprovals) = vault.evaluate(id);
        s.requiredHumanApprovals = vault.minHumanApprovals();
        s.aiBlocked = aiBlock != 0;
        s.thresholdMet = !s.aiBlocked && s.humanApprovals >= s.requiredHumanApprovals
            && s.humanApprovals + s.agentApprovals >= s.requiredApprovals;
    }

    function proposalState(address account, uint256 id) external view returns (ProposalState) {
        Proposal memory p = ILithoVaultRead(account).proposal(id);
        if (p.status == ProposalStatus.NONE) return ProposalState.NONE;
        if (p.status == ProposalStatus.EXECUTED) return ProposalState.EXECUTED;
        if (p.status == ProposalStatus.CANCELLED) return ProposalState.CANCELLED;
        if (p.configEpoch != ILithoVaultRead(account).configEpoch()) return ProposalState.STALE;
        if (p.validUntil != 0 && block.timestamp > p.validUntil) return ProposalState.EXPIRED;
        if (!approvalStatus(account, id).thresholdMet) return ProposalState.PENDING;
        if (block.timestamp < p.executableAt) return ProposalState.QUEUED;
        return ProposalState.READY;
    }
}
