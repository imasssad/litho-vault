import { router } from "expo-router";
import { Pressable, View } from "react-native";
import { useApp } from "@litho-vault/app-core";
import { describeEvent, eventCategory, type VaultEvent } from "@litho-vault/sdk";
import { T, useTheme } from "./ui";

const ICONS: Record<ReturnType<typeof eventCategory>, string> = {
  funds: "↓",
  proposals: "✎",
  signers: "◉",
  policy: "⛨",
  recovery: "↺",
  agents: "◆",
  other: "•",
};

/** One event as a timeline row, as in the web app. Tapping a proposal event opens it. */
export function EventRow({ event, vault, last }: { event: VaultEvent; vault: string; last?: boolean }) {
  const { registry } = useApp();
  const t = useTheme();
  const category = eventCategory(event.name);
  const [bg, fg] = {
    funds: [t.successBg, t.success],
    proposals: [t.primarySoft, t.primary],
    signers: [t.accentSoft, t.accent],
    agents: [t.accentSoft, t.accent],
    policy: [t.warningBg, t.warning],
    recovery: [t.dangerBg, t.danger],
    other: [t.panel2, t.muted],
  }[category];
  const opensProposal = event.proposalId !== null && event.source === "vault";
  return (
    <Pressable
      disabled={!opensProposal}
      onPress={() => router.push(`/vault/${vault}/proposal/${event.proposalId}`)}
      style={{ flexDirection: "row", alignItems: "center", gap: 15.8, paddingVertical: 13.2, borderBottomWidth: last ? 0 : 1, borderColor: t.border }}
    >
      <View style={{ width: 44.9, height: 44.9, borderRadius: 13.2, backgroundColor: bg, alignItems: "center", justifyContent: "center" }}>
        <T bold style={{ color: fg }}>
          {ICONS[category]}
        </T>
      </View>
      <View style={{ flex: 1, gap: 2.6 }}>
        <T>{describeEvent(event, (a) => registry.lookup(a)?.label)}</T>
        <T muted style={{ fontSize: 15.8 }}>{`Block ${event.blockNumber.toLocaleString("en-US")} · ${event.transactionHash.slice(0, 10)}…`}</T>
      </View>
      {opensProposal ? <T style={{ color: t.primary, fontWeight: "600" }}>View</T> : null}
    </Pressable>
  );
}
