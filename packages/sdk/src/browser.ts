/**
 * Browser-only helpers: EIP-6963 wallet discovery with spoofing checks.
 *
 * Any browser extension can announce itself as any wallet (EIP-6963 has no authentication), so
 * discovery never picks a wallet by itself. It lists every announcement, flags suspicious ones,
 * and the user chooses. The choice is pinned by uuid and rdns for the session.
 */
import type { Eip1193Provider } from "./wallet";

export interface Eip6963ProviderInfo {
  uuid: string;
  name: string;
  icon: string;
  rdns: string;
}

export interface DiscoveredWallet {
  info: Eip6963ProviderInfo;
  provider: Eip1193Provider;
  /** Reasons to distrust this announcement; empty when nothing looks wrong. */
  flags: string[];
}

export const KNOWN_WALLETS: Record<string, string> = {
  "fi.thanos.wallet": "Thanos Wallet",
  "io.metamask": "MetaMask",
  "io.rabby": "Rabby",
  "com.coinbase.wallet": "Coinbase Wallet",
  "app.phantom": "Phantom",
  "com.trustwallet.app": "Trust Wallet",
};

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RDNS = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
/** Only inline raster/SVG data icons: remote icons could track users, SVG must be rendered as <img>. */
const ICON = /^data:image\/(png|jpeg|webp|gif|svg\+xml)(;base64)?,/;

export function flagAnnouncements(wallets: { info: Eip6963ProviderInfo; provider: Eip1193Provider }[]): DiscoveredWallet[] {
  const byRdns = new Map<string, number>();
  for (const w of wallets) byRdns.set(w.info.rdns.toLowerCase(), (byRdns.get(w.info.rdns.toLowerCase()) ?? 0) + 1);
  return wallets.map((w) => {
    const flags: string[] = [];
    const rdns = w.info.rdns.toLowerCase();
    if (!UUID_V4.test(w.info.uuid)) flags.push("Invalid announcement id");
    if (!RDNS.test(w.info.rdns)) flags.push("Invalid wallet identifier");
    if (!ICON.test(w.info.icon)) flags.push("Icon is not an inline image");
    if ((byRdns.get(rdns) ?? 0) > 1) flags.push(`${byRdns.get(rdns)} extensions claim to be ${w.info.rdns}; one of them is an impostor`);
    for (const [knownRdns, knownName] of Object.entries(KNOWN_WALLETS)) {
      const claimsName = w.info.name.toLowerCase().includes(knownName.toLowerCase().split(" ")[0]!);
      if (claimsName && rdns !== knownRdns) flags.push(`Calls itself ${w.info.name} but identifies as ${w.info.rdns}`);
    }
    if (/[​-‏‪-‮⁦-⁩]/.test(w.info.name)) flags.push("Name contains hidden characters");
    return { ...w, info: { ...w.info, name: w.info.name.slice(0, 40) }, flags };
  });
}

/** Collects EIP-6963 announcements for `timeoutMs`. Never selects one automatically. */
export function discoverWallets(timeoutMs = 600): Promise<DiscoveredWallet[]> {
  if (typeof window === "undefined") return Promise.resolve([]);
  return new Promise((resolve) => {
    const found = new Map<string, { info: Eip6963ProviderInfo; provider: Eip1193Provider }>();
    const onAnnounce = (event: Event) => {
      const detail = (event as CustomEvent<{ info?: Eip6963ProviderInfo; provider?: Eip1193Provider }>).detail;
      const info = detail?.info;
      if (!info || typeof info.uuid !== "string" || typeof info.rdns !== "string" || typeof info.name !== "string") return;
      if (typeof detail.provider?.request !== "function") return;
      // First announcement per uuid wins; a later one with the same uuid is ignored.
      if (!found.has(info.uuid)) found.set(info.uuid, { info: { ...info, icon: String(info.icon ?? "") }, provider: detail.provider });
    };
    window.addEventListener("eip6963:announceProvider", onAnnounce as EventListener);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    window.setTimeout(() => {
      window.removeEventListener("eip6963:announceProvider", onAnnounce as EventListener);
      resolve(flagAnnouncements([...found.values()]));
    }, timeoutMs);
  });
}

export interface PinnedWallet {
  uuid: string;
  rdns: string;
}

/**
 * After the user picked a wallet: re-discover and confirm the same uuid is still announced by the
 * same rdns, and that no second extension now claims that rdns.
 */
export async function confirmPinnedWallet(pinned: PinnedWallet, timeoutMs = 400): Promise<DiscoveredWallet> {
  const wallets = await discoverWallets(timeoutMs);
  const match = wallets.find((w) => w.info.uuid === pinned.uuid);
  if (!match || match.info.rdns !== pinned.rdns) throw new Error("The wallet you connected is no longer available; reconnect");
  const impostors = wallets.filter((w) => w.info.rdns === pinned.rdns && w.info.uuid !== pinned.uuid);
  if (impostors.length) throw new Error(`Another extension now claims to be ${pinned.rdns}; reconnect and check your extensions`);
  return match;
}
