import { router } from "expo-router";
import type { ReactNode } from "react";
import { ScrollView, View } from "react-native";
import { roleOf, useApp, useSnapshot } from "@litho-vault/app-core";
import type { VaultSnapshot } from "@litho-vault/sdk";
import { FrozenBanner } from "./freeze";
import { AddressText, Badge, Button, ErrorText, Identicon, Loading, Screen, T } from "./ui";
import { isAnyAddress } from "@litho-vault/sdk";

const SECTIONS = [
  ["", "Overview"],
  ["/proposals", "Proposals"],
  ["/new", "New"],
  ["/signers", "Signers"],
  ["/policies", "Policies"],
  ["/recovery", "Recovery"],
  ["/agents", "Agents & AI"],
  ["/history", "History"],
] as const;

/** Loads the vault and renders one section with the section switcher on top. */
export function VaultScreen({ address, children }: { address: string; children: (snapshot: VaultSnapshot) => ReactNode }) {
  const { userData, session, config } = useApp();
  const snapshot = useSnapshot(address);
  const saved = userData.vaults.find((v) => v.address.toLowerCase() === address.toLowerCase());
  const role = roleOf(snapshot.data, session?.address);
  if (!isAnyAddress(address)) {
    return (
      <Screen>
        <ErrorText error="Invalid vault address" />
      </Screen>
    );
  }
  return (
    <Screen>
      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <Identicon address={address} size={44} />
          <View style={{ flex: 1, gap: 2 }}>
            <T bold style={{ fontSize: 20 }}>
              {saved?.name ?? "Vault"}
            </T>
            <AddressText address={address} noIcon as="contract" />
          </View>
        </View>
        {snapshot.data && (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Badge tone={config.chain.testnet ? "warning" : "muted"}>{config.chain.name}</Badge>
            <Badge tone="info">
              {`${snapshot.data.threshold} of ${snapshot.data.counts.humans} humans`}
            </Badge>
            <Badge tone={role === "watcher" ? "muted" : "success"}>{role === "watcher" ? "Watch only" : `You: ${role}`}</Badge>
          </View>
        )}
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
        {SECTIONS.map(([suffix, label]) => (
          <Button key={suffix} title={label} onPress={() => router.replace(`/vault/${address}${suffix}`)} />
        ))}
      </ScrollView>
      {snapshot.data && <FrozenBanner snapshot={snapshot.data} />}
      {snapshot.error && <ErrorText error={snapshot.data ? `Could not refresh the vault; showing the last state read. ${snapshot.error}` : snapshot.error} />}
      {!snapshot.data && snapshot.loading && <Loading what="Reading the vault" />}
      {snapshot.data && children(snapshot.data)}
    </Screen>
  );
}
