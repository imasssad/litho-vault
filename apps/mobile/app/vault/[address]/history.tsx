import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { useHistory } from "@litho-vault/app-core";
import { EVENT_GROUPS, type VaultSnapshot } from "@litho-vault/sdk";
import { EventRow } from "../../../src/components/events";
import { Card, Choice, ErrorText, Loading, T } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";

const FILTERS = ["all", ...Object.keys(EVENT_GROUPS)] as const;

function Events({ snapshot }: { snapshot: VaultSnapshot }) {
  const history = useHistory(snapshot.address, snapshot);
  const [group, setGroup] = useState<string>("all");
  const names: readonly string[] | null = group === "all" ? null : EVENT_GROUPS[group as keyof typeof EVENT_GROUPS];
  const events = (history.data ?? []).filter((e) => !names || names.includes(e.name) || (group === "funds" && e.name === "ProposalExecuted"));
  return (
    <Card title="History">
      <Choice options={FILTERS.map((g) => ({ value: g, label: g[0]!.toUpperCase() + g.slice(1) }))} value={group} onChange={setGroup} />
      {history.loading && !history.data && <Loading what="Reading events" />}
      <ErrorText error={history.error} />
      {events.map((e, i) => (
        <EventRow key={`${e.transactionHash}-${e.logIndex}`} event={e} vault={snapshot.address} last={i === events.length - 1} />
      ))}
      {history.data && events.length === 0 && <T muted>No events.</T>}
    </Card>
  );
}

export default function History() {
  const { address } = useLocalSearchParams<{ address: string }>();
  return <VaultScreen address={address}>{(s) => <Events snapshot={s} />}</VaultScreen>;
}
