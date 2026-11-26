import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { useHistory } from "@litho-vault/app-core";
import { EVENT_GROUPS, HISTORY_BUDGET, LOG_WINDOW, type VaultSnapshot } from "@litho-vault/sdk";
import { EventRow } from "../../../src/components/events";
import { Button, Card, Choice, ErrorText, Loading, T } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";

const FILTERS = ["all", ...Object.keys(EVENT_GROUPS)] as const;

function Events({ snapshot }: { snapshot: VaultSnapshot }) {
  // Reading logs costs time per block looked at, not per event found, so "further back" is a
  // request the person makes rather than something this screen does on its own. Each press adds
  // one window to the budget.
  const [maxBlocks, setMaxBlocks] = useState(HISTORY_BUDGET);
  const history = useHistory(snapshot.address, snapshot, maxBlocks);
  const [group, setGroup] = useState<string>("all");
  const names: readonly string[] | null = group === "all" ? null : EVENT_GROUPS[group as keyof typeof EVENT_GROUPS];
  const events = (history.data?.events ?? []).filter((e) => !names || names.includes(e.name) || (group === "funds" && e.name === "ProposalExecuted"));
  const page = history.data;
  return (
    <Card title="History">
      <Choice options={FILTERS.map((g) => ({ value: g, label: g[0]!.toUpperCase() + g.slice(1) }))} value={group} onChange={setGroup} />
      {history.loading && !history.data && <Loading what="Reading events" />}
      <ErrorText error={history.error} />
      {events.map((e, i) => (
        <EventRow key={`${e.transactionHash}-${e.logIndex}`} event={e} vault={snapshot.address} last={i === events.length - 1} />
      ))}
      {history.data && events.length === 0 && <T muted>{page?.more ? "No events in the blocks read so far." : "No events."}</T>}
      {page?.more && (
        <>
          <T muted>{`Blocks ${page.scannedFrom.toLocaleString("en-US")} to ${page.scannedTo.toLocaleString("en-US")} so far.`}</T>
          <Button
            title={history.loading ? "Reading..." : "Read further back"}
            icon="time-outline"
            disabled={history.loading}
            onPress={() => setMaxBlocks((b) => b + LOG_WINDOW)}
          />
        </>
      )}
    </Card>
  );
}

export default function History() {
  const { address } = useLocalSearchParams<{ address: string }>();
  return <VaultScreen address={address}>{(s) => <Events snapshot={s} />}</VaultScreen>;
}
