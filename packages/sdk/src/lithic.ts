/**
 * Lithic: native LithoVM contracts on LITHO mainnet, reached through one EVM gateway.
 *
 * A Lithic contract is **not** an EVM contract. Its address holds no EVM code (`eth_getCode`
 * returns `0x`), so every ERC-20 reflex — `balanceOf`, `Transfer` logs, "does it have code" —
 * finds nothing there. Everything goes through the gateway at
 * `0x000000000000000000000000000000000000f000` over the ordinary EVM JSON-RPC.
 *
 * What this module gives the rest of the system:
 * - the LVAL value codec (the only argument/return/event encoding Lithic has);
 * - 32-byte selectors (Lithic selectors are the FULL keccak of the signature, not 4 bytes);
 * - gateway calldata builders and a read helper;
 * - decoding of a gateway call, so a proposal that moves a Lithic token can be shown to a
 *   signer as "Send 25 LAX to litho1…" instead of an opaque call to `0x…f000`;
 * - decoding of the single `LithoNativeLab` log a successful gateway call emits.
 *
 * Deliberately NOT here: anything that asks a Lithic contract for state from EVM `view` code.
 * The gateway rejects STATICCALL (and burns all gas), so a Solidity `view` function cannot read
 * Lithic state at all. That one rule is why the vault's measured-outflow guard can never weigh a
 * Lithic token, and why `review.ts` warns that a vault's asset limits do not bound one.
 *
 * Source: KaJ Labs' "Lithic on LITHO mainnet" integration docs, 2026-11-21 (01_PROTOCOL_REFERENCE
 * §1–§7). Tested against that spec's own vectors; see test/lithic.test.ts.
 */
import { getAddress, keccak256, toUtf8Bytes, toUtf8String } from "ethers";
import type { Address, Hex } from "./types";

/** The one EVM entry point to the LithoVM runtime. Every Lithic call goes here. */
export const LITHIC_GATEWAY: Address = "0x000000000000000000000000000000000000f000";

/**
 * Before this block a call to the gateway did nothing and returned `0x`, so there are no gateway
 * logs to scan earlier than this and no Lithic state to read.
 */
export const LITHIC_ACTIVE_BLOCK = 14_946_527;

/** `keccak256("LithoNativeLab(bytes)")`: the only topic a gateway log carries. */
export const LITHO_NATIVE_LAB_TOPIC: Hex = "0x093843f5e9eb40384e28a2de05071eb8158d09a803dec22fa5b5fb21a61e29a2";

/** `call(address contract, bytes32 selector, bytes args)` on the gateway. */
export const GATEWAY_CALL_SELECTOR: Hex = "0xcf511cf7";
/** `deploy(bytes code, bytes32 initializer, bytes args)` on the gateway. */
export const GATEWAY_DEPLOY_SELECTOR: Hex = "0x36605535";

/** LAX, the first Lithic token on LITHO mainnet (18 decimals). */
export const LAX_MAINNET: Address = "0x29147bEbb1C49C3a54aA464137611FE708886df3";

/** The only types LVAL has. No arrays, no raw bytes, no signed integers, no u8/u128. */
export type LithicType = "u64" | "u256" | "bool" | "address" | "bytes32" | "string";

export interface LithicValue {
  type: LithicType;
  /** bigint for u64/u256, boolean for bool, checksummed address, 0x-hex for bytes32, string. */
  value: bigint | boolean | string;
}

const TAG: Record<LithicType, number> = { u64: 1, u256: 2, bool: 3, address: 4, bytes32: 5, string: 6 };
const TYPE_OF_TAG: Record<number, LithicType> = { 1: "u64", 2: "u256", 3: "bool", 4: "address", 5: "bytes32", 6: "string" };

/** "LVAL" + version 0x01. */
const LVAL_HEADER = Uint8Array.from([0x4c, 0x56, 0x41, 0x4c, 0x01]);

