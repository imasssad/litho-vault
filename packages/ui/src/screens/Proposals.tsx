import { useState } from "react";
import { useProposalList } from "@litho-vault/app-core";
import { ProposalState, formatTimestamp, type VaultSnapshot } from "@litho-vault/sdk";
import { AddressText, Button, Card, Empty, ErrorText, Loading, StateBadge } from "../components/common";
import { Link } from "../router";

const OPEN = new Set<ProposalState>([ProposalState.PENDING, ProposalState.QUEUED, ProposalState.READY]);

export function Proposals({ snapshot }: { snapshot: VaultSnapshot }) {
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState<"open" | "all">("all");
  const list = useProposalList(snapshot.address, page, 10);
  const rows = (list.data ?? []).filter((p) => filter === "all" || OPEN.has(p.state));
  const total = Number(snapshot.proposalCount);
  return (
    <Card
      title={`Proposals (${total})`}
      actions={
        <div className="segmented">
          <button type="button" className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")}>
            All
          </button>
          <button type="button" className={filter === "open" ? "active" : ""} onClick={() => setFilter("open")}>
            Open
          </button>
        </div>
      }
    >
      {list.loading && !list.data && <Loading />}
      <ErrorText error={list.error} />
      {list.data && rows.length === 0 && <Empty>No proposals here.</Empty>}
      {rows.length > 0 && (
        <table className="table" data-testid="proposal-table">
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
                  <Link to={`/v/${snapshot.address}/proposals/${p.proposal.id}`}>#{p.proposal.id.toString()}</Link>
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
      <div className="actions">
        <Button kind="ghost" onClick={() => setPage((p) => Math.max(0, p - 1))} disabled={page === 0}>
          Newer
        </Button>
        <span className="muted">Page {page + 1}</span>
        <Button kind="ghost" onClick={() => setPage((p) => p + 1)} disabled={(page + 1) * 10 >= total}>
          Older
        </Button>
      </div>
    </Card>
  );
}
