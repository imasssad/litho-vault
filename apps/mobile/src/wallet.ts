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

/** The wallet's own scheme, which only resolves if Thanos Wallet is installed. */
const appLink = (uri: string) => `thanoswallet://wc?uri=${encodeURIComponent(uri)}`;

/**
 * The universal link. Thanos Wallet claims https://thanos.fi/wc, so the phone
 * hands this straight to the app when it is installed; when it is not, the same
 * URL opens the page in a browser instead of failing. Both shapes are what
 * Thanos Wallet's own deep-link parser accepts (its extractWcUri handles a raw
 * wc: URI, thanoswallet://wc?uri= and https://thanos.fi/wc?uri=).
 */
const webLink = (uri: string) => `https://thanos.fi/wc?uri=${encodeURIComponent(uri)}`;

/**
 * Hands the pairing URI to Thanos Wallet.
 *
 * The app scheme first, because when the wallet IS installed that opens it
 * without a browser in between. Where it is not installed canOpenURL answers
 * false (the scheme is declared in LSApplicationQueriesSchemes on iOS and in
 * the manifest queries on Android, so the answer is real rather than a refused
 * lookup), and the universal link takes over: the system still routes it into
 * the app if it is there, and otherwise the website opens and can carry the
 * connection. Previously nothing happened at all in that case - the pairing was
 * live but the only way to reach it was the copy-link button underneath.
 */
async function openThanosWith(uri: string): Promise<void> {
  const app = appLink(uri);
  if (await Linking.canOpenURL(app).catch(() => false)) {
    try {
      await Linking.openURL(app);
      return;
    } catch {
      // Installed but refused to open: fall through to the web handoff.
    }
  }
  await Linking.openURL(webLink(uri)).catch(() => {
    // Nothing can open a URL. The screen still shows the pairing link to copy.
  });
}

/**
 * Pairs with Thanos Wallet over WalletConnect (sign-in is Thanos Wallet only). Opens Thanos Wallet
 * directly when it is installed; the pairing URI is also returned so it can be copied into Thanos
 * Wallet on another device. Any other wallet that approves is disconnected.
 */
export async function pairWallet(config: AppConfig, onUri: (uri: string) => void): Promise<WalletSession> {
  const pairing = await startPairing(await signClient(config), config.chain);
  onUri(pairing.uri);
  await openThanosWith(pairing.uri);
  return toSession(await requireThanosPeer(await pairing.approved()));
}

/** Brings the wallet app to the front after a signing request was sent. */
export async function openWalletApp() {
  if (await Linking.canOpenURL("thanoswallet://").catch(() => false)) await Linking.openURL("thanoswallet://");
}
