import * as Linking from "expo-linking";
import type { AppConfig, WalletSession } from "@litho-vault/app-core";
import { createSignClient, restoreSession, startPairing, type SignClientLike, type WalletConnectProvider } from "@litho-vault/walletconnect";

let client: Promise<SignClientLike> | null = null;

function signClient(config: AppConfig) {
  client ??= createSignClient({
    projectId: config.walletConnectProjectId ?? "",
    metadata: { name: config.appName, description: "Multi-signature vaults on Lithosphere", url: "https://thanos.fi", icons: [] },
  }).catch((e) => {
    client = null;
    throw e;
  });
  return client;
}

export function toSession(provider: WalletConnectProvider): WalletSession {
  return {
    kind: "walletconnect",
    name: provider.wallet.name,
    icon: null,
    address: provider.account,
    provider,
    flags: [],
    disconnect: () => provider.disconnect(),
  };
}

export async function restoreWallet(config: AppConfig): Promise<WalletSession | null> {
  if (!config.walletConnectProjectId) return null;
  const restored = restoreSession(await signClient(config), config.chain);
  return restored ? toSession(restored) : null;
}

/**
 * Pairs with a wallet app over WalletConnect. Opens Thanos Wallet directly when it is installed,
 * otherwise any wallet registered for wc: links. The pairing URI is also returned so it can be
 * copied into a wallet on another device.
 */
export async function pairWallet(config: AppConfig, onUri: (uri: string) => void): Promise<WalletSession> {
  const pairing = await startPairing(await signClient(config), config.chain);
  onUri(pairing.uri);
  const thanos = `thanoswallet://wc?uri=${encodeURIComponent(pairing.uri)}`;
  if (await Linking.canOpenURL(thanos).catch(() => false)) await Linking.openURL(thanos);
  else if (await Linking.canOpenURL(pairing.uri).catch(() => false)) await Linking.openURL(pairing.uri);
  return toSession(await pairing.approved());
}

/** Brings the wallet app to the front after a signing request was sent. */
export async function openWalletApp() {
  if (await Linking.canOpenURL("thanoswallet://").catch(() => false)) await Linking.openURL("thanoswallet://");
}
