import { toHexChainId, type ChainConfig } from "./chains";

/** Minimal EIP-1193 provider. */
export interface Eip1193Provider {
  request(args: { method: string; params?: readonly unknown[] | Record<string, unknown> }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export function parseChainId(value: unknown): bigint {
  try {
    const id = BigInt(value as string | number | bigint);
    if (id <= 0n) throw new Error();
    return id;
  } catch {
    throw new Error(`The wallet returned an invalid chain ID: ${String(value)}`);
  }
}

/**
 * Makes sure the wallet is on the expected chain, asking it to switch (and to add the chain if it
 * does not know it). Throws if the wallet ends up anywhere else. Call this before every signing
 * request, not only at connect time: wallets can switch chains at any moment.
 */
export async function ensureChain(provider: Eip1193Provider, chain: ChainConfig): Promise<void> {
  const expected = BigInt(chain.id);
  const current = parseChainId(await provider.request({ method: "eth_chainId" }));
  if (current === expected) return;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: toHexChainId(chain.id) }] });
  } catch (error) {
    if ((error as { code?: number })?.code !== 4902) throw error;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: toHexChainId(chain.id),
          chainName: chain.name,
          nativeCurrency: chain.nativeCurrency,
          rpcUrls: [chain.rpcUrl, ...(chain.fallbackRpcUrls ?? [])],
          blockExplorerUrls: chain.explorerUrl ? [chain.explorerUrl] : undefined,
        },
      ],
    });
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: toHexChainId(chain.id) }] });
  }
  const final = parseChainId(await provider.request({ method: "eth_chainId" }));
  if (final !== expected) throw new Error(`The wallet is on chain ${final}, not ${chain.name} (${chain.id})`);
}

/**
 * Wraps a wallet provider so that every state-changing or signing request first checks the chain.
 * Read requests are passed through; apps should still read state from their own RPC endpoint.
 */
export function chainGuardedProvider(provider: Eip1193Provider, chain: ChainConfig): Eip1193Provider {
  const guarded = new Set([
    "eth_sendTransaction",
    "eth_signTypedData_v4",
    "eth_signTypedData",
    "eth_sign",
    "personal_sign",
    "wallet_sendCalls",
  ]);
  return {
    async request(args) {
      if (guarded.has(args.method)) {
        const current = parseChainId(await provider.request({ method: "eth_chainId" }));
        if (current !== BigInt(chain.id)) {
          throw new Error(`Refusing to sign: the wallet is on chain ${current}, not ${chain.name} (${chain.id})`);
        }
      }
      if (args.method === "eth_sign") throw new Error("eth_sign is disabled: it signs arbitrary hashes");
      return provider.request(args);
    },
    on: provider.on?.bind(provider),
    removeListener: provider.removeListener?.bind(provider),
  };
}
