import { JsonRpcProvider, Wallet, type Signer } from "ethers";
import { LITHOSPHERE_MAINNET } from "@litho-vault/sdk";

export interface NetworkTarget {
  /** Short name used in file names: "mainnet", "testnet", "local" or a custom label. */
  label: string;
  rpcUrl: string;
  chainId: number;
  explorerUrl?: string;
  /** True for a local development chain where time can be advanced. */
  local: boolean;
}

export const MAINNET_CHAIN_ID = LITHOSPHERE_MAINNET.id;

/**
 * Reads the target network from the environment:
 *   NETWORK=mainnet|testnet|local, RPC_URL, CHAIN_ID, EXPLORER_URL.
 * The chain ID is always required for non-mainnet targets and is checked against the node, so
 * a wrong RPC URL cannot send a mainnet transaction by accident (or the reverse).
 */
export function targetFromEnv(env: Record<string, string | undefined> = process.env): NetworkTarget {
  const label = env.NETWORK?.trim() || "local";
  if (label === "mainnet") {
    return {
      label,
      rpcUrl: env.RPC_URL?.trim() || LITHOSPHERE_MAINNET.rpcUrl,
      chainId: MAINNET_CHAIN_ID,
      explorerUrl: env.EXPLORER_URL?.trim() || LITHOSPHERE_MAINNET.explorerUrl,
      local: false,
    };
  }
  const rpcUrl = env.RPC_URL?.trim() || (label === "local" ? "http://127.0.0.1:8545" : "");
  const chainId = Number(env.CHAIN_ID ?? (label === "local" ? 31337 : NaN));
  if (!/^https?:\/\//.test(rpcUrl)) throw new Error(`Set RPC_URL for network ${label}`);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(`Set CHAIN_ID for network ${label}`);
  if (chainId === MAINNET_CHAIN_ID) throw new Error("Chain 9005 is mainnet: use NETWORK=mainnet");
  return { label, rpcUrl, chainId, explorerUrl: env.EXPLORER_URL?.trim() || undefined, local: label === "local" || chainId === 31337 };
}

export async function connect(target: NetworkTarget): Promise<JsonRpcProvider> {
  const provider = new JsonRpcProvider(target.rpcUrl, undefined, { staticNetwork: true, cacheTimeout: -1, batchMaxCount: 1 });
  const actual = Number(await provider.send("eth_chainId", []));
  if (actual !== target.chainId) {
    provider.destroy();
    throw new Error(`RPC ${target.rpcUrl} reports chain ${actual}, expected ${target.chainId}`);
  }
  return provider;
}

/** Mainnet actions need an explicit confirmation in the environment. */
export function requireMainnetConfirmation(target: NetworkTarget, env: Record<string, string | undefined> = process.env) {
  if (target.chainId === MAINNET_CHAIN_ID && env.CONFIRM_MAINNET !== "YES") {
    throw new Error("Refusing to send Lithosphere Mainnet transactions without CONFIRM_MAINNET=YES");
  }
}

export function walletFromKey(key: string | undefined, provider: JsonRpcProvider, what: string): Wallet {
  if (!key || !/^(0x)?[0-9a-fA-F]{64}$/.test(key.trim())) throw new Error(`Missing or invalid private key for ${what}`);
  return new Wallet(key.trim(), provider);
}

export function walletsFromKeys(keys: string | undefined, count: number, provider: JsonRpcProvider, what: string): Wallet[] {
  const list = (keys ?? "").split(",").map((k) => k.trim()).filter(Boolean);
  if (list.length !== count) throw new Error(`${what}: expected ${count} comma-separated private keys, got ${list.length}`);
  return list.map((k, i) => walletFromKey(k, provider, `${what} #${i + 1}`));
}

