import { router, usePathname } from "expo-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Animated, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
// The per-set entry point, NOT "@expo/vector-icons": the root import pulls
// every icon font Expo ships, which added about 3.4 MB of fonts to the bundle
// for the one set used here. This ships Ionicons alone (390 KB).
import Ionicons from "@expo/vector-icons/Ionicons";
import { Screen, useTheme } from "./ui";

/**
 * The app's primary navigation, as a floating bottom bar.
 *
 * Why it moved down here. The sections used to be eight plain buttons in a
 * horizontal ScrollView at the TOP of every screen: the later ones were off
 * the right edge with no sign they existed, and on a phone the top of the
 * screen is the hardest place to reach. Thanos Wallet puts its five
 * destinations in a floating bar at the bottom, which is both thumb-reachable
 * and always showing every destination. This is the same bar.
 *
 * Geometry started as Thanos' (App.tsx: TABBAR_HEIGHT, tabBarBottom,
 * TABBAR_CONTENT_BOTTOM) so the two apps feel like one family. What is NOT
 * copied is its glass: Thanos blurs the bar with expo-blur, draws a sheen with
 * react-native-svg and taps expo-haptics, and this app has none of those three
 * dependencies. Adding them to get a blur is not worth the install, the bundle
 * or the supply-chain surface, so the bar is a solid elevated surface in the
 * same palette. The safe-area maths, the sliding capsule and the active colours
 * are still Thanos'.
 *
 * The SIZE is no longer. Thanos' values were copied raw at a point when every
 * other size in this app had been scaled to 1.254x the same base (ui.tsx:
 * UI_SCALE), so the bar sat a quarter smaller than everything around it and
 * read as borrowed from another app. It is not scaled the full 1.254 either:
 * 64 x 1.254 is 80pt, and with iOS tab bars at 49pt and Android's at 56dp that
 * is far too tall for a bar. 72 splits it - visibly of a piece with the cards
 * above it, without dominating the screen.
 *
 * There are two bars: one for the top level and one for a vault. They are the
 * same component with different destinations, deliberately - an expo-router
 * Tabs layout at the top level would have drawn a native bar, which next to
 * this floating capsule reads as two different apps.
 */

export const TABBAR_HEIGHT = 72;

/**
 * Bottom padding a scrolling screen needs so its last row clears the bar.
 * The bar floats OVER the content rather than taking layout space, so without
 * this the final card sits under it and cannot be read or tapped.
 */
export const TABBAR_CONTENT_BOTTOM = 112;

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
 * One destination. Each carries an Ionicons name and its filled counterpart:
 * the active tab uses the solid glyph and the rest the outline, which is how a
 * native tab bar reads at a glance - the label alone makes every tab look
 * equally selected. Outline/filled pairs come from @expo/vector-icons, the set
 * Expo ships, so this adds a font rather than a native module.
 */
interface Tab {
  href: string;
  label: string;
  icon: keyof typeof Ionicons.glyphMap;
  iconActive: keyof typeof Ionicons.glyphMap;
}

