import { displayAccount } from "./address";
import { PUBLISHED_DEPLOYMENTS, PUBLISHED_DEPLOYMENT_HISTORY, type PublishedDeployment } from "./generated/deployments";
import type { Address } from "./types";

export interface ChainConfig {
  id: number;
  name: string;
  rpcUrl: string;
  explorerUrl?: string;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  /** Extra RPC endpoints offered to a wallet that adds the chain (EIP-3085). */
  fallbackRpcUrls?: string[];
  /** Litho Vault system contracts on this chain, when deployed. */
  contracts?: {
    factory?: Address;
    lens?: Address;
    aiGuard?: Address;
    recoveryGuard?: Address;
    /** Emergency freeze guard (also readable from the AI guard). */
    freezeGuard?: Address;
    implementation?: Address;
    /** Block the factory was deployed at; history scans start here. */
    deployBlock?: number;
  };
  testnet?: boolean;
}

export const LITHOSPHERE_MAINNET: ChainConfig = {
  id: 9005,
  name: "Lithosphere Mainnet",
  rpcUrl: "https://rpc-mainnet.litho.ai",
  explorerUrl: "https://lithoscan.ai",
  // The same metadata Thanos Wallet and thanos-connect use when a wallet adds the chain.
  nativeCurrency: { name: "Lithosphere", symbol: "LITHO", decimals: 18 },
  contracts: PUBLISHED_DEPLOYMENTS[9005],
};

/**
 * Lithosphere public testnets (native LITHO, 18 decimals). Apps still need a published deployment
 * or configured factory there. Their RPCs fail CORS preflight: browser builds set RPC_URL to a
 * same-origin proxy (desktop and mobile can use them directly). Fallback for Makalu: rpc-2.litho.ai.
 */
export const LITHOSPHERE_MAKALU: ChainConfig = {
  id: 700777,
  name: "Lithosphere Makalu (testnet)",
  rpcUrl: "https://rpc.litho.ai",
  fallbackRpcUrls: ["https://rpc-2.litho.ai"],
  explorerUrl: "https://makalu.litho.ai",
  nativeCurrency: { name: "Lithosphere", symbol: "LITHO", decimals: 18 },
  testnet: true,
};

export const LITHOSPHERE_KAMET: ChainConfig = {
  id: 900523,
  name: "Lithosphere Kamet (testnet)",
  rpcUrl: "https://rpc-3.litho.ai",
  explorerUrl: "https://explorer-3.litho.ai",
  nativeCurrency: { name: "Lithosphere", symbol: "LITHO", decimals: 18 },
  testnet: true,
};

/** Local Hardhat chain used for development, tests and the scripted rehearsal. */
export const LOCAL_CHAIN: ChainConfig = {
  id: 31337,
  name: "Local development chain",
  rpcUrl: "http://127.0.0.1:8545",
  nativeCurrency: { name: "LITHO", symbol: "LITHO", decimals: 18 },
  testnet: true,
};

export const KNOWN_CHAINS: readonly ChainConfig[] = [LITHOSPHERE_MAINNET, LITHOSPHERE_MAKALU, LITHOSPHERE_KAMET, LOCAL_CHAIN];

export function toHexChainId(id: number | bigint): string {
  return `0x${BigInt(id).toString(16)}`;
}

export function explorerTxUrl(chain: ChainConfig, hash: string): string | null {
  return chain.explorerUrl ? `${chain.explorerUrl.replace(/\/$/, "")}/tx/${hash}` : null;
}

/**
 * Links the address in the SAME form the app displays, `litho1…`.
 *
 * It used to link whatever the caller passed, which was the checksummed 0x form, so every address
 * in the app read `litho1npptv3…` while its link went to `/address/0x9842b6…` -- hovering an
 * address showed a different address than the one on screen, and copying the link URL gave a form
 * this product says it never shows. The explorer resolves either form and labels the page
 * `litho1…` whichever way it is reached, so this costs nothing and the two now agree.
 *
 * The conversion lives here rather than at the call site because the rule is about the product,
 * not about one component: a future caller cannot reintroduce the mismatch by passing the 0x form.
 * Anything that is not an address is passed through unchanged, as displayAccount does.
 */
