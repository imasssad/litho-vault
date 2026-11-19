import { useOpenProposals } from "@litho-vault/app-core";
import { formatTimestamp, type VaultSnapshot } from "@litho-vault/sdk";
import { AddressText, Card, Empty, ErrorText, Loading, StateBadge } from "../components/common";
import { Link, vaultPath } from "../router";

/**
 * What is still waiting: proposals that can still be approved, are in their timelock, or are ready
 * to execute. Everything finished — executed, cancelled, expired, or voided by a configuration
 * change — belongs to the vault's past and is on the History tab, which records each one with a
 * link back to the proposal. Keeping both in one table buried the handful that need a signature
 * under every proposal the vault had ever had.
 *
 * This lists every open proposal, not a page of them: a vault with hundreds of open proposals is
 * not a state to paginate through, and the count is the whole answer.
 */
export function Proposals({ snapshot }: { snapshot: VaultSnapshot }) {
  const list = useOpenProposals(snapshot.address);
  const rows = list.data ?? [];
  return (
    <Card title={`Open proposals${list.data ? ` (${rows.length})` : ""}`}>
      {list.loading && !list.data && <Loading />}
      <ErrorText error={list.error} />
      {list.data && rows.length === 0 && (
        <Empty>
          Nothing waiting for approval. Proposals that have been executed, cancelled or expired are on the{" "}
          <Link to={vaultPath(snapshot.address, "/history")}>History</Link> tab.
        </Empty>
      )}
      {rows.length > 0 && (
        <table className="data-table" data-testid="proposal-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Status</th>
              <th>Approvals</th>
              <th>Calls</th>
              <th>Proposer</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.proposal.id.toString()}>
                <td>
                  <Link to={vaultPath(snapshot.address, `/proposals/${p.proposal.id}`)}>#{p.proposal.id.toString()}</Link>
                </td>
                <td>
                  <StateBadge state={p.state} />
                </td>
                <td>
                  {(p.status.humanApprovals + p.status.agentApprovals).toString()} / {p.status.requiredApprovals.toString()}
                </td>
                <td>{p.calls.length}</td>
                <td>
                  <AddressText address={p.proposal.proposer} />
                </td>
                <td className="muted">{formatTimestamp(p.proposal.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {rows.length > 0 && (
        <p className="field-hint">
          {Number(snapshot.proposalCount)} proposal{Number(snapshot.proposalCount) === 1 ? " has" : "s have"} been made on this vault in total. The finished
          ones are on the <Link to={vaultPath(snapshot.address, "/history")}>History</Link> tab.
        </p>
      )}
    </Card>
  );
}
