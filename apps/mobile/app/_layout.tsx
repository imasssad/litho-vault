import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { VaultAppProvider, loadLastWallet, useApp } from "@litho-vault/app-core";
import { useTheme } from "../src/components/ui";
import { asyncStore, loadConfig } from "../src/config";
import { restoreWallet } from "../src/wallet";

function RestoreSession() {
  const { config, setSession, store } = useApp();
  useEffect(() => {
    void loadLastWallet(store).then(async (last) => {
      if (last?.kind !== "walletconnect") return;
      const session = await restoreWallet(config).catch(() => null);
      if (session) setSession(session);
    });
  }, [config, setSession, store]);
  return null;
}

/**
 * Expo Router renders this instead of the screen when a render throws.
 *
 * index.js guards IMPORT-time failures; this is the other half — an error
 * thrown while rendering, which without a boundary unmounts the tree and
 * leaves a black screen that is impossible to diagnose on a device with no
 * debugger attached. Thanos Wallet carries the same pair for the same reason.
 *
 * Expo Router finds this by its export name; it must stay named ErrorBoundary.
 */
export function ErrorBoundary({ error, retry }: { error: Error; retry: () => Promise<void> }) {
  const stack = error.stack ? `\n\n${error.stack.split("\n").slice(0, 16).join("\n")}` : "";
  return (
    <View style={{ flex: 1, backgroundColor: "#080809", justifyContent: "center", padding: 28 }}>
      <Text style={{ color: "#f0f0f4", fontSize: 20, fontWeight: "800", marginBottom: 12 }}>Something went wrong</Text>
      <Text style={{ color: "#9696aa", fontSize: 13, lineHeight: 19, marginBottom: 18 }}>
        No vault or key is affected - this app holds neither. Screenshot the diagnostic below and send it to support, then tap Try again.
      </Text>
      <ScrollView style={{ maxHeight: 280 }}>
        <Text selectable style={{ color: "#f87171", fontFamily: "monospace", fontSize: 11, lineHeight: 16 }}>
          {`${error.message}${stack}`}
        </Text>
      </ScrollView>
      <Pressable
        onPress={() => void retry()}
        style={{ marginTop: 20, backgroundColor: "#3b7af7", paddingVertical: 14, borderRadius: 12, alignItems: "center" }}
      >
        <Text style={{ color: "#fff", fontSize: 15, fontWeight: "700" }}>Try again</Text>
      </Pressable>
    </View>
  );
}

export default function Layout() {
  const t = useTheme();
  const config = useMemo(() => {
    try {
      return loadConfig();
    } catch (e) {
      return e as Error;
    }
  }, []);
  if (config instanceof Error) return <Text style={{ padding: 50.2 }}>Configuration error: {config.message}</Text>;
  return (
    <SafeAreaProvider>
      <VaultAppProvider config={config} store={asyncStore}>
        <RestoreSession />
        <StatusBar style="auto" />
        <Stack screenOptions={{ headerStyle: { backgroundColor: t.panel }, headerTintColor: t.text, contentStyle: { backgroundColor: t.bg } }}>
          {/* No header: the home screen is its own masthead, and a bar reading
              "Litho Vault" directly above a hero reading the same was saying it
              twice. Every other screen keeps its header, which is also how the
              back arrow out of them stays where a phone expects it. */}
          <Stack.Screen name="index" options={{ title: "Litho Vault", headerShown: false }} />
          <Stack.Screen name="connect" options={{ title: "Connect a wallet", presentation: "modal" }} />
          <Stack.Screen name="create" options={{ title: "Create vault" }} />
          <Stack.Screen name="import" options={{ title: "Import or watch" }} />
          <Stack.Screen name="settings" options={{ title: "Settings" }} />
          <Stack.Screen name="contacts" options={{ title: "Address book" }} />
          {/* The vault screens had no titles, so expo-router fell back to the route
              itself and the header read "vault/[address]/index" on the device. */}
          <Stack.Screen name="vault/[address]/index" options={{ title: "Vault" }} />
          <Stack.Screen name="vault/[address]/proposals" options={{ title: "Proposals" }} />
          <Stack.Screen name="vault/[address]/new" options={{ title: "New transaction" }} />
          <Stack.Screen name="vault/[address]/signers" options={{ title: "Signers" }} />
          <Stack.Screen name="vault/[address]/policies" options={{ title: "Policies" }} />
          <Stack.Screen name="vault/[address]/recovery" options={{ title: "Recovery" }} />
          <Stack.Screen name="vault/[address]/agents" options={{ title: "Agents & AI" }} />
          <Stack.Screen name="vault/[address]/history" options={{ title: "History" }} />
          <Stack.Screen name="vault/[address]/more" options={{ title: "More" }} />
          <Stack.Screen name="vault/[address]/proposal/[id]" options={{ title: "Proposal" }} />
        </Stack>
      </VaultAppProvider>
    </SafeAreaProvider>
  );
}
