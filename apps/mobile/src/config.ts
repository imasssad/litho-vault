import AsyncStorage from "@react-native-async-storage/async-storage";
import { configFromEnv, type AppConfig, type KeyValueStore } from "@litho-vault/app-core";
import { resolveIndexerUrl } from "./indexer";

// Expo inlines EXPO_PUBLIC_* only for static `process.env.NAME` reads, so list them explicitly.
const env: Record<string, string | undefined> = {
  EXPO_PUBLIC_CHAIN_ID: process.env.EXPO_PUBLIC_CHAIN_ID,
  EXPO_PUBLIC_CHAIN_NAME: process.env.EXPO_PUBLIC_CHAIN_NAME,
  EXPO_PUBLIC_RPC_URL: process.env.EXPO_PUBLIC_RPC_URL,
  EXPO_PUBLIC_EXPLORER_URL: process.env.EXPO_PUBLIC_EXPLORER_URL,
  EXPO_PUBLIC_FACTORY: process.env.EXPO_PUBLIC_FACTORY,
  EXPO_PUBLIC_LENS: process.env.EXPO_PUBLIC_LENS,
  EXPO_PUBLIC_AI_GUARD: process.env.EXPO_PUBLIC_AI_GUARD,
  EXPO_PUBLIC_RECOVERY_GUARD: process.env.EXPO_PUBLIC_RECOVERY_GUARD,
  EXPO_PUBLIC_FREEZE_GUARD: process.env.EXPO_PUBLIC_FREEZE_GUARD,
  EXPO_PUBLIC_IMPLEMENTATION: process.env.EXPO_PUBLIC_IMPLEMENTATION,
  EXPO_PUBLIC_DEPLOY_BLOCK: process.env.EXPO_PUBLIC_DEPLOY_BLOCK,
  EXPO_PUBLIC_INDEXER_URL: process.env.EXPO_PUBLIC_INDEXER_URL,
  EXPO_PUBLIC_WALLETCONNECT_PROJECT_ID: process.env.EXPO_PUBLIC_WALLETCONNECT_PROJECT_ID,
  EXPO_PUBLIC_KNOWN_TOKENS: process.env.EXPO_PUBLIC_KNOWN_TOKENS,
  EXPO_PUBLIC_KNOWN_CONTRACTS: process.env.EXPO_PUBLIC_KNOWN_CONTRACTS,
};

export function loadConfig(): AppConfig {
  const config = configFromEnv(env, "EXPO_PUBLIC_");
  // A path-shaped indexer URL cannot work on native; see ./indexer.ts.
  return { ...config, indexerUrl: resolveIndexerUrl(config.indexerUrl) };
}

export const asyncStore: KeyValueStore = {
  getItem: (key) => AsyncStorage.getItem(key),
  setItem: (key, value) => AsyncStorage.setItem(key, value),
  removeItem: (key) => AsyncStorage.removeItem(key),
};
