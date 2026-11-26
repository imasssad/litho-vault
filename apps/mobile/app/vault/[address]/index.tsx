import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { useHistory, useOpenProposals } from "@litho-vault/app-core";
import { SignerType, AI_MODE_LABEL, HISTORY_BUDGET, describeFreeze, formatAmount, formatDuration, type VaultSnapshot } from "@litho-vault/sdk";
import { EventRow } from "../../../src/components/events";
import { AddressText, Button, Card, ErrorText, Loading, Row, StateBadge, T, TypeBadge } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";

function RecentActivity({ snapshot }: { snapshot: VaultSnapshot }) {
  // Nobody opens a vault to read its log history - they open it for the balance, the open
  // proposals and the signers, all of which are `eth_call` and arrive in well under a second.
  // Where there is an indexer this card fills itself from it; where there is not, a single
  // 10,000-block window costs about seven seconds and usually answers "nothing in the last three
  // hours", and this card was making every vault screen wait for that. So the chain scan is a
  // tap, and the card says which it is.
  const [blocks, setBlocks] = useState(0);
  const history = useHistory(snapshot.address, snapshot, blocks);
  const page = history.data;
  const recent = (page?.events ?? []).slice(0, 5);
  return (
    <Card title="Recent activity" right={<Button title="All history" onPress={() => router.replace(`/vault/${snapshot.address}/history`)} />}>
      {history.loading && !page && <Loading what="Reading events" />}
      <ErrorText error={history.error} />
      {recent.map((e, i) => (
        <EventRow key={`${e.transactionHash}-${e.logIndex}`} event={e} vault={snapshot.address} last={i === recent.length - 1} />
      ))}
      {page?.source === "indexer" && recent.length === 0 && <T muted>No activity yet.</T>}
      {page?.source === "none" && (
        <>
          <T muted>This build has no indexer, so events are read from the chain a window at a time.</T>
          <Button title="Read recent events" icon="time-outline" onPress={() => setBlocks(HISTORY_BUDGET)} />
        </>
      )}
      {page?.source === "chain" && (
        <T muted>
          {recent.length === 0
            ? "Nothing in the last few hours of blocks. Open All history to read further back."
            : "Recent blocks only. Open All history to read further back."}
        </T>
      )}
    </Card>
  );
}

export default function Overview() {
  const { address } = useLocalSearchParams<{ address: string }>();
  const proposals = useOpenProposals(address);
  const open = proposals.data ?? [];
  return (
    <VaultScreen address={address}>
      {(s) => (
        <>
          <Card title="Balance">
            <T bold style={{ fontSize: 27.5 }}>
              {formatAmount(s.balance)} LITHO
            </T>
            {s.nativeLimit.maxPerDay > 0n && <T muted>{`Daily budget: ${formatAmount(s.nativeSpentToday)} of ${formatAmount(s.nativeLimit.maxPerDay)} used`}</T>}
          </Card>
          <Card title="Protection">
            <T>{`Threshold ${s.threshold} of ${s.counts.humans} humans, at least ${s.minHumanApprovals} human`}</T>
            <T>{`Timelock: ${formatDuration(s.defaultDelay)}, Allow list: ${s.targetAllowlistEnabled ? "on" : "off"}`}</T>
            <T>{`AI guard: ${AI_MODE_LABEL[s.aiConfig.mode]}, Recovery: ${s.recoveryConfig.enabled ? "on" : "off"}`}</T>
            <T>{`Emergency freeze: ${describeFreeze(s.freeze, s.blockTimestamp)}`}</T>
          </Card>
          <Card title="Open proposals" right={<Button title="New transaction" kind="primary" onPress={() => router.push(`/vault/${address}/new`)} />}>
            {open.length === 0 ? (
              <T muted>Nothing waiting for approval.</T>
            ) : (
              open.map((p) => (
                <View key={p.proposal.id.toString()} style={{ flexDirection: "row", gap: 10.1, alignItems: "center" }}>
                  <Button title={`#${p.proposal.id}`} onPress={() => router.push(`/vault/${address}/proposal/${p.proposal.id}`)} />
                  <StateBadge state={p.state} />
                  <T muted>{`${p.status.humanApprovals + p.status.agentApprovals} of ${p.status.requiredApprovals}`}</T>
                </View>
              ))
            )}
          </Card>
          <Card title="Signers" right={<Button title="Manage" onPress={() => router.replace(`/vault/${address}/signers`)} />}>
            {s.signers.map((signer) => (
              <Row key={signer.address} style={{ justifyContent: "space-between" }}>
                <AddressText address={signer.address} />
                <TypeBadge type={signer.type} />
              </Row>
            ))}
          </Card>
          <RecentActivity snapshot={s} />
        </>
      )}
    </VaultScreen>
  );
}
