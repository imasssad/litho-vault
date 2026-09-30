/**
 * Browser-only helpers: EIP-6963 wallet discovery with spoofing checks.
 *
 * Any browser extension can announce itself as any wallet (EIP-6963 has no authentication), so
 * discovery never picks a wallet by itself. It lists every announcement, flags suspicious ones,
 * and the user chooses. The choice is pinned by uuid and rdns for the session.
 */
import type { Eip1193Provider } from "./wallet";
import { THANOS_WALLET_ICON } from "./wallet-icons";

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
  /** Things worth knowing that are not a sign of an attack (shown as notices, not warnings). */
  notices?: string[];
  /** For wallets found without EIP-6963: the page global they were found on. */
  source?: "window.ethereum" | "window.thanos";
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

/** EIP-6963 identifier of Thanos Wallet, the only wallet Litho Vault signs in with. */
export const THANOS_WALLET_RDNS = "fi.thanos.wallet";

/**
 * True for Thanos Wallet: its EIP-6963 announcement, or (where it cannot announce, e.g. plain
 * http) its window.thanos provider. Any other wallet is not offered for sign-in.
 */
export function isThanosWallet(w: Pick<DiscoveredWallet, "info" | "source" | "provider">): boolean {
  if (w.info.rdns.toLowerCase() === THANOS_WALLET_RDNS) return true;
  return w.source === "window.thanos" || (w.source === "window.ethereum" && (w.provider as { isThanos?: boolean }).isThanos === true);
}

/** Identifier used for a wallet found only as `window.ethereum` (it has no EIP-6963 identity). */
export const LEGACY_RDNS = "injected.window-ethereum";
const LEGACY_UUID = "00000000-0000-4000-8000-000000000000";

type LegacyProvider = Eip1193Provider & { isThanos?: boolean; isMetaMask?: boolean; isRabby?: boolean };

/**
 * A wallet that only injects `window.ethereum` or `window.thanos` (no EIP-6963 announcement). Offered only when no
 * wallet announced itself, and always flagged: the page cannot tell which extension it is.
 */
export function legacyInjected(): DiscoveredWallet | null {
  if (typeof window === "undefined") return null;
  // Thanos Wallet injects window.thanos (and announces over EIP-6963); others use window.ethereum.
  const w = window as { ethereum?: LegacyProvider; thanos?: LegacyProvider };
  const source = typeof w.ethereum?.request === "function" ? "window.ethereum" : typeof w.thanos?.request === "function" ? "window.thanos" : null;
  if (!source) return null;
  const eth = (source === "window.ethereum" ? w.ethereum : w.thanos)!;
  const thanos = source === "window.thanos" || eth.isThanos === true;
  const claims = thanos ? "Thanos Wallet" : eth.isRabby ? "Rabby" : eth.isMetaMask ? "MetaMask" : null;
  const notices = [
    `Found as ${source} instead of through the wallet standard, so the page cannot confirm which extension this is. If you have several wallets installed, check the approval pop-up comes from the one you expect.`,
  ];
  // Wallets that build their EIP-6963 announcement with crypto.randomUUID cannot announce on
  // plain-http pages where it is missing (the web app's boot script adds it; this covers the rest).
  if (!window.isSecureContext) notices.push("This page is served over plain http. Use the https address once it is set up.");
  return {
    info: { uuid: LEGACY_UUID, name: claims ?? "Browser wallet", icon: thanos ? THANOS_WALLET_ICON : "", rdns: LEGACY_RDNS },
    provider: eth,
    flags: [],
    notices,
    source,
  };
}

function collect(found: Map<string, { info: Eip6963ProviderInfo; provider: Eip1193Provider }>): DiscoveredWallet[] {
  const announced = flagAnnouncements([...found.values()]);
  if (announced.length) return announced;
  const legacy = legacyInjected();
  return legacy ? [legacy] : [];
}

function listen(found: Map<string, { info: Eip6963ProviderInfo; provider: Eip1193Provider }>, onNew: () => void) {
  const onAnnounce = (event: Event) => {
    const detail = (event as CustomEvent<{ info?: Eip6963ProviderInfo; provider?: Eip1193Provider }>).detail;
    const info = detail?.info;
    if (!info || typeof info.uuid !== "string" || typeof info.rdns !== "string" || typeof info.name !== "string") return;
    if (typeof detail.provider?.request !== "function") return;
    // First announcement per uuid wins; a later one with the same uuid is ignored.
    if (found.has(info.uuid)) return;
    found.set(info.uuid, { info: { ...info, icon: String(info.icon ?? "") }, provider: detail.provider });
    onNew();
  };
  window.addEventListener("eip6963:announceProvider", onAnnounce as EventListener);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  return () => window.removeEventListener("eip6963:announceProvider", onAnnounce as EventListener);
}

/**
 * Collects EIP-6963 announcements for `timeoutMs` (falling back to `window.ethereum`). Never
 * selects one automatically.
 */
export function discoverWallets(timeoutMs = 600): Promise<DiscoveredWallet[]> {
  if (typeof window === "undefined") return Promise.resolve([]);
  return new Promise((resolve) => {
    const found = new Map<string, { info: Eip6963ProviderInfo; provider: Eip1193Provider }>();
    const stop = listen(found, () => undefined);
    window.setTimeout(() => {
      stop();
      resolve(collect(found));
    }, timeoutMs);
  });
}

/**
 * Keeps discovering while a wallet picker is open: reports after `settleMs`, then again whenever a
 * wallet announces itself late (extensions can load after the page). Returns a stop function.
 */
export function watchWallets(onChange: (wallets: DiscoveredWallet[]) => void, settleMs = 600): () => void {
  if (typeof window === "undefined") {
    onChange([]);
    return () => undefined;
  }
  const found = new Map<string, { info: Eip6963ProviderInfo; provider: Eip1193Provider }>();
  let settled = false;
  const stop = listen(found, () => settled && onChange(collect(found)));
  const timers = [
    window.setTimeout(() => {
      settled = true;
      onChange(collect(found));
    }, settleMs),
    // Ask again for wallets that were still starting up.
    ...[1_500, 4_000].map((ms) =>
      window.setTimeout(() => {
        window.dispatchEvent(new Event("eip6963:requestProvider"));
        if (settled) onChange(collect(found));
      }, ms),
    ),
  ];
  return () => {
    stop();
    timers.forEach((t) => window.clearTimeout(t));
  };
}

/**
 * True when the page's Content Security Policy blocked a script it did not ship itself (the app
 * has no inline scripts), which is how some wallet extensions inject their provider. Recorded by
 * the web app's boot script from the first moment of page load.
 */
export function walletScriptBlocked(): boolean {
  return typeof document !== "undefined" && document.documentElement.dataset.extensionScriptBlocked === "1";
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
  // rdns compared without case, like flagAnnouncements: "IO.METAMASK" claims to be io.metamask.
  const rdns = pinned.rdns.toLowerCase();
  const match = wallets.find((w) => w.info.uuid === pinned.uuid);
  if (!match || match.info.rdns.toLowerCase() !== rdns) throw new Error("The wallet you connected is no longer available; reconnect");
  const impostors = wallets.filter((w) => w.info.rdns.toLowerCase() === rdns && w.info.uuid !== pinned.uuid);
  if (impostors.length) throw new Error(`Another extension now claims to be ${pinned.rdns}; reconnect and check your extensions`);
  return match;
}
