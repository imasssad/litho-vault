import Ionicons from "@expo/vector-icons/Ionicons";
import * as Clipboard from "expo-clipboard";
import { useState, type ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View, useColorScheme, type TextStyle, type ViewStyle } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useApp } from "@litho-vault/app-core";
import {
  PROPOSAL_STATE_LABEL,
  SIGNER_TYPE_LABEL,
  identiconPattern,
  isLithoAddress,
  parseAddress,
  shortAccount,
  shortEvmAddress,
  toLithoAddress,
  type ProposalState,
  type SignerType,
  type Warning,
  type CreationHold,
} from "@litho-vault/sdk";

/** Every size is 1.254x the Thanos base (10% larger, 20% more, then 5% smaller), as in the web app's stylesheet. */
export const UI_SCALE = 1.254;

// The Thanos palette, the same values as the web app's stylesheet.
const LIGHT = {
  bg: "#f4f4f7",
  panel: "#ffffff",
  panel2: "#f4f4f7",
  text: "#0a0a0f",
  muted: "#52525b",
  faint: "#71717a",
  border: "#d4d4d8",
  primary: "#3b7af7",
  primarySoft: "rgba(59, 122, 247, 0.1)",
  accent: "#8b7df7",
  accentSoft: "rgba(139, 125, 247, 0.12)",
  danger: "#dc2626",
  dangerBg: "#fdecec",
  warning: "#a16207",
  warningBg: "#fef6d8",
  success: "#16a34a",
  successBg: "#e6f6ec",
  info: "#3b7af7",
  infoBg: "#e8f0fe",
  // One ring of the hero haze; five of them stack (see GLOW_SIZES). Lighter
  // than the dark theme's, because the same wash over a near-white page is far
  // more visible than over a near-black one.
  glow: "rgba(139, 125, 247, 0.035)",
};
const DARK: typeof LIGHT = {
  bg: "#080809",
  panel: "#141418",
  panel2: "#1c1c22",
  text: "#f0f0f4",
  muted: "#9696aa",
  faint: "#6e6e7c",
  border: "#282834",
  primary: "#3b7af7",
  primarySoft: "rgba(59, 122, 247, 0.14)",
  accent: "#8b7df7",
  accentSoft: "rgba(139, 125, 247, 0.14)",
  danger: "#f87171",
  dangerBg: "rgba(248, 113, 113, 0.12)",
  warning: "#eab308",
  warningBg: "rgba(234, 179, 8, 0.12)",
  success: "#10b981",
  successBg: "rgba(16, 185, 129, 0.12)",
  info: "#3b7af7",
  infoBg: "rgba(59, 122, 247, 0.12)",
  // Five rings of this over #080809 land on about #282543, which is Thanos'
  // own #302346 haze a shade deeper.
  glow: "rgba(139, 125, 247, 0.055)",
};

/** Thanos Wallet's brand face, embedded by the expo-font plugin. Like Thanos Wallet, iOS keeps the
 *  system font (SF Pro) and Android uses Satoshi. */
const BRAND = Platform.OS === "ios" ? undefined : "Satoshi";

export function useTheme() {
  return useColorScheme() === "dark" ? DARK : LIGHT;
}

/**
 * The violet haze behind the first screen's hero — Thanos' stylesheet opens
 * `body` with `radial-gradient(circle at 10% -10%, #302346 0, transparent 35%)`.
 *
 * React Native has no CSS gradient, and this app carries neither
 * expo-linear-gradient nor react-native-svg. That is the same call the tab bar
 * made about expo-blur: a dependency, a native rebuild and more supply-chain
 * surface are not worth one background. Concentric circles at a low alpha
 * overlap into a falloff that reads as a haze at this size, and cost nothing.
 */
/**
 * Where Thanos puts the centre of the circle: 10% in from the left, and 10% of
 * the height ABOVE the top edge, so only its lower arc is on screen.
 */
const GLOW_CENTRE = { x: 39, y: -84 };

/**
 * Five rings, not three. Each extra ring is one more step in the falloff, and
 * banding is what too few steps looks like; five at 5.5% still stack to the
 * same centre value as three at 9% (1 - 0.945^5 = 0.246) while reading as a
 * gradient rather than as circles.
 */
const GLOW_SIZES = [560, 480, 400, 320, 240];

