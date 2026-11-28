import { useState } from "react";
import { useApp, useHistory } from "@litho-vault/app-core";
import { EVENT_GROUPS, HISTORY_BUDGET, LOG_WINDOW, describeEvent, eventCategory, type VaultEvent, type VaultSnapshot } from "@litho-vault/sdk";
import { Card, Empty, ErrorText, Loading, Select, TxLink } from "../components/common";
import { Link, vaultPath } from "../router";

const ICONS: Record<ReturnType<typeof eventCategory>, string> = {
  funds: "↓",
  proposals: "✎",
  signers: "◉",
  policy: "⛨",
  recovery: "↺",
  agents: "◆",
  other: "•",
};

const FILTERS = ["all", ...Object.keys(EVENT_GROUPS)] as const;

/** One event as a timeline row; shared by History and the Overview's recent activity. */
export function EventRow({ event, vault }: { event: VaultEvent; vault: string }) {
  const { registry } = useApp();
  const category = eventCategory(event.name);
  return (
    <li className="event-row">
      <span className={`event-icon event-${category}`} aria-hidden="true">
        {ICONS[category]}
      </span>
      <div className="event-main">
        <span className="event-text">{describeEvent(event, (a) => registry.lookup(a)?.label)}</span>
        <span className="event-meta">
          Block {event.blockNumber.toLocaleString("en-US")} · <TxLink hash={event.transactionHash} />
        </span>
      </div>
      {event.proposalId !== null && event.source === "vault" && (
        <Link to={vaultPath(vault, `/proposals/${event.proposalId}`)} className="btn btn-secondary btn-small">
          View
        </Link>
      )}
    </li>
  );
}

export function History({ snapshot }: { snapshot: VaultSnapshot }) {
  // Reading logs costs time per block looked at, not per event found, so "all history" is a
  // request the person makes rather than something this screen does on its own. Each press adds
  // one window to the budget.
  const [maxBlocks, setMaxBlocks] = useState(HISTORY_BUDGET);
  const history = useHistory(snapshot.address, snapshot, maxBlocks);
  const [group, setGroup] = useState<string>("all");
  const names: readonly string[] | null = group === "all" ? null : EVENT_GROUPS[group as keyof typeof EVENT_GROUPS];
  const events = (history.data?.events ?? []).filter((e) => !names || names.includes(e.name) || (group === "funds" && e.name === "ProposalExecuted"));
  const page = history.data;
  return (
    <Card
      title="History"
      actions={<Select value={group} options={FILTERS.map((g) => ({ value: g, label: g[0]!.toUpperCase() + g.slice(1) }))} onChange={setGroup} />}
    >
      <p className="field-hint">Read from the chain (or the indexer when configured). Balances, approvals and readiness are always read from the vault itself.</p>
      {history.loading && !history.data && <Loading what="Reading events" />}
      <ErrorText error={history.error} />
      {history.data && events.length === 0 && <Empty>{page?.more ? "No events in the blocks read so far." : "No events."}</Empty>}
      {events.length > 0 && (
        <ul className="event-list" data-testid="history-table">
          {events.map((e) => (
            <EventRow key={`${e.transactionHash}-${e.logIndex}`} event={e} vault={snapshot.address} />
          ))}
        </ul>
      )}
      {page?.more && (
        <p className="field-hint">
          Blocks {page.scannedFrom.toLocaleString("en-US")} to {page.scannedTo.toLocaleString("en-US")} so far.{" "}
          <button type="button" className="btn btn-secondary btn-small" disabled={history.loading} onClick={() => setMaxBlocks((b) => b + LOG_WINDOW)}>
            {history.loading ? "Reading..." : "Read further back"}
          </button>
        </p>
      )}
    </Card>
  );
}
