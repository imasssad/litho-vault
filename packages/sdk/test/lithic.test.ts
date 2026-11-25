import { describe, expect, it } from "vitest";
import {
  GATEWAY_CALL_SELECTOR,
  LAX_MAINNET,
  LITHIC_GATEWAY,
  LITHO_NATIVE_LAB_TOPIC,
  confirmsLithicTransfer,
  decodeGatewayCall,
  decodeGatewayReturn,
  decodeLval,
  encodeLval,
  gatewayCallData,
  lithicDeployAddress,
  lithicSelector,
  lithicTransferCall,
  parseGatewayLogs,
  readLithic,
  type LithicValue,
} from "../src/lithic";

/**
 * Every expected value here comes from KaJ Labs' Lithic integration docs (2026-11-21), not from
 * running our own code: the LVAL test vector and the selector in §2 of the protocol reference,
 * and the worked `balance_of` calldata in §2.
 */
const HOLDER = "0xc2C32EB0601E01BD3C9573bf2f865aeEcb38C73b";

describe("LVAL encoding", () => {
  it("matches the specification's own test vector", () => {
    // 01_PROTOCOL_REFERENCE §2: ["Aé", ""] → 4c56414c01000206000341c3a9060000
    const encoded = encodeLval([
      { type: "string", value: "Aé" },
      { type: "string", value: "" },
    ]);
    expect(encoded).toBe("0x4c56414c01000206000341c3a9060000");
    expect(decodeLval(encoded)).toEqual([
      { type: "string", value: "Aé" },
      { type: "string", value: "" },
    ]);
  });

  it("round-trips every type LVAL has", () => {
    const values: LithicValue[] = [
      { type: "u64", value: 18n },
      { type: "u256", value: 10n ** 28n },
      { type: "bool", value: true },
      { type: "bool", value: false },
      { type: "address", value: HOLDER },
      { type: "bytes32", value: lithicSelector("transfer(address,u256)") },
      { type: "string", value: "LAX" },
    ];
    expect(decodeLval(encodeLval(values))).toEqual(values);
  });

  it("encodes an address as 12 zero bytes then the 20 address bytes", () => {
    const encoded = encodeLval([{ type: "address", value: HOLDER }]);
    expect(encoded).toBe("0x4c56414c01000104" + "000000000000000000000000" + HOLDER.slice(2).toLowerCase());
  });

  it("refuses a non-canonical u64 word, whose top 24 bytes carry data", () => {
    const canonical = encodeLval([{ type: "u64", value: 1n }]);
    const spoiled = "0x4c56414c01000101" + "01" + canonical.slice(2 + 16 + 2);
    expect(() => decodeLval(spoiled)).toThrow(/canonical/);
  });

  it("refuses a bool that is neither 0 nor 1", () => {
    const spoiled = "0x4c56414c01000103" + "02".padStart(64, "0");
    expect(() => decodeLval(spoiled)).toThrow(/neither 0 nor 1/);
  });

  it("refuses trailing bytes, a truncated envelope and an unknown tag", () => {
    const one = encodeLval([{ type: "u256", value: 7n }]);
    expect(() => decodeLval(one + "ff")).toThrow(/trailing/);
    expect(() => decodeLval(one.slice(0, -2))).toThrow(/truncated/);
    expect(() => decodeLval("0x4c56414c0100010f")).toThrow(/unknown LVAL tag/);
  });

  it("refuses an envelope that is not LVAL version 1", () => {
    expect(() => decodeLval("0x4c56414c020001020000")).toThrow(/unsupported LVAL version|not an LVAL/);
  });

  it("refuses more values than an envelope may hold", () => {
    const many = Array.from({ length: 65 }, () => ({ type: "u64", value: 1n }) as LithicValue);
    expect(() => encodeLval(many)).toThrow(/at most 64/);
  });
});

describe("Lithic selectors", () => {
  it("is the full 32-byte keccak of the signature, as the spec states for transfer", () => {
    // 01_PROTOCOL_REFERENCE §1.
    expect(lithicSelector("transfer(address,u256)")).toBe(
      "0xf61367304e4e32065cad538b10a44bb599f78e0771530108572d225c74122c1f",
    );
    expect(lithicSelector("transfer(address,u256)")).toHaveLength(66); // 32 bytes, not 4
  });

  it("matches the balance_of selector in the worked mainnet example", () => {
    expect(lithicSelector("balance_of(address)")).toBe(
      "0xb144adfb505c053e0d50877cc29fb830ff028d3498efa8f33757758d63bec35d",
    );
  });

  it("is not the EVM 4-byte selector of the same-looking function", () => {
    // transfer(address,uint256) is 0xa9059cbb on ERC-20; Lithic's types and length both differ.
    expect(lithicSelector("transfer(address,u256)").slice(0, 10)).not.toBe("0xa9059cbb");
  });
});