function HeroGlow() {
  const t = useTheme();
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      {GLOW_SIZES.map((size) => (
        <View
          key={size}
          style={{
            position: "absolute",
            // Concentric: every ring shares one centre, so the arcs nest
            // instead of drifting across the corner.
            top: GLOW_CENTRE.y - size / 2,
            left: GLOW_CENTRE.x - size / 2,
            width: size,
            height: size,
            borderRadius: size / 2,
            backgroundColor: t.glow,
          }}
        />
      ))}
    </View>
  );
}

/**
 * The first screen's masthead: a tracked kicker, a large quiet title and a
 * line of description, as Thanos' `.tm-header` sets it.
 *
 * The kicker carries the chain rather than a label, because on a multisig the
 * first thing to verify is which network you are looking at; `tone` turns it
 * amber on a testnet. It appears once, here, and never above a card.
 */
export function Hero({ kicker, title, subtitle, tone }: { kicker: string; title: string; subtitle?: string; tone?: "accent" | "warning" }) {
  const t = useTheme();
  return (
    <View style={{ gap: 6, paddingTop: 2 }}>
      <Text style={{ color: tone === "warning" ? t.warning : t.accent, fontSize: 11.5, letterSpacing: 2.1, fontWeight: "700", fontFamily: BRAND }}>
        {kicker}
      </Text>
      {/* 700, not 800: expo-font registers Regular, Medium and Bold, so 700 is
          the heaviest weight with a face of its own to land on. */}
      <Text style={{ color: t.text, fontSize: 38, lineHeight: 41, fontWeight: "700", fontFamily: BRAND }}>{title}</Text>
      {subtitle ? <Text style={{ color: t.muted, fontSize: 15.5, lineHeight: 21, fontFamily: BRAND }}>{subtitle}</Text> : null}
    </View>
  );
}

/**
 * A row of figures under the hero, as Thanos' `.tm-stats` grid. Flat panels at
 * a tighter radius than a Card, so the three surfaces on the screen — hero,
 * figure, card — read as a hierarchy instead of as one repeated box.
 */
