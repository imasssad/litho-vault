import { router, useLocalSearchParams } from "expo-router";
import { View } from "react-native";
import { useProposalList } from "@litho-vault/app-core";
import { AI_MODE_LABEL, ProposalState, formatAmount, formatDuration } from "@litho-vault/sdk";
import { Button, Card, StateBadge, T } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";

export default function Overview() {
  const { address } = useLocalSearchParams<{ address: string }>();
  const proposals = useProposalList(address, 0, 10);
  const open = (proposals.data ?? []).filter((p) => p.state === ProposalState.PENDING || p.state === ProposalState.QUEUED || p.state === ProposalState.READY);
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
        </>
      )}
    </VaultScreen>
  );
}