// Envelope limits (01_PROTOCOL_REFERENCE §2). Exceeding any of them is rejected by the runtime,
// so we refuse to build such an envelope rather than send one that fails with no reason.
const MAX_VALUES = 64;
const MAX_STRING_BYTES = 4096;
const MAX_ENVELOPE_BYTES = 65_536;

const U64_MAX = (1n << 64n) - 1n;
const U256_MAX = (1n << 256n) - 1n;

export class LithicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LithicError";
  }
}

function bytesFromHex(hex: Hex, what: string): Uint8Array {
  if (typeof hex !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(hex)) {
    throw new LithicError(`${what} is not 0x-prefixed hex of whole bytes`);
  }
  const out = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  return out;
}

function hexFromBytes(bytes: Uint8Array): Hex {
  let out = "0x";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function word(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0 && v > 0n; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function bigintFromWord(bytes: Uint8Array): bigint {
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return v;
}

function asBigint(value: LithicValue["value"], type: LithicType): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(value)) return BigInt(value);
  throw new LithicError(`${type} value is not an integer: ${String(value)}`);
}

/**
 * Encodes one LVAL envelope: `"LVAL" 0x01 | u16 BE count | count × (tag | payload)`.
 *
 * Every word is big-endian and canonical, which the runtime checks: a `u64` whose top 24 bytes
 * are not zero, or a `bool` that is not 0 or 1, is rejected on arrival, so it is rejected here.
 */
