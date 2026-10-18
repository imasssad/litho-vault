import { toHexChainId, type ChainConfig, type Eip1193Provider } from "@litho-vault/sdk";

/**
 * The subset of @walletconnect/sign-client this module uses; injected so the chain checks can be
 * tested without a relay.
 */
export interface SignClientLike {
  connect(params: {
    requiredNamespaces?: Record<string, { chains: string[]; methods: string[]; events: string[] }>;
    optionalNamespaces?: Record<string, { chains: string[]; methods: string[]; events: string[] }>;
  }): Promise<{ uri?: string; approval: () => Promise<SessionLike> }>;
  request<T = unknown>(params: { topic: string; chainId: string; request: { method: string; params: unknown } }): Promise<T>;
  disconnect(params: { topic: string; reason: { code: number; message: string } }): Promise<void>;
  on(event: string, listener: (...args: any[]) => void): unknown;
  session: { getAll(): SessionLike[] };
}

export interface SessionLike {
  topic: string;
  expiry: number;
  namespaces: Record<string, { accounts: string[]; methods: string[]; events: string[]; chains?: string[] }>;
  peer: { metadata: { name: string; url: string; description?: string; icons?: string[] } };
}

/** Methods the apps need from a wallet. Nothing else is requested or forwarded. */
export const WALLET_METHODS = ["eth_sendTransaction", "eth_signTypedData_v4"] as const;
const EVENTS = ["accountsChanged", "chainChanged"];

export interface WalletInfo {
  name: string;
  url: string;
  icon: string | null;
}

function caip(chain: ChainConfig) {
  return `eip155:${chain.id}`;
}

/** Returns the session's account on `chain`, or throws if the wallet did not approve that chain. */
export function sessionAccount(session: SessionLike, chain: ChainConfig): string {
  const ns = session.namespaces.eip155;
  const prefix = `${caip(chain)}:`;
  const account = ns?.accounts.find((a) => a.startsWith(prefix));
  if (!account) throw new Error(`The wallet did not approve ${chain.name} (${caip(chain)})`);
  const address = account.slice(prefix.length);
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("The wallet returned an invalid account");
  for (const method of WALLET_METHODS) {
    if (!ns!.methods.includes(method)) throw new Error(`The wallet does not support ${method}`);
  }
  return address;
}

/**
 * A WalletConnect session exposed as an EIP-1193 provider, locked to one chain:
 * - every signing request is sent for that chain only, and only while the wallet reports it;
 * - transactions must come from the session account and may not name another chain;
 * - typed data must be for that chain (EIP-712 domain chainId);
 * - read calls go to the app's RPC endpoint, never through the wallet.
 */
export class WalletConnectProvider implements Eip1193Provider {
  readonly account: string;
  readonly wallet: WalletInfo;
  /** Called when the wallet has something to approve (a phone app can be brought to the front). */
  onWalletRequest?: () => void;
  private walletChain: bigint;
  private closed = false;
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  constructor(
    private readonly client: SignClientLike,
    private readonly session: SessionLike,
    private readonly chain: ChainConfig,
    private readonly rpc: (method: string, params: unknown[]) => Promise<unknown> = (m, p) => jsonRpc(chain.rpcUrl, m, p),
  ) {
    this.account = sessionAccount(session, chain);
    this.walletChain = BigInt(chain.id);
    const icon = session.peer.metadata.icons?.find((i) => i.startsWith("https://")) ?? null;
    this.wallet = { name: session.peer.metadata.name.slice(0, 40), url: session.peer.metadata.url, icon };
    client.on("session_event", (event: { topic?: string; params?: { event?: { name?: string; data?: unknown }; chainId?: string } }) => {
      if (event?.topic !== session.topic) return;
      const name = event.params?.event?.name;
      const data = event.params?.event?.data;
      if (name === "chainChanged") {
        try {
          this.walletChain = BigInt(data as string);
        } catch {
          this.walletChain = 0n;
        }
        this.emit("chainChanged", toHexChainId(this.walletChain));
      } else if (name === "accountsChanged" && Array.isArray(data)) {
        this.emit("accountsChanged", data);
      }
    });
    client.on("session_delete", (event: { topic?: string }) => {
      if (event?.topic !== session.topic) return;
      this.closed = true;
      this.emit("disconnect", { code: 4900, message: "WalletConnect session closed" });
    });
  }

  get topic() {
    return this.session.topic;
  }

  private assertUsable() {
    if (this.closed) throw new Error("The WalletConnect session was closed; reconnect your wallet");
    if (this.session.expiry * 1000 < Date.now()) throw new Error("The WalletConnect session expired; reconnect your wallet");
    if (this.walletChain !== BigInt(this.chain.id)) {
      throw new Error(`The wallet switched to chain ${this.walletChain}; switch it back to ${this.chain.name} to sign`);
    }
  }

