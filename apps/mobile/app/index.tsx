import { router } from "expo-router";
import { View } from "react-native";
import { saveLastWallet, useApp } from "@litho-vault/app-core";
import { shortAddress } from "@litho-vault/sdk";
import { AddressText, Badge, Button, Card, Identicon, Row, Screen, T } from "../src/components/ui";

export default function Home() {
  const { userData, config, session, setSession, store, updateUserData } = useApp();
  const vaults = userData.vaults.filter((v) => v.chainId === config.chain.id);
  return (
    <Screen>
      <Card title="Wallet" right={<Badge tone={config.chain.testnet ? "warning" : "info"}>{config.chain.name}</Badge>}>
        {session ? (
          <Row>
            <T>{session.address ? `${session.name} · ${shortAddress(session.address)}` : "Watch only"}</T>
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
      <Card title="Your vaults">
        <Row>
          <Button title="Create vault" kind="primary" onPress={() => router.push("/create")} />
          <Button title="Import or watch" onPress={() => router.push("/import")} />
          <Button title="Settings" onPress={() => router.push("/settings")} />
        </Row>
        {vaults.length === 0 ? (
          <T muted>No vaults yet. Create one, or import an existing vault by its address.</T>
        ) : (
          vaults.map((v) => (
            <View key={v.address} style={{ paddingVertical: 8, gap: 6 }}>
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
