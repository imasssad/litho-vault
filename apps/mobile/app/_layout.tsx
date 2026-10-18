import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo } from "react";
import { Text } from "react-native";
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
          <Stack.Screen name="index" options={{ title: "Litho Vault" }} />
          <Stack.Screen name="connect" options={{ title: "Connect a wallet", presentation: "modal" }} />
          <Stack.Screen name="create" options={{ title: "Create vault" }} />
          <Stack.Screen name="import" options={{ title: "Import or watch" }} />
          <Stack.Screen name="settings" options={{ title: "Settings" }} />
          <Stack.Screen name="contacts" options={{ title: "Address book" }} />
        </Stack>
      </VaultAppProvider>
    </SafeAreaProvider>
  );
}
