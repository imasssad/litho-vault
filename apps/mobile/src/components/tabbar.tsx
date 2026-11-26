import { router, usePathname } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Animated, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
// The per-set entry point, NOT "@expo/vector-icons": the root import pulls
// every icon font Expo ships, which added about 3.4 MB of fonts to the bundle
// for the one set used here. This ships Ionicons alone (390 KB).
import Ionicons from "@expo/vector-icons/Ionicons";
import { useTheme } from "./ui";

/**
 * The vault's primary navigation, as a floating bottom bar.
 *
 * Why it moved down here. The sections used to be eight plain buttons in a
 * horizontal ScrollView at the TOP of every screen: the later ones were off
 * the right edge with no sign they existed, and on a phone the top of the
 * screen is the hardest place to reach. Thanos Wallet puts its five
 * destinations in a floating bar at the bottom, which is both thumb-reachable
 * and always showing every destination. This is the same bar.
 *
 * Geometry is taken from Thanos (App.tsx: TABBAR_HEIGHT, tabBarBottom,
 * TABBAR_CONTENT_BOTTOM) so the two apps feel like one family. What is NOT
 * copied is its glass: Thanos blurs the bar with expo-blur, draws a sheen with
 * react-native-svg and taps expo-haptics, and this app has none of those three
 * dependencies. Adding them to get a blur is not worth the install, the bundle
 * or the supply-chain surface, so the bar is a solid elevated surface in the
 * same palette. Everything structural — the size, the safe-area maths, the
 * sliding capsule, the active colours — matches.
 */

export const TABBAR_HEIGHT = 64;

/**
 * Bottom padding a scrolling screen needs so its last row clears the bar.
 * The bar floats OVER the content rather than taking layout space, so without
 * this the final card sits under it and cannot be read or tapped.
 */
export const TABBAR_CONTENT_BOTTOM = 104;

/**
 * Gap between the screen's bottom edge and the floating bar. On iOS it sits in
 * the home-indicator area, as the system's own bars do; on Android it stays
 * clear of the gesture bar or the three-button navigation.
 */
export function tabBarBottom(insetBottom: number): number {
  if (Platform.OS === "ios") return insetBottom > 0 ? insetBottom - 12 : 10;
  return insetBottom + 8;
}

/**
 * The five destinations. Everything else is reached from "More".
 *
 * Each carries an Ionicons name and its filled counterpart: the active tab
 * uses the solid glyph and the rest the outline, which is how a native tab bar
 * reads at a glance — the label alone makes every tab look equally selected.
 * Outline/filled pairs come from @expo/vector-icons, the set Expo ships, so
 * this adds a font rather than a native module.
 */
const TABS = [
  ["", "Overview", "home-outline", "home"],
  ["/proposals", "Proposals", "document-text-outline", "document-text"],
  ["/new", "New", "add-circle-outline", "add-circle"],
  ["/signers", "Signers", "people-outline", "people"],
  ["/more", "More", "ellipsis-horizontal-outline", "ellipsis-horizontal"],
] as const;

/** The sections that live behind "More", so that tab lights up on them too. */
const UNDER_MORE = ["/policies", "/recovery", "/agents", "/history", "/more"];

function activeIndex(pathname: string, address: string): number {
  const base = `/vault/${address}`;
  const rest = pathname.startsWith(base) ? pathname.slice(base.length) : "";
  if (UNDER_MORE.some((s) => rest.startsWith(s))) return TABS.length - 1;
  // A proposal's own screen belongs to Proposals, not to nothing.
  if (rest.startsWith("/proposal")) return 1;
  const exact = TABS.findIndex(([suffix]) => suffix !== "" && rest.startsWith(suffix));
  if (exact >= 0) return exact;
  return rest === "" ? 0 : -1;
}

export function VaultTabBar({ address }: { address: string }) {
  const t = useTheme();
  const { bottom } = useSafeAreaInsets();
  const pathname = usePathname();
  const active = activeIndex(pathname, address);
  const [rowWidth, setRowWidth] = useState(0);
  const pad = 6;
  const tabWidth = rowWidth > 0 ? (rowWidth - pad * 2) / TABS.length : 0;
  // The capsule slides between tabs rather than cutting, so the eye can follow
  // which section it landed on.
  const slide = useRef(new Animated.Value(Math.max(active, 0))).current;
  useEffect(() => {
    if (active < 0) return;
    Animated.timing(slide, { toValue: active, duration: 180, useNativeDriver: true }).start();
  }, [active, slide]);

  return (
    <View
      pointerEvents="box-none"
      style={{ position: "absolute", left: 16, right: 16, bottom: tabBarBottom(bottom), height: TABBAR_HEIGHT }}
    >
      <View
        style={{
          flex: 1,
          flexDirection: "row",
          paddingHorizontal: pad,
          borderRadius: TABBAR_HEIGHT / 2,
          backgroundColor: t.panel,
          borderWidth: StyleSheet.hairlineWidth * 2,
          borderColor: t.border,
          // Lifts the bar off the content it floats over. Android needs
          // elevation; iOS takes the shadow.
          elevation: 12,
          shadowColor: "#000",
          shadowOpacity: 0.3,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 4 },
        }}
        onLayout={(e) => setRowWidth(e.nativeEvent.layout.width)}
      >
        {active >= 0 && tabWidth > 0 && (
          <Animated.View
            pointerEvents="none"
            style={{
              position: "absolute",
              top: pad,
              bottom: pad,
              left: pad,
              width: tabWidth,
              borderRadius: (TABBAR_HEIGHT - pad * 2) / 2,
              backgroundColor: `${t.primary}22`,
              transform: [{ translateX: slide.interpolate({ inputRange: [0, 1], outputRange: [0, tabWidth] }) }],
            }}
          />
        )}
        {TABS.map(([suffix, label, icon, iconActive], i) => {
          const on = i === active;
          return (
            <Pressable
              key={suffix}
              accessibilityRole="tab"
              accessibilityLabel={label}
              accessibilityState={{ selected: on }}
              testID={`vault-tab-${label.toLowerCase()}`}
              hitSlop={4}
              // replace, not push: the tabs are peers, so going Overview →
              // Proposals → Overview must not build a back stack three deep.
              onPress={() => router.replace(`/vault/${address}${suffix}`)}
              style={({ pressed }) => [
                { flex: 1, alignItems: "center", justifyContent: "center", gap: 3 },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Ionicons name={on ? iconActive : icon} size={21} color={on ? t.primary : t.muted} />
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 10.5,
                  letterSpacing: -0.1,
                  fontWeight: on ? "700" : "600",
                  color: on ? t.primary : t.muted,
                }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
