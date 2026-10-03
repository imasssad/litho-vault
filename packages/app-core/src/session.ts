import { BrowserProvider, getAddress, type Signer } from "ethers";
import { chainGuardedProvider, ensureChain, type ChainConfig, type Eip1193Provider } from "@litho-vault/sdk";

export type SessionKind = "injected" | "walletconnect" | "watch";

/** A connected wallet (or a watch-only session with no wallet). */
export interface WalletSession {
  kind: SessionKind;
  name: string;
  icon: string | null;
  address: string | null;
  provider: Eip1193Provider | null;
  /** Warnings about the wallet itself (e.g. EIP-6963 spoofing flags). */
  flags: string[];
  disconnect(): Promise<void>;
}

/**
 * Sign-in is limited to Thanos Wallet. Over WalletConnect the wallet's name is self-reported
 * (Thanos Wallet sends "Thanos Wallet" or "Thanos Wallet (Desktop)"), so this keeps other wallets
 * out of the flow; it is not a cryptographic proof of the wallet's identity.
 */
export function isThanosWalletName(name: string): boolean {
  return /^Thanos Wallet(\b|$)/.test(name.trim());
}

/** Drops a WalletConnect pairing with any wallet other than Thanos Wallet. */
export async function requireThanosPeer<P extends { wallet: { name: string }; disconnect(): Promise<void> }>(provider: P): Promise<P> {
  if (isThanosWalletName(provider.wallet.name)) return provider;
  await provider.disconnect().catch(() => undefined);
  throw new Error(`Only Thanos Wallet can sign in to Litho Vault (this wallet is "${provider.wallet.name.slice(0, 40)}")`);
}

export function watchOnlySession(): WalletSession {
  return { kind: "watch", name: "Watch only", icon: null, address: null, provider: null, flags: [], disconnect: async () => undefined };
}

/** Connects an injected (EIP-6963 or EIP-1193) wallet and checks the chain before returning. */
export async function connectInjected(
  provider: Eip1193Provider,
  info: { name: string; icon?: string | null; flags?: string[] },
  chain: ChainConfig,
): Promise<WalletSession> {
  const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
  if (!Array.isArray(accounts) || !accounts[0]) throw new Error("The wallet did not share an account");
  await ensureChain(provider, chain);
  return {
    kind: "injected",
    name: info.name,
    icon: info.icon ?? null,
    address: getAddress(accounts[0]),
    provider: chainGuardedProvider(provider, chain),
    flags: info.flags ?? [],
    disconnect: async () => {
      await provider.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] }).catch(() => undefined);
    },
  };
}

/**
 * An ethers Signer for the session's account. The chain is checked again right before every
 * request (wallets can switch chains at any time), and the signer is pinned to the chain ID.
 */
export async function signerFor(session: WalletSession, chain: ChainConfig): Promise<Signer> {
  if (!session.provider || !session.address) throw new Error("Connect a wallet to do this");
  if (session.kind === "injected") await ensureChain(session.provider, chain);
  const browser = new BrowserProvider(session.provider, { chainId: chain.id, name: chain.name });
  return browser.getSigner(session.address);
}

/** What is remembered about the last wallet, to reconnect silently after a reload. No keys, no accounts. */
export type LastWallet = { kind: "injected"; rdns: string } | { kind: "walletconnect" };

const LAST_WALLET_KEY = "litho-vault:last-wallet:v1";

export async function loadLastWallet(store: { getItem(k: string): Promise<string | null> }): Promise<LastWallet | null> {
  try {
    const raw = JSON.parse((await store.getItem(LAST_WALLET_KEY)) ?? "null") as LastWallet | null;
    if (raw?.kind === "walletconnect") return raw;
    if (raw?.kind === "injected" && typeof raw.rdns === "string" && /^[a-z0-9.-]{3,100}$/i.test(raw.rdns)) return raw;
    return null;
  } catch {
    return null;
  }
}

export async function saveLastWallet(store: { setItem(k: string, v: string): Promise<void>; removeItem(k: string): Promise<void> }, last: LastWallet | null) {
  if (last) await store.setItem(LAST_WALLET_KEY, JSON.stringify(last));
  else await store.removeItem(LAST_WALLET_KEY);
}

/**
 * Silent reconnect to an injected wallet the user connected before: no prompt (eth_accounts),
 * no chain switch, and refused if more than one extension claims the wallet's identity.
 */
export async function reconnectInjected(
  candidates: { info: { name: string; rdns: string; icon: string }; provider: Eip1193Provider; flags: string[] }[],
  rdns: string,
  chain: ChainConfig,
): Promise<WalletSession | null> {
  const matches = candidates.filter((c) => c.info.rdns === rdns);
  if (matches.length !== 1) return null;
  const { provider, info, flags } = matches[0]!;
  const accounts = (await provider.request({ method: "eth_accounts" }).catch(() => [])) as string[];
  if (!Array.isArray(accounts) || !accounts[0]) return null;
  const chainId = await provider.request({ method: "eth_chainId" }).catch(() => null);
  if (chainId === null || BigInt(chainId as string) !== BigInt(chain.id)) return null;
  return {
    kind: "injected",
    name: info.name,
    icon: info.icon,
    address: getAddress(accounts[0]),
    provider: chainGuardedProvider(provider, chain),
    flags,
    disconnect: async () => {
      await provider.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] }).catch(() => undefined);
    },
  };
}
