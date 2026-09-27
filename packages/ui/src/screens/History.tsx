import { useState } from "react";
import { useHistory } from "@litho-vault/app-core";
import { describeEvent, type VaultSnapshot } from "@litho-vault/sdk";
import { Card, Empty, ErrorText, Loading, Select, TxLink } from "../components/common";
import { Link } from "../router";

const GROUPS: Record<string, string[] | null> = {
  all: null,
  proposals: ["ProposalCreated", "ApprovalAdded", "ApprovalRevoked", "ProposalExecuted", "ProposalCancelled"],
  signers: ["SignerAdded", "SignerRemoved", "SignerReplaced", "ThresholdChanged", "MinHumanApprovalsChanged"],
  policy: ["DefaultDelaySet", "SelfCallDelaySet", "AssetLimitSet", "TargetAllowlistEnabled", "TargetAllowedSet", "TargetDeniedSet", "ConfigurationChanged"],
  recovery: ["RecoveryConfigured", "RecoveryProposed", "RecoveryApproved", "RecoveryCancelled", "RecoveryExecuted"],
  agents: ["AgentPermissionSet", "AgentTargetSet", "AgentSelectorSet", "AgentAssetLimitSet", "AgentRevoked", "AgentActivity", "AIConfigSet", "AIAssessmentRecorded"],
  funds: ["Deposit", "ProposalExecuted"],
};

export function History({ snapshot }: { snapshot: VaultSnapshot }) {
  const history = useHistory(snapshot.address, snapshot);
  const [group, setGroup] = useState("all");
  const names = GROUPS[group];
  const events = (history.data ?? []).filter((e) => !names || names.includes(e.name));
  return (
    <Card
      title="History"
      actions={<Select value={group} options={Object.keys(GROUPS).map((g) => ({ value: g, label: g[0]!.toUpperCase() + g.slice(1) }))} onChange={setGroup} />}
    >
      <p className="field-hint">Read from the chain (or the indexer when configured). Balances, approvals and readiness are always read from the vault itself.</p>
      {history.loading && !history.data && <Loading what="Reading events" />}
      <ErrorText error={history.error} />
      {history.data && events.length === 0 && <Empty>No events.</Empty>}
      {events.length > 0 && (
        <table className="table" data-testid="history-table">
          <thead>
            <tr>
              <th>Block</th>
              <th>Event</th>
              <th>Transaction</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => (
              <tr key={`${e.transactionHash}-${e.logIndex}`}>
                <td className="muted">{e.blockNumber}</td>
                <td>
                  {describeEvent(e)}
                  {e.proposalId !== null && e.source === "vault" && (
                    <>
                      {" "}
                      <Link to={`/v/${snapshot.address}/proposals/${e.proposalId}`}>open</Link>
                    </>
                  )}
                </td>
                <td>
                  <TxLink hash={e.transactionHash} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
