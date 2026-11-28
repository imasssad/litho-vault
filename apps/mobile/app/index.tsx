import { router } from "expo-router";
import { Pressable, View } from "react-native";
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
          {(() => {
            const open = dashboard.data ? dashboard.data.vaults.reduce((n, v) => n + v.open, 0) : null;
            // Both counts take their own plural. It read "1 open proposals".
            const vaultWord = `${vaults.length} vault${vaults.length === 1 ? "" : "s"}`;
            const openWord = open === null ? "..." : `${open} open proposal${open === 1 ? "" : "s"}`;
            return <T muted>{`${vaultWord}, ${openWord}`}</T>;
          })()}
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
        {/* A two-column grid rather than a wrapping row. In a row each button
            took its natural width, so the four came out ragged - three
            different widths stacked down the screen. flexBasis "48%" with
            flexGrow makes two even columns at any width. */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10.1 }}>
          <Button
            title="Create vault"
            kind="primary"
            icon="add-circle"
            style={{ flexBasis: "47%", flexGrow: 1 }}
            onPress={() => router.push("/create")}
          />
          <Button title="Import or watch" icon="download" style={{ flexBasis: "47%", flexGrow: 1 }} onPress={() => router.push("/import")} />
          <Button title="Address book" icon="book" style={{ flexBasis: "47%", flexGrow: 1 }} onPress={() => router.push("/contacts")} />
          <Button title="Settings" icon="settings" style={{ flexBasis: "47%", flexGrow: 1 }} onPress={() => router.push("/settings")} />
        </View>
        {vaults.length === 0 ? (
          <T muted>No vaults yet. Create one, or import an existing vault by its address.</T>
        ) : (
          vaults.map((v) => (
            // The row itself opens the vault, so Open does not need to be a
            // full-width button under every entry; Remove sits beside the name
            // where it cannot be hit by accident.
            <Pressable
              key={v.address}
              onPress={() => router.push(`/vault/${v.address}`)}
              style={({ pressed }) => [
                { flexDirection: "row", alignItems: "center", gap: 12.5, paddingVertical: 12.5 },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Identicon address={v.address} size={40} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <T bold>{v.name}</T>
                <AddressText address={v.address} noIcon />
              </View>
              <Button
                title="Remove"
                onPress={() => void updateUserData((d) => ({ ...d, vaults: d.vaults.filter((x) => x.address !== v.address) }))}
              />
            </Pressable>
          ))
        )}
      </Card>
    </Screen>
  );
}
