import { useLocalSearchParams } from "expo-router";
import { View } from "react-native";
import { useHistory } from "@litho-vault/app-core";
import { describeEvent, type VaultSnapshot } from "@litho-vault/sdk";
import { Card, ErrorText, Loading, T } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";

function Events({ snapshot }: { snapshot: VaultSnapshot }) {
  const history = useHistory(snapshot.address, snapshot);
  return (
    <Card title="History">
      {history.loading && !history.data && <Loading what="Reading events" />}
      <ErrorText error={history.error} />
      {(history.data ?? []).map((e) => (
        <View key={`${e.transactionHash}-${e.logIndex}`} style={{ paddingVertical: 4 }}>
          <T>{describeEvent(e)}</T>
          <T muted mono>{`block ${e.blockNumber} · ${e.transactionHash.slice(0, 12)}…`}</T>
        </View>
      ))}
      {history.data?.length === 0 && <T muted>No events.</T>}
    </Card>
  );
}

export default function History() {
  const { address } = useLocalSearchParams<{ address: string }>();
  return <VaultScreen address={address}>{(s) => <Events snapshot={s} />}</VaultScreen>;
}