export function encodeLval(values: readonly LithicValue[]): Hex {
  if (values.length > MAX_VALUES) throw new LithicError(`an LVAL envelope holds at most ${MAX_VALUES} values, got ${values.length}`);
  const parts: Uint8Array[] = [LVAL_HEADER, Uint8Array.from([(values.length >> 8) & 0xff, values.length & 0xff])];
  for (const [i, v] of values.entries()) {
    const tag = TAG[v.type];
    if (tag === undefined) throw new LithicError(`value ${i}: unknown Lithic type ${String(v.type)}`);
    parts.push(Uint8Array.from([tag]));
    switch (v.type) {
      case "u64": {
        const n = asBigint(v.value, "u64");
        if (n < 0n || n > U64_MAX) throw new LithicError(`value ${i}: u64 out of range`);
        parts.push(word(n));
        break;
      }
      case "u256": {
        const n = asBigint(v.value, "u256");
        if (n < 0n || n > U256_MAX) throw new LithicError(`value ${i}: u256 out of range`);
        parts.push(word(n));
        break;
      }
      case "bool": {
        if (typeof v.value !== "boolean") throw new LithicError(`value ${i}: bool expects true or false`);
        parts.push(word(v.value ? 1n : 0n));
        break;
      }
      case "address": {
        let checksummed: string;
        try {
          checksummed = getAddress(String(v.value));
        } catch {
          throw new LithicError(`value ${i}: not an address: ${String(v.value)}`);
        }
        parts.push(word(BigInt(checksummed)));
        break;
      }
      case "bytes32": {
        const raw = bytesFromHex(String(v.value) as Hex, `value ${i}`);
        if (raw.length !== 32) throw new LithicError(`value ${i}: bytes32 needs exactly 32 bytes, got ${raw.length}`);
        parts.push(raw);
        break;
      }
      case "string": {
        const utf8 = toUtf8Bytes(String(v.value));
        if (utf8.length > MAX_STRING_BYTES) throw new LithicError(`value ${i}: string is ${utf8.length} bytes, over the ${MAX_STRING_BYTES} limit`);
        parts.push(Uint8Array.from([(utf8.length >> 8) & 0xff, utf8.length & 0xff]), utf8);
        break;
      }
    }
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  if (total > MAX_ENVELOPE_BYTES) throw new LithicError(`LVAL envelope is ${total} bytes, over the ${MAX_ENVELOPE_BYTES} limit`);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return hexFromBytes(out);
}

/**
 * Decodes one LVAL envelope, strictly: a wrong version, a truncated or over-long payload,
 * trailing bytes, a non-canonical word or invalid UTF-8 all throw rather than return a guess.
 *
 * Strictness is the point. This decoder is what the review screen shows a signer, so "we could
 * not read byte 7 but here is what we think it says" would be exactly the wrong answer.
 */
export function decodeLval(data: Hex): LithicValue[] {
  const bytes = bytesFromHex(data, "LVAL envelope");
  if (bytes.length < 7) throw new LithicError("LVAL envelope is shorter than its header");
  for (const [i, b] of LVAL_HEADER.entries()) {
    if (bytes[i] !== b) throw new LithicError("not an LVAL envelope, or an unsupported LVAL version");
  }
  const count = (bytes[5]! << 8) | bytes[6]!;
  if (count > MAX_VALUES) throw new LithicError(`LVAL envelope claims ${count} values, over the ${MAX_VALUES} limit`);
  const values: LithicValue[] = [];
  let at = 7;
  for (let i = 0; i < count; i++) {
    if (at >= bytes.length) throw new LithicError(`LVAL envelope ends inside value ${i}`);
    const tag = bytes[at++]!;
    const type = TYPE_OF_TAG[tag];
    if (!type) throw new LithicError(`value ${i}: unknown LVAL tag ${tag}`);
    if (type === "string") {
      if (at + 2 > bytes.length) throw new LithicError(`value ${i}: string length is truncated`);
      const length = (bytes[at]! << 8) | bytes[at + 1]!;
      at += 2;
      if (length > MAX_STRING_BYTES) throw new LithicError(`value ${i}: string claims ${length} bytes, over the ${MAX_STRING_BYTES} limit`);
      if (at + length > bytes.length) throw new LithicError(`value ${i}: string is truncated`);
      const utf8 = bytes.subarray(at, at + length);
      at += length;
      let text: string;
      try {
        text = toUtf8String(utf8);
      } catch {
        throw new LithicError(`value ${i}: string is not valid UTF-8`);
      }
      values.push({ type, value: text });
      continue;
    }
    if (at + 32 > bytes.length) throw new LithicError(`value ${i}: ${type} word is truncated`);
    const raw = bytes.subarray(at, at + 32);
    at += 32;
    switch (type) {
      case "u64": {
        for (let k = 0; k < 24; k++) {
          if (raw[k] !== 0) throw new LithicError(`value ${i}: u64 word is not canonical (top 24 bytes must be zero)`);
        }
        values.push({ type, value: bigintFromWord(raw) });
        break;
      }
      case "u256":
        values.push({ type, value: bigintFromWord(raw) });
        break;
      case "bool": {
        const n = bigintFromWord(raw);
        if (n > 1n) throw new LithicError(`value ${i}: bool word is neither 0 nor 1`);
        values.push({ type, value: n === 1n });
        break;
      }
      case "address": {
        for (let k = 0; k < 12; k++) {
          if (raw[k] !== 0) throw new LithicError(`value ${i}: address word has bytes above the 20 address bytes`);
        }
        values.push({ type, value: getAddress(hexFromBytes(raw.subarray(12))) });
        break;
      }
      case "bytes32":
        values.push({ type, value: hexFromBytes(raw) });
        break;
    }
  }
  if (at !== bytes.length) throw new LithicError(`LVAL envelope has ${bytes.length - at} trailing bytes`);
  return values;
}

/**
 * A Lithic function selector: the **full 32 bytes** of `keccak256(signature)`, where the
 * signature uses Lithic type names and snake_case — `transfer(address,u256)`, not
 * `transfer(address,uint256)`. The return type is not part of it.
 */
export function lithicSelector(signature: string): Hex {
  return keccak256(toUtf8Bytes(signature));
}

/** The 32-byte word an ABI-encoded argument occupies, as hex without the 0x. */
function abiWord(value: bigint | Hex): string {
  if (typeof value === "bigint") return value.toString(16).padStart(64, "0");
  return bytesFromHex(value, "word").reduce((s, b) => s + b.toString(16).padStart(2, "0"), "").padStart(64, "0");
}

/**
 * Calldata for `call(address,bytes32,bytes)` on the gateway: what a transaction (or an
 * `eth_call`) sends to move or read a Lithic contract's state.
 *
 * ABI decoding on the far side is strict — a non-canonical offset or a trailing byte fails the
 * call — so this builds the canonical encoding and nothing else.
 */
export function gatewayCallData(contract: Address, signature: string, args: readonly LithicValue[] = []): Hex {
  const lval = bytesFromHex(encodeLval(args), "args");
  const padded = (32 - (lval.length % 32)) % 32;
  return (
    GATEWAY_CALL_SELECTOR +
    abiWord(BigInt(getAddress(contract))) +
    abiWord(lithicSelector(signature)) +
    abiWord(0x60n) + // the args offset is always three words in
    abiWord(BigInt(lval.length)) +
    hexFromBytes(lval).slice(2) +
    "00".repeat(padded)
  );
}

export interface DecodedGatewayCall {
  /** The Lithic contract the call addresses (NOT the EVM target, which is the gateway). */
  contract: Address;
  /** The full 32-byte Lithic selector. */
  selector: Hex;
  /** The LVAL-encoded arguments, decoded. */
  args: LithicValue[];
  /** The signature this selector matches, when it is one this build knows. */
  signature: string | null;
}

/**
 * Reads back what `gatewayCallData` builds, for showing a signer what a proposal actually does.
 *
 * Returns null when the calldata is not a canonical gateway `call`. "Not canonical" is a refusal,
 * not a partial answer: the same reasoning as the LVT-10 fix, where calldata that re-encodes
 * differently than it decodes must never be summarised as if it were understood.
 */
export function decodeGatewayCall(data: Hex): DecodedGatewayCall | null {
  let bytes: Uint8Array;
  try {
    bytes = bytesFromHex(data, "calldata");
  } catch {
    return null;
  }
  // 4-byte selector + 3 head words + length word, then at least an empty LVAL envelope.
  if (bytes.length < 4 + 32 * 4 || hexFromBytes(bytes.subarray(0, 4)) !== GATEWAY_CALL_SELECTOR) return null;
  const head = (i: number) => bytes.subarray(4 + i * 32, 4 + (i + 1) * 32);
  const contractWord = head(0);
  for (let k = 0; k < 12; k++) if (contractWord[k] !== 0) return null;
  if (bigintFromWord(head(2)) !== 0x60n) return null; // non-canonical offset
  const length = bigintFromWord(head(3));
  if (length > BigInt(MAX_ENVELOPE_BYTES)) return null;
  const argsAt = 4 + 32 * 4;
  const argsEnd = argsAt + Number(length);
  if (argsEnd > bytes.length) return null;
  // ABI pads the tail to a whole word, and those pad bytes must be zero; anything else is
  // trailing calldata, which the runtime rejects and we refuse to summarise.
  const padded = (32 - (Number(length) % 32)) % 32;
  if (bytes.length !== argsEnd + padded) return null;
  for (let k = argsEnd; k < bytes.length; k++) if (bytes[k] !== 0) return null;
  let args: LithicValue[];
  try {
    args = decodeLval(hexFromBytes(bytes.subarray(argsAt, argsEnd)));
  } catch {
    return null;
  }
  const selector = hexFromBytes(head(1));
  return {
    contract: getAddress(hexFromBytes(contractWord.subarray(12))),
    selector,
    args,
    signature: KNOWN_SIGNATURE.get(selector.toLowerCase()) ?? null,
  };
}

/**
 * The fungible-token convention LAX defines. There is no formal native token standard yet, so
 * this is a convention rather than a standard — which is why a token is only treated as Lithic
 * fungible when every read below answers with the right **return type** (the selector does not
 * carry it).
 */
export const LITHIC_FT_READS = [
  "name()",
  "symbol()",
  "decimals()",
  "total_supply()",
  "balance_of(address)",
] as const;

/** Signatures this build knows, by lower-case 32-byte selector. */
export const KNOWN_SIGNATURE: Map<string, string> = new Map(
  [
    "name()",
    "symbol()",
    "decimals()",
    "total_supply()",
    "balance_of(address)",
    "allowance(address,address)",
    "transfer(address,u256)",
    "approve(address,u256)",
    "transfer_from(address,address,u256)",
    "admin()",
    "paused()",
    "is_frozen(address)",
  ].map((signature) => [lithicSelector(signature).toLowerCase(), signature] as const),
);

/** The return type each known signature answers with, so a caller can check what it got. */
export const KNOWN_RETURN: Record<string, LithicType> = {
  "name()": "string",
  "symbol()": "string",
  "decimals()": "u64", // u64, NOT a uint8 as on ERC-20
  "total_supply()": "u256",
  "balance_of(address)": "u256",
  "allowance(address,address)": "u256",
  "transfer(address,u256)": "bool",
  "approve(address,u256)": "bool",
  "transfer_from(address,address,u256)": "bool",
  "admin()": "address",
  "paused()": "bool",
  "is_frozen(address)": "bool",
};

/** The signatures that move value, and the position of the amount in their arguments. */
export const LITHIC_SPEND: Record<string, { amountAt: number; recipientAt: number | null; kind: "transfer" | "approval" }> = {
  "transfer(address,u256)": { amountAt: 1, recipientAt: 0, kind: "transfer" },
  "approve(address,u256)": { amountAt: 1, recipientAt: 0, kind: "approval" },
  "transfer_from(address,address,u256)": { amountAt: 2, recipientAt: 1, kind: "transfer" },
};

/** The least a provider must offer to read Lithic state: one `eth_call`. */
export interface LithicCaller {
  call(tx: { to: string; data: string; from?: string; value?: bigint }): Promise<string>;
}

/**
 * Any non-zero address works as the `from` of a read. It is mandatory: without it the node
 * answers "EVM origin does not match message sender" rather than returning data.
 */
export const READ_FROM: Address = "0x0000000000000000000000000000000000000001";

/** ABI-decodes the `bytes` a gateway call returns, then the LVAL envelope inside it. */
export function decodeGatewayReturn(returned: Hex): LithicValue {
  const bytes = bytesFromHex(returned, "return data");
  if (bytes.length < 64) throw new LithicError("gateway returned fewer bytes than one ABI `bytes` header");
  const offset = bigintFromWord(bytes.subarray(0, 32));
  if (offset !== 32n) throw new LithicError("gateway return has a non-canonical offset");
  const length = Number(bigintFromWord(bytes.subarray(32, 64)));
  if (64 + length > bytes.length) throw new LithicError("gateway return is truncated");
  const values = decodeLval(hexFromBytes(bytes.subarray(64, 64 + length)));
  if (values.length !== 1) throw new LithicError(`a Lithic function returns exactly one value, got ${values.length}`);
  return values[0]!;
}

/**
 * Reads one value from a Lithic contract through the gateway.
 *
 * `expect` is worth passing: the selector does not carry the return type, so a token that
 * answers `decimals()` with something other than a `u64` is not the convention it looks like.
 */
export async function readLithic(
  provider: LithicCaller,
  contract: Address,
  signature: string,
  args: readonly LithicValue[] = [],
  expect?: LithicType,
): Promise<LithicValue> {
  const returned = await provider.call({
    to: LITHIC_GATEWAY,
    data: gatewayCallData(contract, signature, args),
    from: READ_FROM, // mandatory, even for a read
    value: 0n,
  });
  const value = decodeGatewayReturn(returned);
  const wanted = expect ?? KNOWN_RETURN[signature];
  if (wanted && value.type !== wanted) {
    throw new LithicError(`${signature} answered a ${value.type}, not the expected ${wanted}`);
  }
  return value;
}

export interface LithicTokenInfo {
  address: Address;
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: bigint;
}

/**
 * Identifies a Lithic fungible token by asking it, through the gateway, for the whole
 * convention — and checking the return type of each answer.
 *
 * Never identify one by "the address has code": `eth_getCode` returns `0x` for every Lithic
 * contract, so a code check makes a wallet treat a token as an ordinary account.
 */
export async function lithicTokenInfo(provider: LithicCaller, contract: Address): Promise<LithicTokenInfo | null> {
  try {
    const [name, symbol, decimals, totalSupply] = await Promise.all([
      readLithic(provider, contract, "name()", [], "string"),
      readLithic(provider, contract, "symbol()", [], "string"),
      readLithic(provider, contract, "decimals()", [], "u64"),
      readLithic(provider, contract, "total_supply()", [], "u256"),
    ]);
    // balance_of must exist too, or it is not a token anyone can hold.
    await readLithic(provider, contract, "balance_of(address)", [{ type: "address", value: READ_FROM }], "u256");
    return {
      address: getAddress(contract),
      name: String(name.value),
      symbol: String(symbol.value),
      decimals: Number(decimals.value as bigint),
      totalSupply: totalSupply.value as bigint,
    };
  } catch {
    return null;
  }
}

/** A Lithic token balance, in base units. */
export async function lithicBalanceOf(provider: LithicCaller, token: Address, holder: Address): Promise<bigint> {
  const value = await readLithic(provider, token, "balance_of(address)", [{ type: "address", value: holder }], "u256");
  return value.value as bigint;
}

/**
 * The states that make a transfer fail. Worth reading before sending, because a failed Lithic
 * call carries **no reason**: status 0, `execution reverted`, empty revert data, no event.
 * Without these reads a user gets "it failed" and nothing else.
 */
export async function lithicTransferBlockers(
  provider: LithicCaller,
  token: Address,
  from: Address,
  to: Address,
  amount: bigint,
): Promise<string[]> {
  const blockers: string[] = [];
  const read = async (signature: string, args: readonly LithicValue[], expect: LithicType) => {
    try {
      return await readLithic(provider, token, signature, args, expect);
    } catch {
      return null; // the token may simply not offer this read
    }
  };
  if (to === "0x0000000000000000000000000000000000000000") blockers.push("the recipient is the zero address");
  const balance = await read("balance_of(address)", [{ type: "address", value: from }], "u256");
  if (balance && (balance.value as bigint) < amount) blockers.push("the sender's balance is lower than the amount");
  const paused = await read("paused()", [], "bool");
  if (paused?.value === true) blockers.push("the token is paused");
  for (const [who, address] of [["sender", from], ["recipient", to]] as const) {
    const frozen = await read("is_frozen(address)", [{ type: "address", value: address }], "bool");
    if (frozen?.value === true) blockers.push(`the ${who} is frozen`);
  }
  return blockers;
}

/** Calldata for an EVM transaction that moves a Lithic token. `value` must be 0. */
export function lithicTransferCall(token: Address, to: Address, amount: bigint): { to: Address; value: bigint; data: Hex } {
  return {
    to: LITHIC_GATEWAY,
    value: 0n, // a non-zero value fails AND burns all gas
    data: gatewayCallData(token, "transfer(address,u256)", [
      { type: "address", value: to },
      { type: "u256", value: amount },
    ]),
  };
}

export interface GatewayEvent {
  contract: Address;
  name: string;
  /** The event's fields in declaration order. LVAL carries no field names. */
  values: LithicValue[];
}

export interface GatewayDeployment {
  contract: Address;
  codeHash: Hex;
  creator: Address;
}

export interface GatewayLogContents {
  deployments: GatewayDeployment[];
  events: GatewayEvent[];
}

interface LogLike {
  address: string;
  topics: readonly string[];
  data: string;
}

/**
 * Reads the one `LithoNativeLab` log a successful gateway call emits. Its `data` is raw UTF-8
 * JSON, not ABI-encoded.
 *
 * Neither the contract nor the event name is a topic, so `eth_getLogs` can only filter by the
 * gateway address and this single topic: an indexer reads every gateway log and filters here.
 * Failures emit no log at all, so absence proves nothing about what was attempted.
 */
export function parseGatewayLog(log: LogLike): GatewayLogContents | null {
  if (log.address.toLowerCase() !== LITHIC_GATEWAY.toLowerCase()) return null;
  if (log.topics.length !== 1 || log.topics[0]?.toLowerCase() !== LITHO_NATIVE_LAB_TOPIC) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(toUtf8String(bytesFromHex(log.data as Hex, "log data")));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const body = parsed as { Deployments?: unknown; Events?: unknown };
  const deployments: GatewayDeployment[] = [];
  const events: GatewayEvent[] = [];
  if (Array.isArray(body.Deployments)) {
    for (const entry of body.Deployments) {
      if (!entry || typeof entry !== "object") continue;
      const d = entry as Record<string, unknown>;
      if (typeof d.contract !== "string" || typeof d.codeHash !== "string" || typeof d.creator !== "string") continue;
      try {
        deployments.push({ contract: getAddress(d.contract), codeHash: d.codeHash as Hex, creator: getAddress(d.creator) });
      } catch {
        continue;
      }
    }
  }
  if (Array.isArray(body.Events)) {
    for (const entry of body.Events) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.contract !== "string" || typeof e.name !== "string" || typeof e.values !== "string") continue;
      let values: LithicValue[];
      try {
        values = decodeLval(e.values as Hex);
      } catch {
        continue; // a log we cannot decode is reported by no one rather than wrongly
      }
      try {
        events.push({ contract: getAddress(e.contract), name: e.name, values });
      } catch {
        continue;
      }
    }
  }
  return { deployments, events };
}

