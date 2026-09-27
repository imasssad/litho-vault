import { chainFromEnv, type ChainConfig, type TokenInfo } from "@litho-vault/sdk";

export interface KnownContract {
  address: string;
  label: string;
  kind: "contract" | "token" | "system" | "vault";
}

export interface AppConfig {
  appName: string;
  chain: ChainConfig;
  walletConnectProjectId?: string;
  /** Optional indexer API for history, vault discovery and signature relay. */
  indexerUrl?: string;
  /** Contracts and tokens the deployment vouches for (not the user's own address book). */
  knownContracts: KnownContract[];
  knownTokens: TokenInfo[];
}

/**
 * Reads app configuration from build-time environment values (Vite `import.meta.env`, Expo
 * `process.env.EXPO_PUBLIC_*`, …). Unknown or malformed values throw at startup instead of
 * silently pointing the app somewhere else.
 */
export function configFromEnv(env: Record<string, string | undefined>, prefix: string, appName = "Thanos MultiSig"): AppConfig {
  const chain = chainFromEnv(env, prefix);
  const get = (key: string) => env[`${prefix}${key}`]?.trim() || undefined;
  const indexerUrl = get("INDEXER_URL");
  if (indexerUrl && !/^https?:\/\//.test(indexerUrl)) throw new Error("Invalid indexer URL");
  const knownContracts: KnownContract[] = [];
  const c = chain.contracts ?? {};
  if (c.factory) knownContracts.push({ address: c.factory, label: "Litho Vault factory", kind: "system" });
  if (c.aiGuard) knownContracts.push({ address: c.aiGuard, label: "AI Transaction Guard", kind: "system" });
  if (c.recoveryGuard) knownContracts.push({ address: c.recoveryGuard, label: "Recovery Guard", kind: "system" });
  if (c.lens) knownContracts.push({ address: c.lens, label: "Litho Vault lens", kind: "system" });
  const tokens: TokenInfo[] = [];
  const tokenList = get("KNOWN_TOKENS");
  if (tokenList) {
    // Format: address:SYMBOL:decimals,address:SYMBOL:decimals
    for (const entry of tokenList.split(",")) {
      const [address, symbol, decimals] = entry.split(":");
      if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address) || !symbol || !/^\d{1,2}$/.test(decimals ?? "")) {
        throw new Error(`Invalid entry in ${prefix}KNOWN_TOKENS: ${entry}`);
      }
      tokens.push({ address, kind: "erc20", symbol, name: symbol, decimals: Number(decimals) });
    }
  }
  return {
    appName,
    chain,
    walletConnectProjectId: get("WALLETCONNECT_PROJECT_ID"),
    indexerUrl,
    knownContracts,
    knownTokens: tokens,
  };
}
