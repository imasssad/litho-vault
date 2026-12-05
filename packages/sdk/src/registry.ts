import { Contract, getAddress, type Provider } from "ethers";
import { ERC165_ABI, ERC20_ABI, INTERFACE_ID } from "./abi";
import { NATIVE_ASSET, STANDARD } from "./constants";
import { isChainAnswer } from "./errors";
import { lithicTokenInfo as readLithicToken } from "./lithic";
import type { Address } from "./types";

/**
 * `lithic-ft` is a **native LithoVM** fungible token (LAX and its successors), not an EVM
 * contract: its address holds no EVM code, and every read or transfer goes through the LithoVM
 * gateway (see lithic.ts). It is a separate kind rather than another `erc20` because code that
 * builds an ERC-20 `transfer` for one would send calldata to an address that cannot receive it,
 * and because the vault's own asset limits cannot measure it.
 */
export type TokenKind = "native" | "erc20" | "erc721" | "erc1155" | "lithic-ft";

export interface TokenInfo {
  address: Address;
  kind: TokenKind;
  symbol: string;
  name: string;
  decimals: number;
}

export type AddressKind = "eoa" | "contract" | "vault" | "system" | "token";

export interface AddressLabel {
  address: Address;
  label: string;
  kind: AddressKind;
  /** Verified entries come from configuration or the user's address book, not from the chain. */
  trusted: boolean;
}

export const NATIVE_TOKEN: TokenInfo = {
  address: NATIVE_ASSET,
  kind: "native",
  symbol: "LITHO",
  name: "Lithosphere",
  decimals: 18,
};

/**
 * Known addresses and tokens. Trusted entries (system contracts, configured tokens, the user's
 * address book) decide whether a contract call counts as "known"; everything read from the chain
 * (token symbols, names) is untrusted display data, since anyone can deploy a token called "USDC".
 */
export class Registry {
  private readonly labels = new Map<string, AddressLabel>();
  private readonly tokens = new Map<string, TokenInfo>();
  private readonly codeCache = new Map<string, boolean>();
  private readonly vaultCache = new Map<string, boolean>();
  private readonly lithicCache = new Map<string, TokenInfo | null>();

  constructor(private readonly provider: Provider) {
    this.tokens.set(NATIVE_ASSET, NATIVE_TOKEN);
  }

  label(address: string, label: string, kind: AddressKind, trusted = true) {
    const a = getAddress(address);
    this.labels.set(a.toLowerCase(), { address: a, label, kind, trusted });
    return this;
  }

  addToken(token: TokenInfo, trusted = true) {
    const a = getAddress(token.address);
    this.tokens.set(a.toLowerCase(), { ...token, address: a });
    if (!this.labels.has(a.toLowerCase())) this.label(a, token.symbol, "token", trusted);
    return this;
  }

  lookup(address: string): AddressLabel | null {
    return this.labels.get(address.toLowerCase()) ?? null;
  }

  isTrusted(address: string): boolean {
    return this.lookup(address)?.trusted === true;
  }

  /**
   * A trusted token (or native LITHO) whose symbol this untrusted token copies, if any. Anyone can
   * deploy a contract called "USDC" or "LITHO"; the review must not let it pass as the real one.
   */
  symbolClash(token: TokenInfo): TokenInfo | null {
    if (this.isTrusted(token.address) || token.kind === "native") return null;
    const norm = (x: string) => x.normalize("NFKC").replace(/\s+/g, "").toUpperCase();
    const symbol = norm(token.symbol);
    if (symbol === norm(NATIVE_TOKEN.symbol)) return NATIVE_TOKEN;
    for (const t of this.tokens.values()) {
      if (t.address.toLowerCase() !== token.address.toLowerCase() && this.isTrusted(t.address) && norm(t.symbol) === symbol) return t;
    }
    return null;
  }

  knownToken(address: string): TokenInfo | null {
    return this.tokens.get(address.toLowerCase()) ?? null;
  }

  async hasCode(address: string): Promise<boolean> {
    const key = address.toLowerCase();
    const cached = this.codeCache.get(key);
    if (cached !== undefined) return cached;
    const code = await this.provider.getCode(address);
    const has = code !== "0x";
    this.codeCache.set(key, has);
    return has;
  }

