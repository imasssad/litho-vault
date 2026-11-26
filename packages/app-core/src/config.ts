import { chainFromEnv, ecosystemFor, sanitize, type ChainConfig, type TokenInfo } from "@litho-vault/sdk";

export interface KnownContract {
  address: string;
  label: string;
  kind: "contract" | "token" | "system" | "vault";
  /** Litho Vault's own contracts, the built-in Lithosphere list, or this build's configuration. */
  source?: "system" | "ecosystem" | "configured";
}

export interface AppConfig {
  appName: string;
  chain: ChainConfig;
  walletConnectProjectId?: string;
  /** Optional indexer API for history, vault discovery and signature relay: an http(s) URL, or a
   *  path on the app's own origin (`/indexer`, behind the same proxy as the web app). */
  indexerUrl?: string;
  /** Contracts and tokens the deployment vouches for (not the user's own address book). */
  knownContracts: KnownContract[];
  knownTokens: TokenInfo[];
  /** Where the built-in token and contract list for this chain comes from. */
  ecosystemSource: string;
}

/**
 * Reads app configuration from build-time environment values (Vite `import.meta.env`, Expo
 * `process.env.EXPO_PUBLIC_*`, …). Unknown or malformed values throw at startup instead of
 * silently pointing the app somewhere else.
 */
export function configFromEnv(env: Record<string, string | undefined>, prefix: string, appName = "Litho Vault"): AppConfig {
  const chain = chainFromEnv(env, prefix);
  const get = (key: string) => env[`${prefix}${key}`]?.trim() || undefined;
  const indexerUrl = get("INDEXER_URL");
  if (indexerUrl && !/^https?:\/\/[^\s"'<>]+$/.test(indexerUrl) && !/^\/(?!\/)[A-Za-z0-9._~/-]*$/.test(indexerUrl)) throw new Error("Invalid indexer URL");
  const c = chain.contracts ?? {};
  const system: [string | undefined, string][] = [
    [c.factory, "Litho Vault factory"],
    [c.aiGuard, "AI Transaction Guard"],
    [c.recoveryGuard, "Recovery Guard"],
    [c.freezeGuard, "Emergency Freeze Guard"],
    [c.lens, "Litho Vault lens"],
    [c.implementation, "Litho Vault account implementation"],
  ];
  const ecosystem = ecosystemFor(chain.id);
  const configured = parseKnownContracts(get("KNOWN_CONTRACTS"), prefix);
  const tokens = mergeByAddress([...ecosystem.tokens], parseKnownTokens(get("KNOWN_TOKENS"), prefix));
  // System contracts come first and are never relabelled; configuration overrides the built-in list.
  const knownContracts = mergeByAddress(
    system.filter((s): s is [string, string] => !!s[0]).map(([address, label]): KnownContract => ({ address, label, kind: "system", source: "system" })),
    mergeByAddress(
      ecosystem.contracts.map((e): KnownContract => ({ address: e.address, label: e.label, kind: "contract", source: "ecosystem" })),
      configured,
    ),
    true,
  );
  return {
    appName,
    chain,
    walletConnectProjectId: get("WALLETCONNECT_PROJECT_ID"),
    indexerUrl,
    knownContracts,
    knownTokens: tokens,
    ecosystemSource: ecosystem.source,
  };
}

/**
 * `address:SYMBOL:decimals[:lithic],…`
 *
 * The optional fourth field marks a NATIVE LithoVM (Lithic) token. It matters because
 * the two kinds are read in completely different ways: an ERC-20 by calling the address
 * itself, a Lithic token through the gateway, since a Lithic token has no EVM code at
 * its address at all. Read the wrong way round, an ERC-20 read of a Lithic token returns
 * nothing and the balance silently reads as zero.
 *
 * Until this existed, the only source of a Lithic token was the built-in list for a chain
 * that ships one — so no deployment could declare its own, and no local chain could carry
 * one, which is why the balance row went untested through a browser.
 */
function parseKnownTokens(list: string | undefined, prefix: string): TokenInfo[] {
  if (!list) return [];
  return list.split(",").map((entry) => {
    const [address, symbol, decimals, kind] = entry.trim().split(":");
    if (
      !address ||
      !/^0x[0-9a-fA-F]{40}$/.test(address) ||
      !symbol ||
      !/^\d{1,2}$/.test(decimals ?? "") ||
      (kind !== undefined && kind !== "lithic")
    ) {
      throw new Error(`Invalid entry in ${prefix}KNOWN_TOKENS: ${entry}`);
    }
    return { address, kind: kind === "lithic" ? "lithic-ft" : "erc20", symbol, name: symbol, decimals: Number(decimals) };
  });
}

/** `address:Label,…`; labels are shown as trusted names, so hidden characters are refused. */
function parseKnownContracts(list: string | undefined, prefix: string): KnownContract[] {
  if (!list) return [];
  return list.split(",").map((entry) => {
    const i = entry.indexOf(":");
    const address = entry.slice(0, i).trim();
    const label = entry.slice(i + 1).trim();
    if (i < 0 || !/^0x[0-9a-fA-F]{40}$/.test(address) || !label || label.length > 48 || sanitize(label, 48) !== label) {
      throw new Error(`Invalid entry in ${prefix}KNOWN_CONTRACTS: ${entry}`);
    }
    return { address, label, kind: "contract", source: "configured" };
  });
}

/** Later entries replace earlier ones at the same address, unless `keepFirst`. */
function mergeByAddress<T extends { address: string }>(first: T[], second: T[], keepFirst = false): T[] {
  const map = new Map<string, T>();
  for (const e of first) map.set(e.address.toLowerCase(), e);
  for (const e of second) if (!keepFirst || !map.has(e.address.toLowerCase())) map.set(e.address.toLowerCase(), e);
  return [...map.values()];
}