/** Every Lithic event in a receipt's logs, in order. */
export function parseGatewayLogs(receipt: { logs: readonly LogLike[] }): GatewayLogContents {
  const all: GatewayLogContents = { deployments: [], events: [] };
  for (const log of receipt.logs) {
    const contents = parseGatewayLog(log);
    if (!contents) continue;
    all.deployments.push(...contents.deployments);
    all.events.push(...contents.events);
  }
  return all;
}

/**
 * Whether a receipt carries the `Transfer` this token transfer was meant to make.
 *
 * Status 1 alone is weaker than it looks: a Lithic function that returns `false` is still a
 * successful transaction. Checking the event as well is what distinguishes "it ran" from
 * "it moved the tokens".
 */
export function confirmsLithicTransfer(
  receipt: { logs: readonly LogLike[] },
  token: Address,
  from: Address,
  to: Address,
): boolean {
  const { events } = parseGatewayLogs(receipt);
  return events.some(
    (e) =>
      e.contract.toLowerCase() === token.toLowerCase() &&
      e.name === "Transfer" &&
      String(e.values[0]?.value ?? "").toLowerCase() === from.toLowerCase() &&
      String(e.values[1]?.value ?? "").toLowerCase() === to.toLowerCase(),
  );
}

/**
 * The address a top-level Lithic deploy will take:
 * `keccak("LITHOVM_DEPLOY_V1" ‖ chainId ‖ 12 zero bytes ‖ deployer ‖ nonce ‖ codeHash)[12:]`.
 */
export function lithicDeployAddress(chainId: number | bigint, deployer: Address, nonce: number | bigint, bytecode: Hex): Address {
  const u64 = (n: number | bigint) => word(BigInt(n)).subarray(24);
  const parts = [
    toUtf8Bytes("LITHOVM_DEPLOY_V1"),
    u64(chainId),
    new Uint8Array(12),
    bytesFromHex(getAddress(deployer) as Hex, "deployer"),
    u64(nonce),
    bytesFromHex(keccak256(bytesFromHex(bytecode, "bytecode")) as Hex, "code hash"),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    buf.set(p, at);
    at += p.length;
  }
  return getAddress("0x" + keccak256(buf).slice(2 + 24));
}