/** The bar itself. `active` is an index into `tabs`, or -1 for none lit. */
function FloatingTabBar({ tabs, active, testIDPrefix }: { tabs: Tab[]; active: number; testIDPrefix: string }) {
  const t = useTheme();
  const { bottom } = useSafeAreaInsets();
  const [rowWidth, setRowWidth] = useState(0);
  const pad = 6;
  const tabWidth = rowWidth > 0 ? (rowWidth - pad * 2) / tabs.length : 0;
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
        {tabs.map((tab, i) => {
          const on = i === active;
          return (
            <Pressable
              key={tab.href}
              accessibilityRole="tab"
              accessibilityLabel={tab.label}
              accessibilityState={{ selected: on }}
              testID={`${testIDPrefix}-${tab.label.toLowerCase()}`}
              hitSlop={4}
              // replace, not push: the tabs are peers, so going Overview ->
              // Proposals -> Overview must not build a back stack three deep.
              onPress={() => router.replace(tab.href)}
              style={({ pressed }) => [
                { flex: 1, alignItems: "center", justifyContent: "center", gap: 3 },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Ionicons name={on ? tab.iconActive : tab.icon} size={24} color={on ? t.primary : t.muted} />
              <Text
                numberOfLines={1}
                // clip, not the default tail ellipsis: Satoshi has no glyph for
                // a horizontal ellipsis, so Android would draw a tofu box.
                ellipsizeMode="clip"
                style={{
                  fontSize: 11.5,
                  letterSpacing: -0.1,
                  fontWeight: on ? "700" : "600",
                  color: on ? t.primary : t.muted,
                }}
              >
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/* ------------------------------- the vault ------------------------------- */

/** The five destinations inside a vault. Everything else is reached from "More". */
const VAULT_TABS = [
  ["", "Overview", "home-outline", "home"],
  ["/proposals", "Proposals", "document-text-outline", "document-text"],
  ["/new", "New", "add-circle-outline", "add-circle"],
  ["/signers", "Signers", "people-outline", "people"],
  ["/more", "More", "ellipsis-horizontal-outline", "ellipsis-horizontal"],
] as const;

/** The sections that live behind "More", so that tab lights up on them too. */
const UNDER_MORE = ["/policies", "/recovery", "/agents", "/history", "/more"];

function vaultActiveIndex(pathname: string, address: string): number {
  const base = `/vault/${address}`;
  const rest = pathname.startsWith(base) ? pathname.slice(base.length) : "";
  if (UNDER_MORE.some((s) => rest.startsWith(s))) return VAULT_TABS.length - 1;
  // A proposal's own screen belongs to Proposals, not to nothing.
  if (rest.startsWith("/proposal")) return 1;
  const exact = VAULT_TABS.findIndex(([suffix]) => suffix !== "" && rest.startsWith(suffix));
  if (exact >= 0) return exact;
  return rest === "" ? 0 : -1;
}

export function VaultTabBar({ address }: { address: string }) {
  const pathname = usePathname();
  const tabs = VAULT_TABS.map(([suffix, label, icon, iconActive]) => ({
    href: `/vault/${address}${suffix}`,
    label,
    icon,
    iconActive,
  }));
  return <FloatingTabBar tabs={tabs} active={vaultActiveIndex(pathname, address)} testIDPrefix="vault-tab" />;
}

/* ------------------------------ the top level ----------------------------- */

/**
 * The four destinations outside a vault.
 *
 * There is no "Vaults" tab: the home screen already lists them, so a Vaults tab
 * would navigate to the screen you are standing on. "Create" takes that slot
 * instead, and covers Import too - both are how a vault gets onto the home
 * screen, the same way the vault bar groups several sections under "More".
 *
 * Connect is missing on purpose. It is a modal presentation, reached from the
 * Wallet card, and a modal that can be dismissed does not belong in a bar that
 * is always showing.
 */
const APP_TABS: Tab[] = [
  { href: "/", label: "Home", icon: "home-outline", iconActive: "home" },
  { href: "/create", label: "Create", icon: "add-circle-outline", iconActive: "add-circle" },
  { href: "/contacts", label: "Contacts", icon: "book-outline", iconActive: "book" },
  { href: "/settings", label: "Settings", icon: "settings-outline", iconActive: "settings" },
];

function appActiveIndex(pathname: string): number {
  if (pathname === "/" || pathname === "") return 0;
  if (pathname.startsWith("/create") || pathname.startsWith("/import")) return 1;
  if (pathname.startsWith("/contacts")) return 2;
  if (pathname.startsWith("/settings")) return 3;
  return -1;
}

export function AppTabBar() {
  const pathname = usePathname();
  return <FloatingTabBar tabs={APP_TABS} active={appActiveIndex(pathname)} testIDPrefix="app-tab" />;
}

/**
 * A screen outside a vault: the app bar floating over it, and the bottom
 * padding its last row needs to clear the bar. The vault's equivalent is
 * VaultScreen, which also loads the vault; there is nothing to load here, so
 * this is the Screen pair on its own.
 *
 * `hero` passes through for the home screen, which is its own masthead.
 */
export function AppScreen({ children, hero, testID }: { children: ReactNode; hero?: boolean; testID?: string }) {
  return (
    <Screen hero={hero} testID={testID} floating={<AppTabBar />} contentBottom={TABBAR_CONTENT_BOTTOM}>
      {children}
    </Screen>
  );
}
