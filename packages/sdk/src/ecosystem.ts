import { getAddress } from "ethers";
import type { TokenInfo } from "./registry";
import type { Address } from "./types";

export type EcosystemCategory = "bridge" | "naming" | "other";

export interface EcosystemContract {
  address: Address;
  label: string;
  category: EcosystemCategory;
}

/** Tokens and contracts of the Lithosphere ecosystem on one chain, vouched for by this release. */
export interface ChainEcosystem {
  chainId: number;
  /** Where the list comes from and when it was last checked against the chain. */
  source: string;
  tokens: readonly TokenInfo[];
  contracts: readonly EcosystemContract[];
}

const token = (address: string, symbol: string, name: string): TokenInfo => ({ address, kind: "erc20", symbol, name, decimals: 18 });

/**
 * The registry is keyed by chain ID: an app only ever loads the entries for the chain it is built
 * for, so a token on one network is never shown (or trusted) on another.
 *
 * Mainnet stays empty until Lithosphere publishes the official mainnet token list; until then,
 * deployments add mainnet tokens and contracts with KNOWN_TOKENS and KNOWN_CONTRACTS.
 */
export const ECOSYSTEM: Readonly<Record<number, ChainEcosystem>> = {
  9005: {
    chainId: 9005,
    source: "Awaiting the official Lithosphere mainnet token list",
    tokens: [],
    contracts: [],
  },
  700777: {
    chainId: 700777,
    source: "makalu.litho.ai/tokens and on-chain name()/symbol(), checked 2026-06-15",
    tokens: [
      token("0x599a7E135f1790ae117b4EdDc0422D24Bc766161", "wLITHO", "Wrapped LITHO"),
      token("0xC4645CA5411D6E27556780AB4cdd0DF7e609df74", "LitBTC", "Lithosphere Bitcoin"),
      token("0x1Cde2Ca6c2ab8622003ebe06e382bC07850d4B8d", "LAX", "LAX Token"),
      token("0xEF2f35f6d0fb7DC9E87b8ca8252AE2E6ffb2a25e", "JOT", "JOT Token"),
      token("0x10D4BB600c96e9243E2f50baFED8b2478F25af61", "COLLE", "Colle AI"),
      token("0xAcD98E323968647936887aD4934e64B01060727e", "IMAGE", "Imagen Network"),
      token("0x10052B8ccD2160b8F9880C6b4F5DD117fF253B1c", "AGII", "AGI Inception"),
      token("0x798eD6bFc5bfCFc60938d5098825b354427A0786", "BLDR", "Builder Finance"),
      token("0x151ef362eA96853702Cc5e7728107e3961fbD22e", "FGPT", "FurGPT"),
      token("0xDB829befCF8E582379E2c034FA2589b8D2EA1c5D", "MUSA", "Mansa AI"),
    ],
    contracts: [{ address: "0xD8b64FE917EB63f4e4c68B0d97d0aAC07c65B98E", label: "MultX bridge (Makalu → Kamet)", category: "bridge" }],
  },
  900523: {
    chainId: 900523,
    source: "Kamet explorer and on-chain name()/symbol(), checked 2026-06-12",
    tokens: [
      token("0xC0FC628e3aB128fe387e7ed5e729bD809C017888", "wLITHO", "Wrapped Lithosphere"),
      token("0x16EE7127C9E03e29ca5727e23dd7CB03D283cDBe", "QTT", "Quantts"),
      token("0x0573f66cb4bC34618e7AB8a941F7883DD2515dCA", "COLLE", "Colle AI"),
      token("0x3A8D5FdC6c8dA9f14C535424b6F7206eC1996016", "LitBTC", "LitBTC"),
      token("0xe8f504f9cE5391Fb5968b317f0b24b8A0306ACeb", "LAX", "Lithosphere Algo"),
      token("0x6AE14CEb3962664b13c5dEF29EB172De76bd0ac9", "JOT", "Jot Art"),
      token("0x8Ba6E3A0759144245f2939eB54164e32bb78B8E0", "IMAGE", "Imagen Network"),
      token("0x17D506aF1d0Dc2f4f64f15748a5aC46FAd3f06D7", "AGII", "AGII"),
      token("0xF05f1F79273874E554F02ce06585E16132a3B62B", "BLDR", "Built AI"),
      token("0x2F366c6350A6b211f6D6F847c3D56738C2E847ca", "FGPT", "FurGPT"),
      token("0x17A357262097B4e70acFfe8B71bC61e8bBcc3B42", "MUSA", "Mansa AI"),
      token("0x72791d72B6097D487cEC58605A62396c50C08b69", "DOGE", "DOGE"),
    ],
    contracts: [
      { address: "0x90614DF29E37a6136CC2c1fbDf7B25907654464D", label: "MultX bridge (Kamet)", category: "bridge" },
      { address: "0x316dc15bF377F7187e5BE38BA19e673Ca823d1ab", label: "DNNS registry", category: "naming" },
      { address: "0xc47E49259b8dDa2C9D57941E1a52747E4c721Cb9", label: "DNNS name wrapper", category: "naming" },
      { address: "0xB3D1a8e92FFAD73Ab8a07BF37A8E1374df8B3722", label: "DNNS base registrar", category: "naming" },
      { address: "0x9138E4CD9c5EBAc6964Fd28516BD5B0E83E5AA51", label: "DNNS metadata service", category: "naming" },
    ],
  },
};

const EMPTY = (chainId: number): ChainEcosystem => ({ chainId, source: "No ecosystem list for this chain", tokens: [], contracts: [] });

/** The ecosystem entries for one chain, with checksummed addresses; empty for unknown chains. */
export function ecosystemFor(chainId: number): ChainEcosystem {
  const e = ECOSYSTEM[chainId];
  if (!e) return EMPTY(chainId);
  return {
    ...e,
    tokens: e.tokens.map((t) => ({ ...t, address: getAddress(t.address) })),
    contracts: e.contracts.map((c) => ({ ...c, address: getAddress(c.address) })),
  };
}

/** Consistency problems in a list: bad addresses, an address listed twice, a symbol used twice. */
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
