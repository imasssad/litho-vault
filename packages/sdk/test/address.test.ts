import { describe, expect, it } from "vitest";
import {
  bech32DecodeWords,
  displayAccount,
  evmAddress,
  fromLithoAddress,
  isAnyAddress,
  isLithoAddress,
  parseAddress,
  shortAccount,
  shortAddress,
  shortEvmAddress,
  toLithoAddress,
} from "../src";

// Computed with @scure/base's bech32 (cross-checked on 500 random addresses).
const VECTORS: [string, string][] = [
  ["0x742d35Cc6634C0532925a3b844Bc454e4438f44e", "litho1wskntnrxxnq9x2f95wuyf0z9fezr3azwerumnt"],
  ["0x0000000000000000000000000000000000000000", "litho1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqrsvch2"],
  ["0xFFfFfFffFFfffFFfFFfFFFFFffFFFffffFfFFFfF", "litho1llllllllllllllllllllllllllllllll0pdhsq"],
  ["0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "litho1wzvhjux9rqfdcwspp37srdgwp5tac7wgm9n203"],
];

describe("litho1 addresses", () => {
  it("converts both ways, losslessly", () => {
    for (const [evm, litho] of VECTORS) {
      expect(toLithoAddress(evm)).toBe(litho);
      expect(toLithoAddress(evm.toLowerCase())).toBe(litho);
      expect(fromLithoAddress(litho)).toBe(evm);
      expect(fromLithoAddress(litho.toUpperCase())).toBe(evm);
    }
  });

  it("accepts either form as input and rejects everything else", () => {
    const [evm, litho] = VECTORS[3]!;
    expect(parseAddress(`  ${litho}  `)).toBe(evm);
    expect(parseAddress(evm.toLowerCase())).toBe(evm);
    expect(isAnyAddress(litho)).toBe(true);
    // A changed character breaks the checksum; mixed case, other prefixes and wrong lengths fail.
    const typo = `${litho.slice(0, -1)}${litho.endsWith("q") ? "p" : "q"}`;
    expect(parseAddress(typo)).toBeNull();
    expect(parseAddress(`${litho.slice(0, 10)}${litho.slice(10).toUpperCase()}`)).toBeNull();
    expect(parseAddress("cosmos1wzvhjux9rqfdcwspp37srdgwp5tac7wgm9n203")).toBeNull();
    expect(isLithoAddress("litho1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")).toBe(false);
    expect(parseAddress("0x123")).toBeNull();
    expect(parseAddress("")).toBeNull();
  });

  it("validates bech32 checksums as BIP-173 specifies", () => {
    for (const valid of [
      "A12UEL5L",
      "a12uel5l",
      "abcdef1qpzry9x8gf2tvdw0s3jn54khce6mua7lmqqqxw",
      "11qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqc8247j",
      "split1checkupstagehandshakeupstreamerranterredcaperred2y9e3w",
    ]) {
      expect(bech32DecodeWords(valid), valid).not.toBeNull();
    }
    for (const invalid of ["pzry9x0s0muk", "1pzry9x0s0muk", "x1b4n0q5v", "li1dgmt3", "A1G7SGD8", "10a06t8", "1qzzfhee", "a12UEL5L"]) {
      expect(bech32DecodeWords(invalid), invalid).toBeNull();
    }
  });

  it("shows every address as litho1, with 0x as the secondary form", () => {
    const [evm, litho] = VECTORS[3]!;
    expect(displayAccount(evm)).toBe(litho);
    expect(displayAccount(litho)).toBe(litho);
    expect(shortAccount(evm)).toBe("litho1wzvh...n203");
    expect(shortAccount(litho, 6)).toBe("litho1wzvhju...m9n203");
    expect(shortAddress(evm)).toBe("litho1wzvh...n203");
    expect(evmAddress(litho)).toBe(evm);
    expect(shortEvmAddress(litho)).toBe("0x7099...79C8");
    expect(displayAccount("not an address")).toBe("not an address");
    expect(shortEvmAddress("not an address")).toBe("not an address");
  });
});

describe("litho1 in builders, vault creation and summaries", async () => {
  const { callBuilders, adminCalls, validateVaultConfig, decodeCall, Registry, SignerType } = await import("../src");
  const { provider } = await import("./helpers");
  const [evm, litho] = VECTORS[3]!;

  it("builders take litho1 and encode 0x, so what is signed is unchanged", () => {
    expect(callBuilders.native(litho, 5n)).toEqual(callBuilders.native(evm, 5n));
    expect(callBuilders.tokenTransfer(evm, litho, 1n)).toEqual(callBuilders.tokenTransfer(evm, evm, 1n));
    const vault = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
    expect(adminCalls(vault).addSigner(litho, SignerType.KEY, 2)).toEqual(adminCalls(vault).addSigner(evm, SignerType.KEY, 2));
    expect(() => callBuilders.native(`${litho.slice(0, -1)}x`, 1n)).toThrow(/Invalid recipient|Invalid/);
  });

  it("one account typed in both forms is one signer", () => {
    const errors = validateVaultConfig({ signers: [{ address: evm, type: SignerType.KEY }, { address: litho, type: SignerType.KEY }], threshold: 1, minHumanApprovals: 1, salt: `0x${"00".repeat(32)}` });
    expect(errors.some((e) => /listed twice/.test(e))).toBe(true);
  });

  it("summaries name recipients as litho1 on every chain", async () => {
    const registry = new Registry(provider);
    const vault = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
    const send = callBuilders.native(evm, 10n ** 18n);
    expect((await decodeCall(send, 0, { vault, registry, chainId: 9005 })).summary).toBe("Send 1.0 LITHO to litho1wzvh...n203");
    expect((await decodeCall(send, 0, { vault, registry, chainId: 31337 })).summary).toBe("Send 1.0 LITHO to litho1wzvh...n203");
    registry.label(evm, "Treasury desk", "eoa");
    expect((await decodeCall(send, 0, { vault, registry, chainId: 9005 })).summary).toBe("Send 1.0 LITHO to Treasury desk (litho1wzvh...n203)");
  });
});
