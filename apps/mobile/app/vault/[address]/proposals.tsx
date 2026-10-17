import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { useProposalList } from "@litho-vault/app-core";
import { formatTimestamp } from "@litho-vault/sdk";
import { Button, Card, ErrorText, Loading, Row, StateBadge, T } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";

export default function Proposals() {
  const { address } = useLocalSearchParams<{ address: string }>();
  const [page, setPage] = useState(0);
  const list = useProposalList(address, page, 10);
  return (
    <VaultScreen address={address}>
      {(s) => (
        <Card title={`Proposals (${s.proposalCount})`}>
          {list.loading && !list.data && <Loading />}
          <ErrorText error={list.error} />
          {(list.data ?? []).map((p) => (
            <View key={p.proposal.id.toString()} style={{ gap: 4.4, paddingVertical: 6.6 }}>
              <Row>
                <Button title={`#${p.proposal.id}`} onPress={() => router.push(`/vault/${address}/proposal/${p.proposal.id}`)} />
                <StateBadge state={p.state} />
              </Row>
              <T muted>{`${p.status.humanApprovals + p.status.agentApprovals}/${p.status.requiredApprovals} approvals · ${p.calls.length} calls · ${formatTimestamp(p.proposal.createdAt)}`}</T>
            </View>
          ))}
          <Row>
            <Button title="Newer" disabled={page === 0} onPress={() => setPage((x) => Math.max(0, x - 1))} />
            <Button title="Older" disabled={(page + 1) * 10 >= Number(s.proposalCount)} onPress={() => setPage((x) => x + 1)} />
          </Row>
        </Card>
      )}
    </VaultScreen>
  );
}