describe("gateway calldata", () => {
  it("reproduces the worked balance_of calldata from the protocol reference", () => {
    // §2: contract word, 32-byte selector, args offset 0x60, args length 40, then the envelope.
    const data = gatewayCallData(LAX_MAINNET, "balance_of(address)", [{ type: "address", value: HOLDER }]);
    expect(data.slice(0, 10)).toBe(GATEWAY_CALL_SELECTOR);
    const expected =
      GATEWAY_CALL_SELECTOR +
      "00000000000000000000000029147bebb1c49c3a54aa464137611fe708886df3" +
      "b144adfb505c053e0d50877cc29fb830ff028d3498efa8f33757758d63bec35d" +
      "0000000000000000000000000000000000000000000000000000000000000060" +
      "0000000000000000000000000000000000000000000000000000000000000028" +
      "4c56414c01000104000000000000000000000000c2c32eb0601e01bd3c9573bf2f865aeecb38c73b" +
      "000000000000000000000000000000000000000000000000";
    expect(data.toLowerCase()).toBe(expected.toLowerCase());
  });

  it("decodes back to the contract, selector and arguments", () => {
    const data = gatewayCallData(LAX_MAINNET, "transfer(address,u256)", [
      { type: "address", value: HOLDER },
      { type: "u256", value: 25n * 10n ** 18n },
    ]);
    const decoded = decodeGatewayCall(data);
    expect(decoded).not.toBeNull();
    expect(decoded!.contract).toBe(LAX_MAINNET);
    expect(decoded!.signature).toBe("transfer(address,u256)");
    expect(decoded!.args).toEqual([
      { type: "address", value: HOLDER },
      { type: "u256", value: 25n * 10n ** 18n },
    ]);
  });

  it("refuses calldata that is not a canonical gateway call", () => {
    const data = gatewayCallData(LAX_MAINNET, "transfer(address,u256)", [
      { type: "address", value: HOLDER },
      { type: "u256", value: 1n },
    ]);
    // Trailing calldata past the padded tail: the runtime rejects it, so we never summarise it.
    expect(decodeGatewayCall(data + "ff")).toBeNull();
    // A different offset is non-canonical ABI; strict decoding on the far side fails the call.
    const moved = data.slice(0, 10 + 128) + "0000000000000000000000000000000000000000000000000000000000000080" + data.slice(10 + 192);
    expect(decodeGatewayCall(moved)).toBeNull();
    // Another function altogether.
    expect(decodeGatewayCall("0xa9059cbb" + "00".repeat(64))).toBeNull();
    expect(decodeGatewayCall("0x")).toBeNull();
  });

  it("builds a transfer as an EVM call to the gateway with value 0", () => {
    const call = lithicTransferCall(LAX_MAINNET, HOLDER, 5n);
    expect(call.to).toBe(LITHIC_GATEWAY);
    expect(call.value).toBe(0n); // a non-zero value fails and burns all gas
    expect(decodeGatewayCall(call.data)!.signature).toBe("transfer(address,u256)");
  });
});