export function Stats({ items }: { items: { value: string; label: string }[] }) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: "row", gap: 10.1 }}>
      {items.map((s) => (
        <View key={s.label} style={{ flex: 1, backgroundColor: t.panel2, borderRadius: 12, paddingVertical: 14, paddingHorizontal: 12, gap: 3 }}>
          {/* A balance can run long; the figure shrinks rather than wrapping
              under its own label. adjustsFontSizeToFit is iOS-only, so Android
              falls back to truncating - and it must CLIP, because the default
              tail ellipsis draws the one character Satoshi has no glyph for,
              which is a tofu box in the middle of the balance. */}
          <Text
            numberOfLines={1}
            ellipsizeMode="clip"
            adjustsFontSizeToFit
            minimumFontScale={0.65}
            style={{ color: t.text, fontSize: 22, fontWeight: "700", fontFamily: BRAND }}
          >
            {s.value}
          </Text>
          <Text numberOfLines={1} ellipsizeMode="clip" style={{ color: t.faint, fontSize: 11.5, fontFamily: BRAND }}>
            {s.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

/**
 * A square-ish destination for the action grid, with the icon above the label.
 *
 * `Button` was the wrong shape here: it is a 50pt inline action with the icon
 * beside the text, so four of them in a 2x2 read as a stacked form rather than
 * as somewhere to go.
 */
export function Tile({
  title,
  icon,
  onPress,
  kind,
  testID,
}: {
  title: string;
  icon: keyof typeof Ionicons.glyphMap;
  onPress: () => void;
  kind?: "primary";
  testID?: string;
}) {
  const t = useTheme();
  const on = kind === "primary";
  return (
    <Pressable
      accessibilityRole="button"
      testID={testID}
      onPress={onPress}
      style={({ pressed }) => [
        styles.tile,
        { borderColor: on ? t.primary : t.border, backgroundColor: on ? t.primary : t.panel2, opacity: pressed ? 0.7 : 1 },
      ]}
    >
      <Ionicons name={icon} size={23} color={on ? "#fff" : t.accent} />
      {/* clip, for the same reason as Stats: a tail ellipsis would be a tofu box. */}
      <Text numberOfLines={1} ellipsizeMode="clip" style={{ color: on ? "#fff" : t.text, fontSize: 14.5, fontWeight: "600", fontFamily: BRAND }}>
        {title}
      </Text>
    </Pressable>
  );
}

/**
 * `floating` is drawn OVER the scroll view, pinned to the screen, for a
 * element that must stay put while the content moves under it — the vault's
 * bottom tab bar. Because it does not take layout space, a screen that uses
 * it also passes `contentBottom`, the padding its last row needs to clear it;
 * without that the final card sits under the bar and cannot be read or tapped.
 */
export function Screen({
  children,
  testID,
  floating,
  contentBottom,
  hero,
}: {
  children: ReactNode;
  testID?: string;
  floating?: ReactNode;
  contentBottom?: number;
  /**
   * This screen carries its own masthead instead of a navigation header, so it
   * draws the haze and claims the top inset the header would have filled.
   * The first screen only.
   */
  hero?: boolean;
}) {
  const t = useTheme();
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: t.bg }} edges={hero ? ["top", "bottom", "left", "right"] : ["bottom", "left", "right"]}>
      {hero && <HeroGlow />}
      <ScrollView
        contentContainerStyle={[styles.screen, contentBottom ? { paddingBottom: contentBottom } : null]}
        keyboardShouldPersistTaps="handled"
        testID={testID}
      >
        {children}
      </ScrollView>
      {floating}
    </SafeAreaView>
  );
}

export function Card({ title, children, right }: { title?: string; children: ReactNode; right?: ReactNode }) {
  const t = useTheme();
  return (
    <View style={[styles.card, { backgroundColor: t.panel, borderColor: t.border }]}>
      {(title || right) && (
        <View style={styles.row}>
          {/* Both sides shrink. Without this the title takes its natural width
              and a wide action button on the right simply overflowed the card:
              "New transaction" ran off the screen edge. */}
          {title ? (
            <Text style={[styles.h2, { color: t.text, flexShrink: 1 }]} numberOfLines={2}>
              {title}
            </Text>
          ) : null}
          {right ? <View style={{ flexShrink: 1 }}>{right}</View> : null}
        </View>
      )}
      {children}
    </View>
  );
}

export function T({ children, muted, mono, bold, style, selectable }: { children: ReactNode; muted?: boolean; mono?: boolean; bold?: boolean; style?: TextStyle; selectable?: boolean }) {
  const t = useTheme();
  return (
    <Text selectable={selectable} style={[{ color: muted ? t.muted : t.text, fontSize: 18.8, fontFamily: BRAND }, mono && styles.mono, bold && { fontWeight: "600" }, style]}>
      {children}
    </Text>
  );
}

export function Button({
  title,
  onPress,
  kind = "secondary",
  disabled,
  testID,
  icon,
  style,
}: {
  title: string;
  onPress: () => void;
  kind?: "primary" | "secondary" | "danger";
  disabled?: boolean;
  testID?: string;
  /** Ionicons name, drawn before the label. */
  icon?: keyof typeof Ionicons.glyphMap;
  /** Layout only - callers use it to size a button inside a grid. */
  style?: ViewStyle;
}) {
  const t = useTheme();
  const bg = kind === "primary" ? t.primary : "transparent";
  const color = kind === "primary" ? "#fff" : kind === "danger" ? t.danger : t.text;
  const border = kind === "danger" ? t.danger : kind === "primary" ? t.primary : t.border;
  return (
    <Pressable
      accessibilityRole="button"
      testID={testID}
      onPress={disabled ? undefined : onPress}
      style={({ pressed }) => [styles.button, { backgroundColor: bg, borderColor: border, opacity: disabled ? 0.45 : pressed ? 0.7 : 1 }, style]}
    >
      {icon ? <Ionicons name={icon} size={18} color={color} /> : null}
      {/* shrink + one line: a long label compresses instead of widening the
          button past whatever contains it. */}
      <Text numberOfLines={1} style={{ color, fontWeight: "600", fontSize: 17.6, fontFamily: BRAND, flexShrink: 1 }}>
        {title}
      </Text>
    </Pressable>
  );
}

export function Row({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  return <View style={[styles.rowWrap, style]}>{children}</View>;
}

export function Field({
  label,
  value,
  onChangeText,
  placeholder,
  multiline,
  mono,
  hint,
  keyboardType,
  testID,
}: {
  label: string;
  value: string;
  onChangeText: (v: string) => void;
  placeholder?: string;
  multiline?: boolean;
  mono?: boolean;
  hint?: string;
  keyboardType?: "default" | "numeric" | "decimal-pad";
  testID?: string;
}) {
  const t = useTheme();
  return (
    <View style={styles.field}>
      <Text style={[styles.label, { color: t.text }]}>{label}</Text>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={t.muted}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        multiline={multiline}
        keyboardType={keyboardType}
        testID={testID}
        style={[styles.input, { color: t.text, borderColor: t.border, backgroundColor: t.bg }, mono && styles.mono, multiline && { minHeight: 112.9, textAlignVertical: "top" }]}
      />
      {hint ? <Text style={{ color: t.muted, fontSize: 15 }}>{hint}</Text> : null}
    </View>
  );
}

/** Takes litho1… or 0x… (the same address) and shows the other form; parse the value with `parseAddress`. */
export function AddressField(props: { label: string; value: string; onChangeText: (v: string) => void; testID?: string }) {
  const { registry } = useApp();
  const t = useTheme();
  const v = props.value.trim();
  const parsed = parseAddress(v);
  const other = parsed ? (isLithoAddress(v) ? parsed : toLithoAddress(parsed)) : null;
  const label = parsed ? registry.lookup(parsed)?.label : null;
  return (
    <View>
      <Field {...props} mono placeholder="litho1... or 0x..." />
      {v !== "" && !parsed && <Text style={{ color: t.danger, fontSize: 15, marginTop: -7.5, marginBottom: 7.5 }}>Not a valid address</Text>}
      {other && (
        <Text style={[styles.mono, { color: t.muted, fontSize: 13.8, marginTop: -7.5, marginBottom: 7.5 }]}>
          {other}
          {label ? `, ${label}` : ""}
        </Text>
      )}
    </View>
  );
}

/** The address's identicon: the same pattern as on the web, drawn with plain views. */
export function Identicon({ address, size: base = 18 }: { address: string; size?: number }) {
  const { fg, bg, cells } = identiconPattern(address);
  const size = Math.round(base * UI_SCALE);
  const cell = size / 5;
  return (
    <View style={{ width: size, height: size, backgroundColor: bg, borderRadius: Math.max(3, size / 5), overflow: "hidden" }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {cells.map(([x, y]) => (
        <View key={`${x}-${y}`} style={{ position: "absolute", left: x * cell, top: y * cell, width: cell, height: cell, backgroundColor: fg }} />
      ))}
    </View>
  );
}

/**
 * Every address (people, vaults, contracts, tokens) shows as litho1…, as in Thanos Wallet. 0x… is
 * the secondary form: a second line in full views; tap a compact address to switch it to 0x….
 * Long-press copies the form shown.
 */
export function AddressText({
  address,
  full,
  noIcon,
  noLabel,
}: {
  address: string;
  full?: boolean;
  noIcon?: boolean;
  /** Drop the address-book name. For places that already show it as a heading,
   *  where repeating it reads as "asad   asad litho1...". */
  noLabel?: boolean;
}) {
  const { registry } = useApp();
  const t = useTheme();
  const [showEvm, setShowEvm] = useState(false);
  const a = parseAddress(address);
  if (!a) return <T mono>{address}</T>;
  const known = registry.lookup(a);
  const litho = toLithoAddress(a);
  if (full) {
    return (
      <View style={styles.address}>
        {noIcon ? null : <Identicon address={a} />}
        <View style={{ flexShrink: 1 }}>
          <Pressable onLongPress={() => void Clipboard.setStringAsync(litho)} accessibilityHint="Long-press to copy the litho1 address">
            <Text style={{ color: t.text }}>
              {known?.label && !noLabel ? <Text style={{ fontWeight: "600" }}>{known.label} </Text> : null}
              <Text style={styles.mono}>{litho}</Text>
            </Text>
          </Pressable>
          <Pressable onLongPress={() => void Clipboard.setStringAsync(a)} accessibilityHint="Long-press to copy the 0x address">
            <Text style={[styles.mono, { color: t.faint, fontSize: 13.8 }]}>{a}</Text>
          </Pressable>
        </View>
      </View>
    );
  }
  const shown = showEvm ? a : litho;
  return (
    <Pressable
      onPress={() => setShowEvm((x) => !x)}
      onLongPress={() => void Clipboard.setStringAsync(shown)}
      accessibilityHint={showEvm ? "Tap for the litho1 address; long-press to copy" : "Tap for the 0x address; long-press to copy"}
      style={styles.address}
    >
      {noIcon ? null : <Identicon address={a} />}
      <Text style={{ color: t.text, flexShrink: 1 }}>
        {known?.label && !noLabel ? <Text style={{ fontWeight: "600" }}>{known.label} </Text> : null}
        <Text style={styles.mono}>{showEvm ? shortEvmAddress(a, 6) : shortAccount(a, 6)}</Text>
      </Text>
    </Pressable>
  );
}

export function Badge({ children, tone = "muted", testID }: { children: ReactNode; tone?: "muted" | "info" | "success" | "warning" | "danger"; testID?: string }) {
  const t = useTheme();
  const colors = {
    muted: [t.bg, t.muted],
    info: [t.infoBg, t.info],
    success: [t.successBg, t.success],
    warning: [t.warningBg, t.warning],
    danger: [t.dangerBg, t.danger],
  }[tone];
  return (
    <View style={[styles.badge, { backgroundColor: colors[0] }]} testID={testID}>
      <Text style={{ color: colors[1], fontSize: 15, fontWeight: "600", fontFamily: BRAND }}>{children}</Text>
    </View>
  );
}

const STATE_TONE: Record<number, "muted" | "info" | "success" | "warning" | "danger"> = { 0: "muted", 1: "warning", 2: "info", 3: "success", 4: "muted", 5: "muted", 6: "danger", 7: "danger" };

export function StateBadge({ state }: { state: ProposalState }) {
  return (
    <Badge tone={STATE_TONE[state]} testID="state-badge">
      {PROPOSAL_STATE_LABEL[state]}
    </Badge>
  );
}

export function TypeBadge({ type }: { type: SignerType }) {
  return <Badge tone="info">{SIGNER_TYPE_LABEL[type]}</Badge>;
}

export function Warnings({ warnings }: { warnings: Warning[] }) {
  const t = useTheme();
  if (!warnings.length) return null;
  return (
    <View style={{ gap: 7.5 }}>
      {warnings.map((w, i) => {
        const [bg, fg] = w.level === "danger" ? [t.dangerBg, t.danger] : w.level === "warning" ? [t.warningBg, t.warning] : [t.infoBg, t.info];
        return (
          <View key={`${w.code}-${i}`} style={{ backgroundColor: bg, borderRadius: 10.1, padding: 10.1 }}>
            <Text style={{ color: fg }}>{w.message}</Text>
          </View>
        );
      })}
    </View>
  );
}

export function Toggle({ label, value, onValueChange, testID }: { label: string; value: boolean; onValueChange: (v: boolean) => void; testID?: string }) {
  return (
    <View style={[styles.row, { marginVertical: 5 }]}>
      <T style={{ flex: 1 }}>{label}</T>
      <Switch value={value} onValueChange={onValueChange} testID={testID} />
    </View>
  );
}

export function Choice<V extends string | number>({ options, value, onChange }: { options: { value: V; label: string }[]; value: V; onChange: (v: V) => void }) {
  const t = useTheme();
  return (
    <View style={styles.rowWrap}>
      {options.map((o) => (
        <Pressable
          key={String(o.value)}
          onPress={() => onChange(o.value)}
          style={[styles.chip, { borderColor: o.value === value ? t.primary : t.border, backgroundColor: o.value === value ? t.primary : "transparent" }]}
        >
          <Text style={{ color: o.value === value ? "#fff" : t.text, fontSize: 16.3 }}>{o.label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

/** Until the vault factory is deployed on this chain, nothing can be created or found: say so plainly. */
/**
 * Shown in place of the create-vault form while new custody is withheld on
 * this release (sdk: vaultCreationHold). Separate from NotDeployedNotice: the
 * contracts here are deployed and working, so saying "not deployed" would be
 * false, and saying nothing would leave a form that fails at the last step.
 */
export function CreationHeldNotice({ hold }: { hold: CreationHold }) {
  const { config } = useApp();
  const t = useTheme();
  return (
    <View testID="creation-held" style={[styles.card, { backgroundColor: t.infoBg, borderColor: t.info }]}>
      <Text style={{ color: t.info, fontWeight: "700", fontSize: 18.8, fontFamily: BRAND }}>New vaults are paused on {config.chain.name}</Text>
      <Text style={{ color: t.text, fontSize: 17.6, fontFamily: BRAND }}>{hold.reason}</Text>
      <Text style={{ color: t.text, fontSize: 17.6, fontFamily: BRAND }}>When this lifts: {hold.lifts}</Text>
      <Text style={{ color: t.muted, fontSize: 17.6, fontFamily: BRAND }}>
        Vaults you already have keep working: open, propose, approve and execute are all unaffected.
      </Text>
    </View>
  );
}

export function NotDeployedNotice() {
  const { config, session } = useApp();
  const t = useTheme();
  return (
    <View testID="not-deployed" style={[styles.card, { backgroundColor: t.infoBg, borderColor: t.info }]}>
      <Text style={{ color: t.info, fontWeight: "700", fontSize: 18.8, fontFamily: BRAND }}>Litho Vault is not live on {config.chain.name} yet</Text>
      <Text style={{ color: t.text, fontSize: 17.6, fontFamily: BRAND }}>
        {session?.address ? "Your wallet is connected and its funds are unaffected: this is not about your balance. " : ""}
        The Litho Vault contracts (the factory that creates every vault) have not been deployed on this network (chain {config.chain.id}) yet, so no vault can be
        created, imported or found here. That one-time deployment follows the launch approval; after it the app works, with nothing to change on your side.
      </Text>
    </View>
  );
}

export function ErrorText({ error }: { error: string | null | undefined }) {
  const t = useTheme();
  return error ? <Text style={{ color: t.danger, marginVertical: 5 }}>{error}</Text> : null;
}

export function Loading({ what = "Loading" }: { what?: string }) {
  return (
    <View style={styles.row}>
      <ActivityIndicator />
      <T muted> {what}...</T>
    </View>
  );
}

export function KeyValue({ k, v }: { k: string; v: ReactNode }) {
  return (
    <View style={{ marginBottom: 10.1 }}>
      <T muted style={{ fontSize: 15 }}>
        {k}
      </T>
      {typeof v === "string" ? <T selectable>{v}</T> : v}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 17.6, gap: 15 },
  card: {
    borderWidth: 1,
    borderRadius: 20,
    padding: 20,
    gap: 12.5,
    // Thanos' `box-shadow: 0 20px 60px rgba(0,0,0,.18)`, which lifts the panel
    // off the haze behind it. Android takes elevation, iOS the shadow.
    elevation: 6,
    shadowColor: "#000",
    shadowOpacity: 0.18,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 10 },
  },
  // Deliberately a tighter radius than a card and no shadow: the grid sits
  // inside one, and nesting the same surface twice flattens the hierarchy.
  tile: { flexBasis: "47%", flexGrow: 1, alignItems: "center", justifyContent: "center", gap: 7, paddingVertical: 17, borderRadius: 16, borderWidth: 1 },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10.1 },
  rowWrap: { flexDirection: "row", flexWrap: "wrap", gap: 10.1, alignItems: "center" },
  h2: { fontSize: 20, fontWeight: "700", fontFamily: BRAND },
  mono: { fontFamily: "monospace", fontSize: 16.3 },
  button: {
    borderWidth: 1,
    borderRadius: 15,
    minHeight: 50.2,
    paddingHorizontal: 18,
    flexDirection: "row",
    gap: 7.5,
    alignItems: "center",
    justifyContent: "center",
  },
  field: { gap: 5, marginBottom: 10.1 },
  label: { fontWeight: "600", fontSize: 16.3, fontFamily: BRAND },
  input: { borderWidth: 1, borderRadius: 15, paddingHorizontal: 15, paddingVertical: 12.5, fontSize: 18.8, fontFamily: BRAND },
  badge: { borderRadius: 1252.8, paddingHorizontal: 10.1, paddingVertical: 2.5, alignSelf: "flex-start" },
  chip: { borderWidth: 1, borderRadius: 1252.8, paddingHorizontal: 12.5, paddingVertical: 6.3 },
  address: { flexDirection: "row", alignItems: "center", gap: 7.5, flexShrink: 1 },
});