export function explorerAddressUrl(chain: ChainConfig, address: string): string | null {
  return chain.explorerUrl ? `${chain.explorerUrl.replace(/\/$/, "")}/address/${displayAccount(address)}` : null;
}

/**
 * Builds a chain configuration from environment-style values, so apps can target mainnet, a
 * testnet or a local chain without code changes. Only http(s) RPC URLs are accepted.
 */
export function chainFromEnv(env: Record<string, string | undefined>, prefix = ""): ChainConfig {
  const get = (key: string) => env[`${prefix}${key}`]?.trim() || undefined;
  const id = Number(get("CHAIN_ID") ?? LITHOSPHERE_MAINNET.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Invalid chain ID: ${get("CHAIN_ID")}`);
  const base = KNOWN_CHAINS.find((c) => c.id === id) ?? null;
  const rpcUrl = get("RPC_URL") ?? base?.rpcUrl;
  if (!rpcUrl || !/^https?:\/\//.test(rpcUrl)) throw new Error(`Invalid RPC URL for chain ${id}`);
  const address = (key: string) => {
    const value = get(key);
    if (value && !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error(`Invalid address in ${prefix}${key}`);
    return value;
  };
  const explorerUrl = get("EXPLORER_URL") ?? base?.explorerUrl;
  // The explorer URL becomes link targets in every app: only plain http(s) URLs.
  if (explorerUrl && !/^https?:\/\/[^\s"'<>]+$/.test(explorerUrl)) throw new Error("Invalid explorer URL");
  const deployBlock = get("DEPLOY_BLOCK");
  // Without an explicit factory, use the published deployment for this chain as a whole set
  // (never a mix of configured and published addresses).
  const published = get("FACTORY") ? undefined : PUBLISHED_DEPLOYMENTS[id];
  return {
    id,
    name: get("CHAIN_NAME") ?? base?.name ?? `Chain ${id}`,
    rpcUrl,
    explorerUrl,
    nativeCurrency: base?.nativeCurrency ?? { name: "Lithosphere", symbol: "LITHO", decimals: 18 },
    // A configured RPC replaces the default; the fallbacks belong to the default.
    fallbackRpcUrls: get("RPC_URL") ? undefined : base?.fallbackRpcUrls,
    testnet: id !== LITHOSPHERE_MAINNET.id,
    contracts: published ? { ...published } : {
      factory: address("FACTORY"),
      lens: address("LENS"),
      aiGuard: address("AI_GUARD"),
      recoveryGuard: address("RECOVERY_GUARD"),
      freezeGuard: address("FREEZE_GUARD"),
      implementation: address("IMPLEMENTATION"),
      deployBlock: deployBlock ? Number(deployBlock) : undefined,
    },
  };
}

/**
 * Every deployment Litho Vault has published on a chain, newest first.
 *
 * There is more than one whenever a version has been released and vaults have not all migrated:
 * the system contracts have no upgrade path, so a new version is a new factory and existing vaults
 * stay where they were created (MIGRATION_PLAN.md). `chainFor(...).contracts` is the current set,
 * which is what a new vault is created from; this is the whole set, for recognising a vault that
 * an earlier version made.
 */
export function knownDeployments(chainId: number): readonly PublishedDeployment[] {
  const history = PUBLISHED_DEPLOYMENT_HISTORY[chainId];
  if (history?.length) return history;
  const current = PUBLISHED_DEPLOYMENTS[chainId];
  return current ? [current] : [];
}

/**
 * Whether a factory is one of ours on this chain — any version, not only the current one.
 *
 * The import screen warns that a vault "was not created by this network's official factory". That
 * warning is about provenance, so the honest test is against every factory we have published: a
 * vault made by last year's factory is audited code we deployed, and telling its owners otherwise
 * would be false and would push them to ignore the warning that matters.
 */
export function isKnownFactory(chainId: number, factory: string): boolean {
  const wanted = factory.trim().toLowerCase();
  return knownDeployments(chainId).some((d) => d.factory.toLowerCase() === wanted);
}
