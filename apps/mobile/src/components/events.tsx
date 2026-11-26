import { router } from "expo-router";
import { Pressable, View } from "react-native";
import { useApp } from "@litho-vault/app-core";
import { describeEvent, eventCategory, type VaultEvent } from "@litho-vault/sdk";
import Ionicons from "@expo/vector-icons/Ionicons";
import { T, useTheme } from "./ui";

/**
 * Icon per event category.
 *
 * These were single text glyphs - a shield, a pencil, a circled dot. The app
 * draws with Satoshi, which carries none of them, so Android rendered tofu
 * boxes in the timeline. They are Ionicons now, from the font the bottom bar
 * already ships, so they cost nothing extra and actually look like icons.
 */
const ICONS: Record<ReturnType<typeof eventCategory>, keyof typeof Ionicons.glyphMap> = {
  funds: "arrow-down-circle",
  proposals: "create",
  signers: "people",
  policy: "shield-checkmark",
  recovery: "refresh-circle",
  agents: "hardware-chip",
  other: "ellipse",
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
      style={{ flexDirection: "row", alignItems: "center", gap: 15, paddingVertical: 12.5, borderBottomWidth: last ? 0 : 1, borderColor: t.border }}
    >
      <View style={{ width: 42.7, height: 42.7, borderRadius: 12.5, backgroundColor: bg, alignItems: "center", justifyContent: "center" }}>
        <Ionicons name={ICONS[category]} size={21} color={fg} />
      </View>
      <View style={{ flex: 1, gap: 2.5 }}>
        <T>{describeEvent(event, (a) => registry.lookup(a)?.label)}</T>
        <T muted style={{ fontSize: 15 }}>{`Block ${event.blockNumber.toLocaleString("en-US")}, ${event.transactionHash.slice(0, 10)}...`}</T>
      </View>
      {opensProposal ? <T style={{ color: t.primary, fontWeight: "600" }}>View</T> : null}
    </Pressable>
  );
}
