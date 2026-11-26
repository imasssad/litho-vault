import { getAddress, isAddress } from "ethers";
import type { Address } from "./types";

/**
 * Lithosphere's two forms of the same address: `litho1…` (bech32, prefix "litho") and `0x…` (EVM).
 * Both encode the same 20 bytes. Every address Litho Vault shows (people, vaults, contracts,
 * tokens) is `litho1…`, as in Thanos Wallet; `0x…` is the secondary form, shown beside it. Either
 * form is accepted wherever an address is typed. Calldata and everything signed or sent use the
 * 20 bytes, so the form shown never changes what is signed.
 */
export const LITHO_ADDRESS_PREFIX = "litho";

// BIP-173 bech32 (not bech32m), as Thanos and Cosmos SDK chains use.
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GENERATOR[i]!;
  }
  return chk >>> 0;
}

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

function convertBits(data: ArrayLike<number>, from: number, to: number, pad: boolean): number[] | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (let i = 0; i < data.length; i++) {
    const value = data[i]!;
    if (value < 0 || value >> from) return null;
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & max);
    }
  }
  if (pad) {
    if (bits) out.push((acc << (to - bits)) & max);
  } else if (bits >= from || (acc << (to - bits)) & max) {
    return null;
  }
  return out;
}

export function bech32Encode(hrp: string, data: ArrayLike<number>): string {
  const words = convertBits(data, 8, 5, true)!;
  const values = [...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0];
  const mod = polymod(values) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => CHARSET[w]).join("")}`;
}

/** Checks a bech32 string's form and checksum; returns its prefix and 5-bit data words. */
export function bech32DecodeWords(text: string): { hrp: string; words: number[] } | null {
  if (text.length > 90 || (text !== text.toLowerCase() && text !== text.toUpperCase())) return null;
  const s = text.toLowerCase();
  const sep = s.lastIndexOf("1");
  if (sep < 1 || sep + 7 > s.length) return null;
  const hrp = s.slice(0, sep);
  if ([...hrp].some((c) => c.charCodeAt(0) < 33 || c.charCodeAt(0) > 126)) return null;
  const words: number[] = [];
  for (const c of s.slice(sep + 1)) {
    const w = CHARSET.indexOf(c);
    if (w < 0) return null;
    words.push(w);
  }
  if (polymod([...hrpExpand(hrp), ...words]) !== 1) return null;
  return { hrp, words: words.slice(0, -6) };
}

/** Decodes a bech32 string to its prefix and bytes; null if malformed or the checksum fails. */
export function bech32Decode(text: string): { hrp: string; bytes: Uint8Array } | null {
  const d = bech32DecodeWords(text);
  const bytes = d && convertBits(d.words, 5, 8, false);
  return d && bytes ? { hrp: d.hrp, bytes: Uint8Array.from(bytes) } : null;
}

/** `0x…` → `litho1…` (the same account). */
export function toLithoAddress(address: string): string {
  if (!isAddress(address)) throw new Error(`Invalid address: ${address}`);
  const hex = getAddress(address).slice(2);
  const bytes = Array.from({ length: 20 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  return bech32Encode(LITHO_ADDRESS_PREFIX, bytes);
}

export function isLithoAddress(text: string): boolean {
  const d = bech32Decode(text.trim());
  return !!d && d.hrp === LITHO_ADDRESS_PREFIX && d.bytes.length === 20;
}

/** `litho1…` → checksummed `0x…`. */
export function fromLithoAddress(text: string): Address {
  const d = bech32Decode(text.trim());
  if (!d || d.hrp !== LITHO_ADDRESS_PREFIX || d.bytes.length !== 20) throw new Error(`Invalid litho1 address: ${text}`);
  return getAddress(`0x${Array.from(d.bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`) as Address;
}

/** Either form, as typed or pasted, → checksummed `0x…`; null if it is neither. */
export function parseAddress(input: string): Address | null {
  const v = input.trim();
  if (isAddress(v)) return getAddress(v) as Address;
  return isLithoAddress(v) ? fromLithoAddress(v) : null;
}

/** Either form → checksummed `0x…`; throws a readable error otherwise. */
export function requireAddress(input: string, label = "address"): Address {
  const a = parseAddress(String(input ?? ""));
  if (!a) throw new Error(`Invalid ${label}: ${input}`);
  return a;
}

export function isAnyAddress(input: string): boolean {
  return parseAddress(input) !== null;
}

/** An address as Litho Vault shows it: `litho1…` (either form in; anything else is returned as is). */
export function displayAccount(address: string): string {
  const a = parseAddress(address);
  return a ? toLithoAddress(a) : address;
}

/** Shortened `litho1abcd…wxyz`, keeping the prefix whole. */
export function shortAccount(address: string, chars = 4): string {
  const shown = displayAccount(address);
  if (!shown.startsWith(`${LITHO_ADDRESS_PREFIX}1`)) return shown;
  return `${shown.slice(0, LITHO_ADDRESS_PREFIX.length + 1 + chars)}...${shown.slice(-chars)}`;
}

/** The secondary form: checksummed `0x…` (either form in; anything else is returned as is). */
export function evmAddress(address: string): string {
  return parseAddress(address) ?? address;
}

/** Shortened `0x1234…abcd`. */
export function shortEvmAddress(address: string, chars = 4): string {
  const a = parseAddress(address);
  return a ? `${a.slice(0, 2 + chars)}...${a.slice(-chars)}` : address;
}
