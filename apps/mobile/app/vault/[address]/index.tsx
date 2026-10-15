import { router, useLocalSearchParams } from "expo-router";
import { View } from "react-native";
import { useHistory, useOpenProposals } from "@litho-vault/app-core";
import { SignerType, AI_MODE_LABEL, describeFreeze, formatAmount, formatDuration, type VaultSnapshot } from "@litho-vault/sdk";
import { EventRow } from "../../../src/components/events";
import { AddressText, Button, Card, Loading, Row, StateBadge, T, TypeBadge } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";

function RecentActivity({ snapshot }: { snapshot: VaultSnapshot }) {
  const history = useHistory(snapshot.address, snapshot);
  const recent = (history.data ?? []).slice(0, 5);
  return (
    <Card title="Recent activity" right={<Button title="All history" onPress={() => router.replace(`/vault/${snapshot.address}/history`)} />}>
      {history.loading && !history.data && <Loading what="Reading events" />}
      {history.data && recent.length === 0 && <T muted>No activity yet.</T>}
      {recent.map((e, i) => (
        <EventRow key={`${e.transactionHash}-${e.logIndex}`} event={e} vault={snapshot.address} last={i === recent.length - 1} />
      ))}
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
            <T bold style={{ fontSize: 22 }}>
              {formatAmount(s.balance)} LITHO
            </T>
            {s.nativeLimit.maxPerDay > 0n && <T muted>{`Daily budget: ${formatAmount(s.nativeSpentToday)} of ${formatAmount(s.nativeLimit.maxPerDay)} used`}</T>}
          </Card>
          <Card title="Protection">
            <T>{`Threshold ${s.threshold} of ${s.counts.humans} humans, at least ${s.minHumanApprovals} human`}</T>
            <T>{`Timelock: ${formatDuration(s.defaultDelay)} · Allow list: ${s.targetAllowlistEnabled ? "on" : "off"}`}</T>
            <T>{`AI guard: ${AI_MODE_LABEL[s.aiConfig.mode]} · Recovery: ${s.recoveryConfig.enabled ? "on" : "off"}`}</T>
            <T>{`Emergency freeze: ${describeFreeze(s.freeze, s.blockTimestamp)}`}</T>
          </Card>
          <Card title="Open proposals" right={<Button title="New transaction" kind="primary" onPress={() => router.push(`/vault/${address}/new`)} />}>
            {open.length === 0 ? (
              <T muted>Nothing waiting for approval.</T>
            ) : (
              open.map((p) => (
                <View key={p.proposal.id.toString()} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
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
                <AddressText address={signer.address} as={signer.type === SignerType.CONTRACT ? "contract" : "auto"} />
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
