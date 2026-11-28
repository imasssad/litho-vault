import { getAddress } from "ethers";
import { sanitize, type TokenInfo } from "./registry";
import mainnetList from "./token-lists/9005.json";
import makaluList from "./token-lists/700777.json";
import kametList from "./token-lists/900523.json";
import type { Address } from "./types";

export type EcosystemCategory = "bridge" | "naming" | "other";

export interface EcosystemContract {
  address: Address;
  label: string;
  category: EcosystemCategory;
}

/**
 * A per-chain token list, in the format shared with Thanos Wallet (the same file works in both):
 * `{ chainId, source, fetchedAt, tokens: [{ symbol, name, decimals, address, verified }] }`.
 * Names and symbols come from the contracts themselves, never from off-chain lists. Only entries
 * marked verified (code at the address; symbol() and decimals() match) are ever loaded.
 */
export interface TokenListFile {
  chainId: number;
  source: string;
  fetchedAt: string;
  tokens: {
    symbol: string;
    name: string;
    decimals: number;
    address: string;
    verified: boolean;
    /**
     * `lithic-ft` marks a native LithoVM token, read and moved through the gateway rather than
     * as an ERC-20 (see lithic.ts). Absent means `erc20`, so every list written before Lithic
     * existed keeps its meaning.
     */
    type?: "erc20" | "lithic-ft";
  }[];
}

/** Tokens and contracts of the Lithosphere ecosystem on one chain, vouched for by this release. */
export interface ChainEcosystem {
  chainId: number;
  /** Where the list comes from and when it was fetched. */
  source: string;
  /** Verified tokens only. */
  tokens: readonly TokenInfo[];
  /** Entries in the list not (yet) verified on-chain: never loaded. */
  unverified: number;
  contracts: readonly EcosystemContract[];
}

/**
 * One file per chain: a token is keyed by (chainId, address), since the same symbol is a different
 * contract (and sometimes a different name) on each chain. Mainnet (9005) stays empty until the
 * official list arrives; a testnet address is never copied into it.
 */
// The JSON imports widen `type` to `string`; the shape itself is checked by tokenListProblems and
// by the token-list test, which read these same files.
export const TOKEN_LISTS: Readonly<Record<number, TokenListFile>> = {
  9005: mainnetList as TokenListFile,
  700777: makaluList as TokenListFile,
  900523: kametList as TokenListFile,
};

/** Lithosphere contracts that are not tokens (bridges, naming), per chain. */
export const ECOSYSTEM_CONTRACTS: Readonly<Record<number, readonly EcosystemContract[]>> = {
  700777: [{ address: "0xD8b64FE917EB63f4e4c68B0d97d0aAC07c65B98E", label: "MultX bridge (Makalu -> Kamet)", category: "bridge" }],
  900523: [
    { address: "0x90614DF29E37a6136CC2c1fbDf7B25907654464D", label: "MultX bridge (Kamet)", category: "bridge" },
    { address: "0x316dc15bF377F7187e5BE38BA19e673Ca823d1ab", label: "DNNS registry", category: "naming" },
    { address: "0xc47E49259b8dDa2C9D57941E1a52747E4c721Cb9", label: "DNNS name wrapper", category: "naming" },
    { address: "0xB3D1a8e92FFAD73Ab8a07BF37A8E1374df8B3722", label: "DNNS base registrar", category: "naming" },
    { address: "0x9138E4CD9c5EBAc6964Fd28516BD5B0E83E5AA51", label: "DNNS metadata service", category: "naming" },
  ],
};

/** The verified tokens and the contracts for one chain, with checksummed addresses; empty for unknown chains. */
export function ecosystemFor(chainId: number): ChainEcosystem {
  const list = TOKEN_LISTS[chainId];
  const verified = (list?.tokens ?? []).filter((t) => t.verified === true);
  return {
    chainId,
    source: list ? `${list.source}${list.fetchedAt ? `, fetched ${list.fetchedAt}` : ""}` : "No ecosystem list for this chain",
    tokens: verified.map((t): TokenInfo => ({ address: getAddress(t.address), kind: t.type === "lithic-ft" ? "lithic-ft" : "erc20", symbol: t.symbol, name: t.name, decimals: t.decimals })),
    unverified: (list?.tokens.length ?? 0) - verified.length,
    contracts: (ECOSYSTEM_CONTRACTS[chainId] ?? []).map((c) => ({ ...c, address: getAddress(c.address) as Address })),
  };
}

/** Problems in a token list file: wrong shape, bad or duplicate addresses, a symbol used twice. */
export function tokenListProblems(file: TokenListFile, chainId?: number): string[] {
  if (!file || !Number.isSafeInteger(file.chainId)) return ["chainId is missing"];
  const problems: string[] = [];
  if (chainId !== undefined && file.chainId !== chainId) problems.push(`The list is for chain ${file.chainId}, not ${chainId}`);
  if (typeof file.source !== "string" || typeof file.fetchedAt !== "string" || !Array.isArray(file.tokens)) return [...problems, "source, fetchedAt and tokens are required"];
  if (file.tokens.length && !file.fetchedAt) problems.push("fetchedAt is required once the list has tokens");
  for (const t of file.tokens) {
    if (typeof t.symbol !== "string" || !t.symbol || typeof t.name !== "string" || typeof t.verified !== "boolean") {
      problems.push(`Entry ${t.address}: symbol, name and verified are required`);
    } else if (t.symbol !== sanitize(t.symbol, 16) || t.name !== sanitize(t.name, 48)) {
      problems.push(`Entry ${t.address}: hidden characters, or symbol or name too long`);
    }
  }
  const tokens = file.tokens.map((t): TokenInfo => ({ address: t.address, kind: t.type === "lithic-ft" ? "lithic-ft" : "erc20", symbol: String(t.symbol), name: String(t.name), decimals: t.decimals }));
  return [...problems, ...ecosystemProblems({ chainId: file.chainId, source: file.source, tokens, unverified: 0, contracts: ECOSYSTEM_CONTRACTS[file.chainId] ?? [] })];
}

/** Consistency problems: bad addresses, an address listed twice, a symbol used twice. */
export function ecosystemProblems(e: ChainEcosystem): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const symbols = new Set<string>();
  for (const entry of [...e.tokens, ...e.contracts]) {
    let a: string;
    try {
      a = getAddress(entry.address);
    } catch {
      problems.push(`Invalid address ${entry.address}`);
      continue;
    }
    if (a !== entry.address) problems.push(`${entry.address} is not checksummed`);
    if (seen.has(a)) problems.push(`${a} is listed twice`);
    seen.add(a);
  }
  for (const t of e.tokens) {
    const s = t.symbol.toUpperCase();
    if (symbols.has(s)) problems.push(`Symbol ${t.symbol} is used twice`);
    symbols.add(s);
    if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 77) problems.push(`${t.symbol} has invalid decimals`);
  }
  return problems;
}
