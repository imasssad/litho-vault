import { router } from "expo-router";
import { View } from "react-native";
import { loadDashboard, saveLastWallet, useApp, useAsync } from "@litho-vault/app-core";
import { formatAmount, shortAccount } from "@litho-vault/sdk";
import { AddressText, Badge, Button, Card, Identicon, NotDeployedNotice, Row, Screen, T } from "../src/components/ui";

export default function Home() {
  const { userData, config, session, setSession, store, updateUserData, readProvider, factory } = useApp();
  const vaults = userData.vaults.filter((v) => v.chainId === config.chain.id);
  const me = session?.address ?? null;
  // One view across all vaults: total balance and what waits for your approval.
  const dashboard = useAsync(() => loadDashboard(readProvider, vaults, me), [vaults.map((v) => v.address).join(), me], 30_000);
  return (
    <Screen>
      {!factory && <NotDeployedNotice />}
      <Card title="Wallet" right={<Badge tone={config.chain.testnet ? "warning" : "info"}>{config.chain.name}</Badge>}>
        {session ? (
          <Row>
            <T>{session.address ? `${session.name}, ${shortAccount(session.address)}` : "Watch only"}</T>
            <Button
              title="Disconnect"
              onPress={() => {
                void session.disconnect();
                void saveLastWallet(store, null);
                setSession(null);
              }}
            />
          </Row>
        ) : (
          <Button title="Connect wallet" kind="primary" onPress={() => router.push("/connect")} testID="connect" />
        )}
      </Card>
      {vaults.length > 0 && (
        <Card title="Overview">
          <T bold style={{ fontSize: 27.5 }}>{dashboard.data ? `${formatAmount(dashboard.data.totalBalance, 18, 4)} LITHO` : "..."}</T>
          <T muted>{`${vaults.length} vault${vaults.length === 1 ? "" : "s"}, ${dashboard.data ? dashboard.data.vaults.reduce((n, v) => n + v.open, 0) : "..."} open proposals`}</T>
          {me &&
            (dashboard.data?.waiting ?? []).map((w) => (
              <Row key={`${w.vault}-${w.id}`}>
                <Identicon address={w.vault} size={22} />
                <T style={{ flex: 1 }}>{`${w.name}, #${w.id}, ${w.approvals} of ${w.required}`}</T>
                <Button title="Review" kind="primary" onPress={() => router.push(`/vault/${w.vault}/proposal/${w.id}`)} />
              </Row>
            ))}
          {me && dashboard.data && dashboard.data.waiting.length === 0 && <T muted>Nothing waits for your approval.</T>}
        </Card>
      )}
      <Card title="Your vaults">
        <Row>
          <Button title="Create vault" kind="primary" onPress={() => router.push("/create")} />
          <Button title="Import or watch" onPress={() => router.push("/import")} />
          <Button title="Address book" onPress={() => router.push("/contacts")} />
          <Button title="Settings" onPress={() => router.push("/settings")} />
        </Row>
        {vaults.length === 0 ? (
          <T muted>No vaults yet. Create one, or import an existing vault by its address.</T>
        ) : (
          vaults.map((v) => (
            <View key={v.address} style={{ paddingVertical: 10.1, gap: 7.5 }}>
              <Row>
                <Identicon address={v.address} size={36} />
                <View style={{ flex: 1 }}>
                  <T bold>{v.name}</T>
                  <AddressText address={v.address} noIcon />
                </View>
              </Row>
              <Button title="Open" kind="primary" onPress={() => router.push(`/vault/${v.address}`)} />
              <Button title="Remove" onPress={() => void updateUserData((d) => ({ ...d, vaults: d.vaults.filter((x) => x.address !== v.address) }))} />
            </View>
          ))
        )}
      </Card>
    </Screen>
  );
}
