import { BrowserProvider, JsonRpcSigner, getAddress, isAddress, type Signer } from "ethers";
import { chainGuardedProvider, ensureChain, shortAccount, type ChainConfig, type Eip1193Provider } from "@litho-vault/sdk";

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
  /**
   * The account the wallet last announced (accountsChanged) when it is not the one this site is
   * connected to (eth_accounts). Such a wallet would sign with one account while claiming the
   * other, so nothing is signed until the two agree again.
   */
  announcedAccount?: string | null;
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

/** The user refused in the wallet (EIP-1193 4001). */
function rejectedInWallet(error: unknown): boolean {
  const e = error as { code?: unknown; error?: { code?: unknown } } | null;
  return e?.code === 4001 || e?.code === "ACTION_REJECTED" || e?.error?.code === 4001;
}

/**
 * Connects an injected (EIP-6963 or EIP-1193) wallet and checks the chain before returning.
 * Every Connect asks the wallet (wallet_requestPermissions, EIP-2255), so the site is connected
 * with the account the user has in the wallet now, not the one approved the first time. A wallet
 * without that method is asked with eth_requestAccounts alone, as before.
 */
export async function connectInjected(
  provider: Eip1193Provider,
  info: { name: string; icon?: string | null; flags?: string[] },
  chain: ChainConfig,
): Promise<WalletSession> {
  await provider.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] }).catch((error: unknown) => {
    if (rejectedInWallet(error)) throw error;
  });
  const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
  if (!Array.isArray(accounts) || !accounts[0]) throw new Error("The wallet did not share an account");
  // Ask for Lithosphere straight away -- this is where a wallet that has never heard of chain 9005
  // is offered it, with the chain metadata, rather than at the first signature.
  //
  // A refusal does NOT fail the connection. Sign-in is open to any browser wallet now, and most of
  // them have no reason to know this chain; failing here left the person signed out with "the
  // wallet is on chain 1" and no way forward. So the session is established on whatever chain the
  // wallet is on, and App.tsx shows a prompt to add the network. Nothing can be signed meanwhile:
  // chainGuardedProvider refuses every signing method off-chain, and signerFor re-runs this check
  // before it builds a signer, so a wrong chain blocks actions rather than hiding behind them.
  await ensureChain(provider, chain).catch(() => undefined);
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

/** The accounts the wallet has connected to this site (eth_accounts), or null if it would not say. */
async function connectedAccounts(provider: Eip1193Provider): Promise<string[] | null> {
  const accounts = await provider.request({ method: "eth_accounts" }).catch(() => null);
  if (!Array.isArray(accounts)) return null;
  return accounts.filter((a): a is string => typeof a === "string" && isAddress(a)).map((a) => getAddress(a));
}

/**
 * The session after the wallet announces `announced` (its accountsChanged payload). The account
 * shown is the one the wallet will accept requests from (eth_accounts), not the announcement;
 * when the two differ the difference is kept in `announcedAccount`. Null: the wallet disconnected.
 */
export async function syncAccounts(session: WalletSession, announced: unknown): Promise<WalletSession | null> {
  if (!session.provider) return session;
  const said = Array.isArray(announced) && typeof announced[0] === "string" && isAddress(announced[0]) ? getAddress(announced[0]) : null;
  const connected = (await connectedAccounts(session.provider)) ?? (said ? [said] : []);
  const current = session.address && connected.includes(getAddress(session.address)) ? getAddress(session.address) : connected[0];
  if (!current) return null;
  const announcedAccount = said && !connected.includes(said) ? said : null;
  if (current === session.address && announcedAccount === (session.announcedAccount ?? null)) return session;
  return { ...session, address: current, announcedAccount };
}

/**
 * Re-reads the wallet's accounts without waiting for another `accountsChanged`.
 *
 * Recovery from a mismatch otherwise depends on the wallet announcing a second time. Thanos Wallet
 * usually does, but a wallet that grants the newly selected account quietly, or one whose event is
 * missed while the tab is in the background, would leave the site showing a stale mismatch that the
 * user cannot clear from this side. Asking `eth_accounts` again settles it either way: the
 * announced account becomes the connected one, or it is still not connected and nothing changes.
 */
export async function refreshAccounts(session: WalletSession): Promise<WalletSession | null> {
  if (!session.provider) return session;
  return syncAccounts(session, session.announcedAccount ? [session.announcedAccount] : []);
}

/** Why the wallet cannot sign for the session right now, or null. */
export function accountProblem(session: WalletSession): string | null {
  if (!session.address || !session.announcedAccount || session.announcedAccount === session.address) return null;
  return (
    `${session.name} is set to ${shortAccount(session.announcedAccount)}, but this site is connected to ` +
    `${shortAccount(session.address)}. Switch ${session.name} to ${shortAccount(session.address)} to sign here.`
  );
}

/** The wallet would not sign for the account on screen. `session` is what the screen should show instead. */
export class AccountMismatchError extends Error {
  constructor(
    message: string,
    readonly session: WalletSession | null,
  ) {
    super(message);
    this.name = "AccountMismatchError";
  }
}

/**
 * An ethers Signer for the session's account. The chain is checked again right before every
 * request (wallets can switch chains at any time), and the signer is pinned to the chain ID.
 * The account is checked too: the wallet must have it connected (eth_accounts) and must not be
 * announcing another one.
 */
export async function signerFor(session: WalletSession, chain: ChainConfig): Promise<Signer> {
  if (!session.provider || !session.address) throw new Error("Connect a wallet to do this");
  const problem = accountProblem(session);
  if (problem) throw new AccountMismatchError(problem, session);
  if (session.kind === "injected") await ensureChain(session.provider, chain);
  const address = getAddress(session.address);
  const connected = await connectedAccounts(session.provider);
  if (connected && !connected.includes(address)) {
    const now = connected[0];
    throw new AccountMismatchError(
      now
        ? `${session.name} now signs here with ${shortAccount(now)}, not ${shortAccount(address)}. The page has switched to ${shortAccount(now)}: check the details and try again.`
        : `${session.name} is no longer connected to this site. Connect it again.`,
      now ? { ...session, address: now, announcedAccount: null } : null,
    );
  }
  const browser = new BrowserProvider(session.provider, { chainId: chain.id, name: chain.name });
  return new JsonRpcSigner(browser, address);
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
