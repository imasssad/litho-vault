import { describe, expect, it } from "vitest";
import { ECOSYSTEM, KNOWN_CHAINS, chainFromEnv, ecosystemFor, ecosystemProblems } from "../src";

describe("ecosystem registry", () => {
  it("every list is consistent: checksummed, no address or symbol twice", () => {
    for (const e of Object.values(ECOSYSTEM)) expect(ecosystemProblems(e), `chain ${e.chainId}`).toEqual([]);
  });

  it("is keyed by chain, so no network's tokens appear on another", () => {
    const makalu = ecosystemFor(700777);
    const kamet = ecosystemFor(900523);
    expect(makalu.tokens.map((t) => t.symbol)).toContain("wLITHO");
    expect(kamet.tokens.map((t) => t.symbol)).toContain("QTT");
    const makaluAddresses = new Set(makalu.tokens.map((t) => t.address));
    expect(kamet.tokens.some((t) => makaluAddresses.has(t.address))).toBe(false);
    expect(ecosystemFor(9005).tokens).toEqual([]); // until the official mainnet list is published
    expect(ecosystemFor(31337)).toMatchObject({ tokens: [], contracts: [] });
  });

  it("finds problems in a bad list", () => {
    const bad = {
      chainId: 1,
      source: "test",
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
    const makalu = chainFromEnv({ CHAIN_ID: "700777" });
    expect(makalu).toMatchObject({ name: "Lithosphere Makalu (testnet)", rpcUrl: "https://rpc.litho.ai", explorerUrl: "https://makalu.litho.ai", testnet: true });
    expect(chainFromEnv({ CHAIN_ID: "900523", RPC_URL: "https://vault.example/rpc/kamet" }).rpcUrl).toBe("https://vault.example/rpc/kamet");
    const freeze = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
    expect(chainFromEnv({ CHAIN_ID: "31337", FACTORY: freeze, FREEZE_GUARD: freeze }).contracts?.freezeGuard).toBe(freeze);
  });
});