  async request({ method, params }: { method: string; params?: readonly unknown[] | Record<string, unknown> }): Promise<unknown> {
    const list = Array.isArray(params) ? [...params] : params === undefined ? [] : [params];
    switch (method) {
      case "eth_chainId":
        // The wallet's chain as last reported, not a constant: callers must see a mismatch.
        return toHexChainId(this.walletChain);
      case "eth_accounts":
      case "eth_requestAccounts":
        return this.closed ? [] : [this.account];
      case "eth_sendTransaction": {
        this.assertUsable();
        const tx = (list[0] ?? {}) as { from?: string; chainId?: string | number };
        if (!tx.from || tx.from.toLowerCase() !== this.account.toLowerCase()) throw new Error("Transaction is not from the connected account");
        if (tx.chainId !== undefined && BigInt(tx.chainId) !== BigInt(this.chain.id)) throw new Error("Transaction is for another chain");
        this.onWalletRequest?.();
        return this.client.request({ topic: this.session.topic, chainId: caip(this.chain), request: { method, params: list } });
      }
      case "eth_signTypedData_v4": {
        this.assertUsable();
        const [address, payload] = list as [string, string | Record<string, unknown>];
        if (String(address).toLowerCase() !== this.account.toLowerCase()) throw new Error("Signing request is not for the connected account");
        const typed = typeof payload === "string" ? JSON.parse(payload) : payload;
        const domainChain = (typed as { domain?: { chainId?: string | number } })?.domain?.chainId;
        if (domainChain === undefined || BigInt(domainChain) !== BigInt(this.chain.id)) {
          throw new Error("Refusing to sign typed data for another chain");
        }
        this.onWalletRequest?.();
        return this.client.request({
          topic: this.session.topic,
          chainId: caip(this.chain),
          request: { method, params: [address, typeof payload === "string" ? payload : JSON.stringify(payload)] },
        });
      }
      case "eth_sign":
      case "personal_sign":
      case "eth_signTransaction":
      case "wallet_switchEthereumChain":
      case "wallet_addEthereumChain":
        throw Object.assign(new Error(`${method} is not supported over this connection`), { code: 4200 });
      default:
        return this.rpc(method, list);
    }
  }

  on(event: string, listener: (...args: unknown[]) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
  }

  removeListener(event: string, listener: (...args: unknown[]) => void) {
    this.listeners.get(event)?.delete(listener);
  }

  private emit(event: string, ...args: unknown[]) {
    for (const l of this.listeners.get(event) ?? []) l(...args);
  }

  async disconnect() {
    if (this.closed) return;
    this.closed = true;
    await this.client.disconnect({ topic: this.session.topic, reason: { code: 6000, message: "User disconnected" } }).catch(() => undefined);
  }
}

let rpcId = 0;
export async function jsonRpc(url: string, method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
  const body = (await response.json()) as { result?: unknown; error?: { code?: number; message?: string; data?: unknown } };
  if (body.error) throw Object.assign(new Error(body.error.message ?? "RPC error"), { code: body.error.code, data: body.error.data });
  return body.result;
}

/** Starts a pairing: show `uri` as a QR code (desktop) or open it as a deep link (mobile). */
export async function startPairing(client: SignClientLike, chain: ChainConfig) {
  const { uri, approval } = await client.connect({
    requiredNamespaces: { eip155: { chains: [caip(chain)], methods: [...WALLET_METHODS], events: EVENTS } },
  });
  if (!uri) throw new Error("WalletConnect did not return a pairing URI");
  return {
    uri,
    approved: async () => new WalletConnectProvider(client, await approval(), chain),
  };
}

/** Restores the newest unexpired session approved for `chain`, if any. */
export function restoreSession(client: SignClientLike, chain: ChainConfig): WalletConnectProvider | null {
  const now = Date.now() / 1000;
  const sessions = client.session
    .getAll()
    .filter((s) => s.expiry > now)
    .filter((s) => {
      try {
        sessionAccount(s, chain);
        return true;
      } catch {
        return false;
      }
    })
    .sort((a, b) => b.expiry - a.expiry);
  return sessions[0] ? new WalletConnectProvider(client, sessions[0], chain) : null;
}

export interface InitOptions {
  projectId: string;
  metadata: { name: string; description: string; url: string; icons: string[] };
}

/** Creates the SignClient (loaded lazily so apps that never use WalletConnect do not pay for it). */
export async function createSignClient(options: InitOptions): Promise<SignClientLike> {
  if (!options.projectId) throw new Error("WalletConnect is not configured (missing project ID)");
  const { SignClient } = await import("@walletconnect/sign-client");
  return (await SignClient.init({ projectId: options.projectId, metadata: options.metadata })) as unknown as SignClientLike;
}
