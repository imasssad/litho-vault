import { router } from "expo-router";
import { Pressable, View } from "react-native";
import { loadDashboard, saveLastWallet, useApp, useAsync } from "@litho-vault/app-core";
import { formatAmount, shortAccount } from "@litho-vault/sdk";
import { AddressText, Badge, Button, Card, Hero, Identicon, NotDeployedNotice, Row, Stats, T, Tile } from "../src/components/ui";
import { AppScreen } from "../src/components/tabbar";

export default function Home() {
  const { userData, config, session, setSession, store, updateUserData, readProvider, factory } = useApp();
  const vaults = userData.vaults.filter((v) => v.chainId === config.chain.id);
  const me = session?.address ?? null;
  // One view across all vaults: total balance and what waits for your approval.
  const dashboard = useAsync(() => loadDashboard(readProvider, vaults, me), [vaults.map((v) => v.address).join(), me], 30_000);
  const open = dashboard.data ? dashboard.data.vaults.reduce((n, v) => n + v.open, 0) : null;
  const waiting = dashboard.data?.waiting ?? [];
  return (
    <AppScreen hero>
      {/* The chain goes in the kicker because it is the first thing to check on
          a multisig: a vault on a testnet must never be mistaken for one
          holding real funds. */}
      <Hero
        kicker={config.chain.name.toUpperCase()}
        tone={config.chain.testnet ? "warning" : "accent"}
        title="Litho Vault"
        subtitle={`Threshold-controlled smart accounts on chain ${config.chain.id}`}
      />
      {!factory && <NotDeployedNotice />}
      {vaults.length > 0 && (
        <Stats
          items={[
            { value: dashboard.data ? formatAmount(dashboard.data.totalBalance, 18, 4) : "...", label: "LITHO" },
            { value: String(vaults.length), label: vaults.length === 1 ? "Vault" : "Vaults" },
            { value: open === null ? "..." : String(open), label: "Open" },
          ]}
        />
      )}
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
      {/* Only once there is a vault AND a signer to approve with. Before that
          the card would say nothing waits for an approval you cannot give. */}
      {me && vaults.length > 0 && (
        <Card title="Waiting for you">
          {waiting.map((w) => (
            <Row key={`${w.vault}-${w.id}`}>
              <Identicon address={w.vault} size={22} />
              <T style={{ flex: 1 }}>{`${w.name}, #${w.id}, ${w.approvals} of ${w.required}`}</T>
              <Button title="Review" kind="primary" onPress={() => router.push(`/vault/${w.vault}/proposal/${w.id}`)} />
            </Row>
          ))}
          {dashboard.data ? waiting.length === 0 && <T muted>Nothing needs your approval.</T> : <T muted>Reading your vaults...</T>}
        </Card>
      )}
      <Card title="Your vaults">
        {/* Tiles, not buttons: a destination reads as somewhere to go when the
            icon sits above the label, and as a stacked form when it sits beside
            it. flexBasis 47% with flexGrow makes two even columns at any width.
            Address book and Settings used to sit here too; they are tabs in the
            bar now, and a destination reachable two ways from one screen trains
            nobody where it lives. */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10.1 }}>
          <Tile title="Create vault" icon="add-circle" kind="primary" onPress={() => router.push("/create")} />
          <Tile title="Import or watch" icon="download" onPress={() => router.push("/import")} />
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
    </AppScreen>
  );
}
