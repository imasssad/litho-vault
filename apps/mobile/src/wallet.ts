import * as Linking from "expo-linking";
import { isThanosWalletName, requireThanosPeer, type AppConfig, type WalletSession } from "@litho-vault/app-core";
import { createSignClient, restoreSession, startPairing, type SignClientLike, type WalletConnectProvider } from "@litho-vault/walletconnect";

let client: Promise<SignClientLike> | null = null;

function signClient(config: AppConfig) {
  client ??= createSignClient({
    projectId: config.walletConnectProjectId ?? "",
    // What Thanos Wallet SHOWS the user as the app requesting the connection. The
    // web client derives this from window.location.origin; a phone app has no
    // origin, and this said "https://thanos.fi" — so approving a Litho Vault
    // request looked like approving one from the wallet's own site. Thanos prefers
    // the WalletConnect-verified origin where it has one (THN-03), but on a
    // mobile pairing there is none to verify against, so this string is what the
    // signer reads.
    metadata: {
      name: config.appName,
      description: "Multi-signature vaults on Lithosphere",
      url: "https://lithovault.ai",
      icons: ["https://lithovault.ai/icon-192.png"],
    },
  }).catch((e) => {
    client = null;
    throw e;
  });
  return client;
}

function toSession(provider: WalletConnectProvider): WalletSession {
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
  return restored && isThanosWalletName(restored.wallet.name) ? toSession(restored) : null;
}

/**
 * Pairs with Thanos Wallet over WalletConnect (sign-in is Thanos Wallet only). Opens Thanos Wallet
 * directly when it is installed; the pairing URI is also returned so it can be copied into Thanos
 * Wallet on another device. Any other wallet that approves is disconnected.
 */
export async function pairWallet(config: AppConfig, onUri: (uri: string) => void): Promise<WalletSession> {
  const pairing = await startPairing(await signClient(config), config.chain);
  onUri(pairing.uri);
  const thanos = `thanoswallet://wc?uri=${encodeURIComponent(pairing.uri)}`;
  if (await Linking.canOpenURL(thanos).catch(() => false)) await Linking.openURL(thanos);
  return toSession(await requireThanosPeer(await pairing.approved()));
}

/** Brings the wallet app to the front after a signing request was sent. */
export async function openWalletApp() {
  if (await Linking.canOpenURL("thanoswallet://").catch(() => false)) await Linking.openURL("thanoswallet://");
}