  /** Whether an address is a Litho Vault account (reports the LEP100-15 standard). */
  async isLithoVault(address: string): Promise<boolean> {
    const key = address.toLowerCase();
    if (this.lookup(address)?.kind === "vault") return true;
    const cached = this.vaultCache.get(key);
    if (cached !== undefined) return cached;
    let result = false;
    if (await this.hasCode(address)) {
      try {
        const standard = await new Contract(address, ["function standard() view returns (string)"], this.provider)
          .getFunction("standard")
          .staticCall();
        result = standard === STANDARD;
      } catch (error) {
        // Never CACHE a failure to reach the chain as "not a vault": the entry would outlive the
        // outage and keep answering a question this registry never got an answer to.
        if (!isChainAnswer(error)) throw error;
        result = false;
      }
    }
    this.vaultCache.set(key, result);
    return result;
  }

  /**
   * Token metadata: configured tokens first, then detected from the chain (ERC-165 for NFTs,
   * decimals/symbol for ERC-20). Detected metadata is display-only and never makes a contract trusted.
   */
  /**
   * Identifies a native LithoVM (Lithic) token by asking it through the gateway.
   *
   * Separate from `tokenInfo` on purpose: that one starts by checking for EVM code, which every
   * Lithic contract lacks, so it can only ever answer null here. Identification is the whole
   * convention — name, symbol, decimals (a `u64`, not a `uint8`), total_supply and balance_of —
   * with each answer's return type checked, since a Lithic selector does not carry it.
   *
   * The symbol and name come off the chain, so they are display data and are sanitized like any
   * other: anyone can deploy a Lithic token calling itself LAX.
   */
  async lithicTokenInfo(address: string): Promise<TokenInfo | null> {
    const known = this.knownToken(address);
    if (known?.kind === "lithic-ft") return known;
    const key = address.toLowerCase();
    const cached = this.lithicCache.get(key);
    if (cached !== undefined) return cached;
    const read = await readLithicToken({ call: (tx) => this.provider.call(tx) }, address).catch(() => null);
    const info: TokenInfo | null = read
      ? { address: read.address, kind: "lithic-ft", symbol: sanitize(read.symbol, 16), name: sanitize(read.name, 48), decimals: read.decimals }
      : null;
    this.lithicCache.set(key, info);
    return info;
  }

  async tokenInfo(address: string): Promise<TokenInfo | null> {
    const known = this.knownToken(address);
    if (known) return known;
    if (!(await this.hasCode(address))) return null;
    const a = getAddress(address);
    const erc165 = new Contract(a, ERC165_ABI, this.provider);
    const supports = async (id: string) => {
      try {
        return (await erc165.getFunction("supportsInterface").staticCall(id)) === true;
      } catch {
        return false;
      }
    };
    const erc20 = new Contract(a, ERC20_ABI, this.provider);
    const read = async <T>(fn: string, fallback: T): Promise<T> => {
      try {
        return (await erc20.getFunction(fn).staticCall()) as T;
      } catch {
        return fallback;
      }
    };
    let info: TokenInfo | null = null;
    if (await supports(INTERFACE_ID.ERC721)) {
      info = { address: a, kind: "erc721", symbol: sanitize(await read("symbol", "NFT")), name: sanitize(await read("name", "NFT")), decimals: 0 };
    } else if (await supports(INTERFACE_ID.ERC1155)) {
      info = { address: a, kind: "erc1155", symbol: "ERC1155", name: "Multi-token", decimals: 0 };
    } else {
      const decimals = await read<bigint | null>("decimals", null);
      // uint8 allows up to 255, but past 77 no uint256 amount reaches one whole token (and ethers
      // cannot format past 80): such a contract is not treated as a token.
      if (decimals !== null && decimals <= 77n) {
        info = {
          address: a,
          kind: "erc20",
          symbol: sanitize(await read("symbol", "TOKEN")),
          name: sanitize(await read("name", "Token")),
          decimals: Number(decimals),
        };
      }
    }
    if (info) this.tokens.set(a.toLowerCase(), info);
    return info;
  }
}

/** Token names and symbols come from untrusted contracts: strip control and bidi characters. */
export function sanitize(value: unknown, max = 32): string {
  const s = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, "")
    .trim();
  return s.length > max ? `${s.slice(0, max)}...` : s || "?";
}
