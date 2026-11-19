import { connectInjected, type WalletSession } from "@litho-vault/app-core";
import type { ChainConfig, Eip1193Provider } from "@litho-vault/sdk";
import { jsonRpc } from "@litho-vault/walletconnect";

/**
 * Hardened replacement for the old content-script bridge.
 *
 * Extension pages cannot see wallets injected into web pages, so signing through Thanos Wallet
 * runs inside an open tab of the MultiSig web app. The previous bridge relayed requests and
 * responses as window events, which any script in the page could read and forge. This one:
 * - has no content scripts and no window-event relay;
 * - runs each wallet request with chrome.scripting.executeScript in the tab's main world and
 *   receives the result through the browser rather than through a window event the page can read
 *   or forge on the way back;
 * - only targets tabs whose origin is exactly the configured app origin (the extension's only
 *   host permission, so the browser refuses injection anywhere else, even after a navigation);
 * - only forwards wallet methods; reads go to the RPC endpoint;
 * - refuses when more than one extension claims to be Thanos Wallet in that tab.
 *
 * **What it does not do, and an earlier version of this comment claimed it did.** The main world
 * is the page's own JavaScript realm. A script that ran before this one can wrap
 * `window.addEventListener`, the announced EIP-6963 provider or its `request`, and then change
 * what reaches the wallet or fabricate what comes back — including suppressing the genuine
 * announcement so the "more than one Thanos" check never fires. Autha LVT-05 demonstrates it.
 *
 * So the configured app origin is part of this extension's trusted computing base: whoever
 * controls the scripts served there can alter any request this bridge carries. Two things stand
 * behind that. The wallet's own confirmation screen shows what it is about to sign, and Litho
 * Vault's typed data binds the calls, so a substituted batch is visible there — but the
 * extension's own review screen no longer describes what is being signed. Point
 * VITE_THANOS_APP_ORIGIN at an origin you operate. The default (boot.tsx) is
 * https://multisig.thanos.fi — Thanos Wallet's deployment of the vault app, so trusting the
 * default means trusting Thanos's web hosting, not this repository's deploy pipeline (Autha O-03
 * flagged the previous wording of this sentence as drifted). A channel the page cannot reach at
 * all (WalletConnect, or extension-to-extension messaging if Thanos Wallet grows it) is the real
 * fix and is not built yet.
 */
export const BRIDGE_METHODS = new Set([
  "eth_requestAccounts",
  "eth_accounts",
  "eth_chainId",
  "eth_sendTransaction",
  "eth_signTypedData_v4",
  "wallet_switchEthereumChain",
  "wallet_addEthereumChain",
]);

export const THANOS_RDNS = "fi.thanos.wallet";

export function validAppOrigin(origin: string): string {
  const url = new URL(origin);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error("The Thanos app origin must use https");
  if (url.origin !== origin.replace(/\/$/, "")) throw new Error("The Thanos app origin must be an origin (no path)");
  return url.origin;
}

export function isAllowedTabUrl(url: string | undefined, origin: string): boolean {
  if (!url) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

type BridgeResult = { ok: true; result: unknown } | { ok: false; error: string; code?: number };

/** Runs in the page's main world. Must be self-contained: it is serialized by chrome.scripting. */
export async function runInPage(method: string, params: unknown[], rdns: string): Promise<BridgeResult> {
  type Detail = { info?: { uuid?: string; rdns?: string }; provider?: { request(a: { method: string; params: unknown[] }): Promise<unknown> } };
  const found = new Map<string, Detail>();
  const onAnnounce = (event: Event) => {
    const d = (event as CustomEvent<Detail>).detail;
    if (d?.info?.rdns === rdns && typeof d.info.uuid === "string" && typeof d.provider?.request === "function") found.set(d.info.uuid, d);
  };
  window.addEventListener("eip6963:announceProvider", onAnnounce);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  await new Promise((r) => setTimeout(r, 250));
  window.removeEventListener("eip6963:announceProvider", onAnnounce);
  if (found.size === 0) return { ok: false, error: "Thanos Wallet was not found in the app tab. Install or unlock it and reload the tab." };
  if (found.size > 1) return { ok: false, error: "More than one extension claims to be Thanos Wallet in that tab; refusing to continue." };
  try {
    const result = await [...found.values()][0]!.provider!.request({ method, params });
    return { ok: true, result: JSON.parse(JSON.stringify(result ?? null)) };
  } catch (e) {
    const err = e as { message?: string; code?: number };
    return { ok: false, error: err?.message ?? String(e), code: typeof err?.code === "number" ? err.code : undefined };
  }
}

export class ThanosTabProvider implements Eip1193Provider {
  private readonly origin: string;

  constructor(
    origin: string,
    private readonly chain: ChainConfig,
    private readonly rdns = THANOS_RDNS,
  ) {
    this.origin = validAppOrigin(origin);
  }

  private async tabId(): Promise<number> {
    const tabs = await chrome.tabs.query({ url: `${this.origin}/*` });
    const tab = tabs.find((t) => isAllowedTabUrl(t.url, this.origin) && t.id !== undefined);
    if (!tab?.id) throw new Error(`Open ${this.origin} in a browser tab (with Thanos Wallet unlocked) to sign from the extension.`);
    return tab.id;
  }

  async request({ method, params }: { method: string; params?: readonly unknown[] | Record<string, unknown> }): Promise<unknown> {
    const list = Array.isArray(params) ? [...params] : params === undefined ? [] : [params];
    if (!BRIDGE_METHODS.has(method)) {
      if (method === "eth_sign" || method === "personal_sign") throw Object.assign(new Error(`${method} is not supported`), { code: 4200 });
      return jsonRpc(this.chain.rpcUrl, method, list);
    }
    const tabId = await this.tabId();
    const [injection] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: runInPage, args: [method, list, this.rdns] });
    const result = injection?.result as BridgeResult | undefined;
    if (!result) throw new Error("No response from the Thanos app tab");
    if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code });
    return result.result;
  }
}

export async function connectThanosTab(origin: string, chain: ChainConfig): Promise<WalletSession> {
  const provider = new ThanosTabProvider(origin, chain);
  const session = await connectInjected(provider, { name: "Thanos Wallet (via app tab)" }, chain);
  return session;
}
