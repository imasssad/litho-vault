import { describe, expect, it } from "vitest";
import { KNOWN_CHAINS, TOKEN_LISTS, chainFromEnv, toHexChainId, ecosystemFor, ecosystemProblems, tokenListProblems } from "../src";

describe("ecosystem registry", () => {
  it("every list is consistent: shared shape, checksummed, no address or symbol twice", () => {
    for (const [chainId, file] of Object.entries(TOKEN_LISTS)) expect(tokenListProblems(file, Number(chainId)), `chain ${chainId}`).toEqual([]);
    expect(Object.keys(TOKEN_LISTS[9005]!).sort()).toEqual(["chainId", "fetchedAt", "source", "tokens"]);
    expect(TOKEN_LISTS[700777]!.tokens).toHaveLength(10);
    expect(TOKEN_LISTS[900523]!.tokens).toHaveLength(12);
  });

  it("loads only verified entries, and refuses lists with hidden characters or the wrong chain", () => {
    const file = { chainId: 9005, source: "test", fetchedAt: "2026-10-03", tokens: [
      { symbol: "AAA", name: "A token", decimals: 18, address: "0x599a7E135f1790ae117b4EdDc0422D24Bc766161", verified: false },
    ] };
    expect(tokenListProblems(file, 9005)).toEqual([]);
    expect(tokenListProblems(file, 700777)).toEqual(["The list is for chain 9005, not 700777"]);
    expect(tokenListProblems({ ...file, fetchedAt: "" })).toEqual(["fetchedAt is required once the list has tokens"]);
    expect(tokenListProblems({ ...file, tokens: [{ ...file.tokens[0]!, name: "A\u202etoken" }] })[0]).toMatch(/hidden characters/);
    // Mainnet carries LAX and DGN, both verified through the LithoVM gateway by the token-list
    // workflow (LAX 2026-11-25, DGN 2026-12-30), so they are loaded — as their own kind, never as
    // ERC-20s. Nothing unverified is ever loaded, which is what keeps a failed entry out.
    expect(ecosystemFor(9005).unverified).toBe(0);
    // A Lithic token keeps its own kind beside an ordinary ERC-20: the two are read and moved by
    // entirely different means, so a list that flattened them would be a bug waiting to happen.
    // DGN is the case that proves it is not LAX-specific — the explorer types it LEP100 like every
    // other entry, and an ERC-20 read of it finds no code at the address at all.
    expect(ecosystemFor(9005).tokens.map((t) => [t.symbol, t.kind])).toEqual([
      ["LAX", "lithic-ft"],
      ["WLITHO", "erc20"],
      ["DGN", "lithic-ft"],
    ]);
  });

  it("carries a Lithic token as its own kind once verified, never as an ERC-20", () => {
    const file = {
      chainId: 9005,
      source: "test",
      fetchedAt: "2026-11-25",
      tokens: [{ symbol: "LAX", name: "LAX", decimals: 18, address: "0x29147bEbb1C49C3a54aA464137611FE708886df3", verified: true, type: "lithic-ft" as const }],
    };
    expect(tokenListProblems(file, 9005)).toEqual([]);
    // The kind has to survive the list, because code that built an ERC-20 transfer for a Lithic
    // token would send calldata to an address that holds no EVM code.
    expect(ecosystemFor(9005).tokens.filter((t) => t.kind === "lithic-ft").map((t) => t.symbol)).toEqual(["LAX", "DGN"]);
    const entry = { ...file.tokens[0]! };
    expect(entry.type).toBe("lithic-ft");
  });

  it("is keyed by chain, so no network's tokens appear on another", () => {
    const makalu = ecosystemFor(700777);
    const kamet = ecosystemFor(900523);
    expect(makalu.tokens.map((t) => t.symbol)).toContain("wLITHO");
    expect(kamet.tokens.map((t) => t.symbol)).toContain("QTT");
    const makaluAddresses = new Set(makalu.tokens.map((t) => t.address));
    expect(kamet.tokens.some((t) => makaluAddresses.has(t.address))).toBe(false);
    expect(ecosystemFor(9005).tokens.map((t) => t.symbol)).toEqual(["LAX", "WLITHO", "DGN"]); // the mainnet tokens this release vouches for
    expect(ecosystemFor(31337)).toMatchObject({ tokens: [], contracts: [] });
    // The same symbol is a different contract, with a different name, on each testnet.
    const lax = (e: typeof makalu) => e.tokens.find((t) => t.symbol === "LAX")!;
    expect(lax(makalu)).toMatchObject({ address: "0x1Cde2Ca6c2ab8622003ebe06e382bC07850d4B8d", name: "LAX Token" });
    expect(lax(kamet)).toMatchObject({ address: "0xe8f504f9cE5391Fb5968b317f0b24b8A0306ACeb", name: "Lithosphere Algo" });
  });

  it("finds problems in a bad list", () => {
    const bad = {
      chainId: 1,
      source: "test",
      unverified: 0,
      tokens: [
        { address: "0x599a7e135f1790ae117b4eddc0422d24bc766161", kind: "erc20" as const, symbol: "A", name: "A", decimals: 18 },
        { address: "0x599a7E135f1790ae117b4EdDc0422D24Bc766161", kind: "erc20" as const, symbol: "a", name: "A", decimals: 99 },
      ],
      contracts: [{ address: "0x12", label: "x", category: "other" as const }],
    };
    expect(ecosystemProblems(bad)).toEqual([
      "0x599a7e135f1790ae117b4eddc0422d24bc766161 is not checksummed",
      "0x599a7E135f1790ae117b4EdDc0422D24Bc766161 is listed twice",
      "Invalid address 0x12",
      "Symbol a is used twice",
      "a has invalid decimals",
    ]);
  });

  it("knows the Lithosphere testnets' RPC and explorer", () => {
    expect(KNOWN_CHAINS.map((c) => c.id)).toEqual([9005, 700777, 900523, 31337]);
    expect(KNOWN_CHAINS.slice(0, 3).map((c) => toHexChainId(c.id))).toEqual(["0x232d", "0xab169", "0xdbdab"]);
    for (const c of KNOWN_CHAINS.slice(0, 3)) expect(c.nativeCurrency).toEqual({ name: "Lithosphere", symbol: "LITHO", decimals: 18 });
    expect(chainFromEnv({ CHAIN_ID: "700777" }).fallbackRpcUrls).toEqual(["https://rpc-2.litho.ai"]);
    expect(chainFromEnv({ CHAIN_ID: "700777", RPC_URL: "https://vault.example/rpc/makalu" }).fallbackRpcUrls).toBeUndefined();
    const makalu = chainFromEnv({ CHAIN_ID: "700777" });
    expect(makalu).toMatchObject({ name: "Lithosphere Makalu (testnet)", rpcUrl: "https://rpc.litho.ai", explorerUrl: "https://makalu.litho.ai", testnet: true });
    expect(chainFromEnv({ CHAIN_ID: "900523", RPC_URL: "https://vault.example/rpc/kamet" }).rpcUrl).toBe("https://vault.example/rpc/kamet");
    const freeze = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
    expect(chainFromEnv({ CHAIN_ID: "31337", FACTORY: freeze, FREEZE_GUARD: freeze }).contracts?.freezeGuard).toBe(freeze);
  });
});