describe("reads through the gateway", () => {
  /** A provider that records what it was asked and answers with an ABI-wrapped LVAL envelope. */
  function fakeProvider(answer: LithicValue) {
    const sent: { to: string; data: string; from?: string; value?: bigint }[] = [];
    const lval = encodeLval([answer]).slice(2);
    const length = (lval.length / 2).toString(16).padStart(64, "0");
    const padded = "0".repeat(((64 - (lval.length % 64)) % 64));
    return {
      sent,
      call: async (tx: { to: string; data: string; from?: string; value?: bigint }) => {
        sent.push(tx);
        return "0x" + "20".padStart(64, "0") + length + lval + padded;
      },
    };
  }

  it("decodes a u256 answer and always sends a non-zero from", async () => {
    const provider = fakeProvider({ type: "u256", value: 10n ** 28n });
    const value = await readLithic(provider, LAX_MAINNET, "balance_of(address)", [{ type: "address", value: HOLDER }]);
    expect(value).toEqual({ type: "u256", value: 10n ** 28n });
    expect(provider.sent[0]!.to).toBe(LITHIC_GATEWAY);
    expect(provider.sent[0]!.from).toMatch(/^0x0{39}1$/); // mandatory, or the node refuses the call
    expect(provider.sent[0]!.value).toBe(0n);
  });

  it("refuses an answer whose type is not the one the convention promises", async () => {
    // decimals() answers u64; a token answering uint8-like u256 is not this convention.
    const provider = fakeProvider({ type: "u256", value: 18n });
    await expect(readLithic(provider, LAX_MAINNET, "decimals()")).rejects.toThrow(/not the expected u64/);
  });

  it("refuses a return envelope holding other than exactly one value", () => {
    const two = encodeLval([{ type: "u64", value: 1n }, { type: "u64", value: 2n }]).slice(2);
    const length = (two.length / 2).toString(16).padStart(64, "0");
    const padded = "0".repeat((64 - (two.length % 64)) % 64);
    expect(() => decodeGatewayReturn("0x" + "20".padStart(64, "0") + length + two + padded)).toThrow(/exactly one value/);
  });
});

describe("gateway logs", () => {
  const transferValues = encodeLval([
    { type: "address", value: HOLDER },
    { type: "address", value: LAX_MAINNET },
    { type: "u256", value: 25n * 10n ** 18n },
  ]);

  function log(body: unknown, address = LITHIC_GATEWAY, topic = LITHO_NATIVE_LAB_TOPIC) {
    const json = JSON.stringify(body);
    let data = "0x";
    for (const byte of new TextEncoder().encode(json)) data += byte.toString(16).padStart(2, "0");
    return { address, topics: [topic], data };
  }

  it("reads a Transfer event out of the raw-JSON log data", () => {
    const receipt = {
      logs: [log({ Events: [{ contract: LAX_MAINNET.toLowerCase(), name: "Transfer", values: transferValues }] })],
    };
    const { events } = parseGatewayLogs(receipt);
    expect(events).toHaveLength(1);
    expect(events[0]!.name).toBe("Transfer");
    expect(events[0]!.contract).toBe(LAX_MAINNET);
    expect(events[0]!.values[2]).toEqual({ type: "u256", value: 25n * 10n ** 18n });
    expect(confirmsLithicTransfer(receipt, LAX_MAINNET, HOLDER, LAX_MAINNET)).toBe(true);
    expect(confirmsLithicTransfer(receipt, LAX_MAINNET, LAX_MAINNET, HOLDER)).toBe(false);
  });

  it("reads a deployment entry", () => {
    const { deployments } = parseGatewayLogs({
      logs: [
        log({
          Deployments: [
            { codeHash: "0x" + "bf".repeat(32), contract: LAX_MAINNET.toLowerCase(), creator: HOLDER.toLowerCase() },
          ],
        }),
      ],
    });
    expect(deployments).toEqual([
      { codeHash: "0x" + "bf".repeat(32), contract: LAX_MAINNET, creator: HOLDER },
    ]);
  });

  it("ignores logs from another address or with another topic", () => {
    const body = { Events: [{ contract: LAX_MAINNET.toLowerCase(), name: "Transfer", values: transferValues }] };
    expect(parseGatewayLogs({ logs: [log(body, HOLDER)] }).events).toEqual([]);
    expect(parseGatewayLogs({ logs: [log(body, LITHIC_GATEWAY, "0x" + "11".repeat(32))] }).events).toEqual([]);
  });

  it("drops an event whose values do not decode rather than reporting a guess", () => {
    const { events } = parseGatewayLogs({
      logs: [log({ Events: [{ contract: LAX_MAINNET.toLowerCase(), name: "Transfer", values: "0xdeadbeef" }] })],
    });
    expect(events).toEqual([]);
  });
});

describe("address derivation", () => {
  it("derives a top-level deploy address from the documented preimage", () => {
    const derived = lithicDeployAddress(9005, HOLDER, 0, "0x" + "00".repeat(32));
    expect(derived).toMatch(/^0x[0-9a-fA-F]{40}$/);
    // The formula is deterministic in all five inputs: the nonce alone moves the address.
    expect(lithicDeployAddress(9005, HOLDER, 1, "0x" + "00".repeat(32))).not.toBe(derived);
    expect(lithicDeployAddress(9006, HOLDER, 0, "0x" + "00".repeat(32))).not.toBe(derived);
  });
});
