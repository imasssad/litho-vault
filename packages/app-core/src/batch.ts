import { Interface, type ParamType } from "ethers";
import { MAX_CALLS, callBuilders, parseAddress, parseAmount, shortAddress, type Call, type Registry } from "@litho-vault/sdk";

export type DraftCall =
  | { id: string; kind: "native"; to: string; amount: string }
  | { id: string; kind: "token"; token: string; to: string; amount: string }
  /** A native LithoVM (Lithic) token, moved through the gateway rather than as an ERC-20. */
  | { id: string; kind: "lithic"; token: string; to: string; amount: string }
  | { id: string; kind: "nft"; nft: string; to: string; tokenId: string }
  | { id: string; kind: "multi"; token: string; to: string; tokenId: string; amount: string }
  | { id: string; kind: "contract"; target: string; abi: string; fn: string; args: string[]; value: string }
  | { id: string; kind: "raw"; target: string; data: string; value: string }
  | { id: string; kind: "prebuilt"; call: Call; summary: string };

let counter = 0;
export function draftId(): string {
  counter += 1;
  return `d${Date.now().toString(36)}${counter}`;
}

function address(value: string, label: string): string {
  const v = value.trim();
  const a = parseAddress(v);
  if (!a) throw new Error(`${label}: enter a valid address (litho1... or 0x...)`);
  return a;
}

function integer(value: string, label: string): bigint {
  const v = value.trim();
  if (!/^\d+$/.test(v)) throw new Error(`${label}: enter a whole number`);
  return BigInt(v);
}

/**
 * Parses an ABI pasted by a user: a JSON ABI, or human-readable signatures one per line
 * (e.g. "function deposit(uint256 amount)").
 */
export function parseAbi(text: string): Interface {
  const trimmed = text.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) return new Interface(trimmed);
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/;$/, ""))
    .filter(Boolean);
  if (!lines.length) throw new Error("Empty ABI");
  return new Interface(lines);
}

/** Parses a text argument for one ABI parameter. Arrays and tuples are entered as JSON. */
export function parseArg(param: ParamType, text: string): unknown {
  const v = text.trim();
  const label = param.name || param.type;
  if (param.baseType === "array" || param.baseType === "tuple") {
    try {
      return JSON.parse(v);
    } catch {
      throw new Error(`${label}: enter a JSON ${param.baseType === "array" ? "array" : "array of fields"}`);
    }
  }
  if (param.type === "address") return address(v, label);
  if (param.type === "bool") {
    if (v !== "true" && v !== "false") throw new Error(`${label}: enter true or false`);
    return v === "true";
  }
  if (param.type.startsWith("uint")) return integer(v, label);
  if (param.type.startsWith("int")) {
    if (!/^-?\d+$/.test(v)) throw new Error(`${label}: enter a whole number`);
    return BigInt(v);
  }
  if (param.type.startsWith("bytes")) {
    if (!/^0x([0-9a-fA-F]{2})*$/.test(v)) throw new Error(`${label}: enter 0x-prefixed hex`);
    return v;
  }
  return v;
}

/** Turns a draft into a Call, reading token decimals from the chain where needed. */
export async function buildCall(draft: DraftCall, ctx: { vault: string; registry: Registry }): Promise<Call> {
  switch (draft.kind) {
    case "native":
      return callBuilders.native(address(draft.to, "Recipient"), parseAmount(draft.amount, 18));
    case "token": {
      const token = address(draft.token, "Token");
      const info = await ctx.registry.tokenInfo(token);
      if (!info || info.kind !== "erc20") throw new Error("Token: this address is not an LEP100/ERC-20 token");
      return callBuilders.tokenTransfer(token, address(draft.to, "Recipient"), parseAmount(draft.amount, info.decimals));
    }
    case "lithic": {
      const token = address(draft.token, "Lithic token");
      // Identified through the gateway, never by "does the address have code": a Lithic contract
      // has none. A wrong address simply does not answer the convention, and we say so rather
      // than building a transfer into the void.
      const info = await ctx.registry.lithicTokenInfo(token);
      if (!info) {
        throw new Error("Lithic token: the LithoVM gateway reads no Lithic token at this address (it answers name, symbol, decimals, total_supply and balance_of when it is one)");
      }
      return callBuilders.lithicTransfer(token, address(draft.to, "Recipient"), parseAmount(draft.amount, info.decimals));
    }
    case "nft":
      return callBuilders.nftTransfer(address(draft.nft, "NFT contract"), ctx.vault, address(draft.to, "Recipient"), integer(draft.tokenId, "Token ID"));
    case "multi":
      return callBuilders.multiTokenTransfer(
        address(draft.token, "Token contract"),
        ctx.vault,
        address(draft.to, "Recipient"),
        integer(draft.tokenId, "Token ID"),
        integer(draft.amount, "Amount"),
      );
    case "contract": {
      let iface: Interface;
      try {
        iface = parseAbi(draft.abi);
      } catch {
        throw new Error("ABI: paste a valid JSON ABI or human-readable function signatures");
      }
      const fn = iface.getFunction(draft.fn);
      if (!fn) throw new Error("Function: choose a function from the ABI");
      const args = fn.inputs.map((input, i) => parseArg(input, draft.args[i] ?? ""));
      return callBuilders.contractCall(address(draft.target, "Contract"), iface, fn.format(), args, draft.value.trim() ? parseAmount(draft.value, 18) : 0n);
    }
    case "raw":
      return callBuilders.raw(address(draft.target, "Target"), draft.data.trim() || "0x", draft.value.trim() ? parseAmount(draft.value, 18) : 0n);
    case "prebuilt":
      return draft.call;
  }
}

export async function buildCalls(drafts: readonly DraftCall[], ctx: { vault: string; registry: Registry }): Promise<Call[]> {
  const calls: Call[] = [];
  for (let i = 0; i < drafts.length; i++) {
    try {
      calls.push(await buildCall(drafts[i]!, ctx));
    } catch (error) {
      throw new Error(`Call #${i + 1}: ${(error as Error).message}`);
    }
  }
  return calls;
}

/** A duration as form input that `parseDuration` reads back exactly (e.g. 3d, 36h, 90m, 45s). */
export function durationInput(seconds: bigint | number): string {
  const s = BigInt(seconds);
  if (s > 0n && s % 86_400n === 0n) return `${s / 86_400n}d`;
  if (s > 0n && s % 3_600n === 0n) return `${s / 3_600n}h`;
  if (s > 0n && s % 60n === 0n) return `${s / 60n}m`;
  return `${s}s`;
}

/**
 * A prepared batch, as written by the migration script or another tool: `{ vault?, title?, calls }`
 * or a bare array of `{ target, value, data }` (value in wei, as a decimal string or number).
 * Loaded calls are reviewed like any other: decoded, simulated and flagged when unknown.
 */
export function parseCallBatch(text: string, vault: string): { title: string | null; drafts: DraftCall[] } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("Paste the batch file's JSON");
  }
  const obj = (Array.isArray(json) ? { calls: json } : json) as { vault?: unknown; title?: unknown; calls?: unknown };
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.calls)) throw new Error("The batch has no list of calls");
  if (obj.vault !== undefined && (typeof obj.vault !== "string" || parseAddress(obj.vault) !== parseAddress(vault))) {
    throw new Error(`This batch is for vault ${typeof obj.vault === "string" ? obj.vault : "?"}, not this one`);
  }
  if (obj.calls.length === 0 || obj.calls.length > MAX_CALLS) throw new Error(`A batch holds 1 to ${MAX_CALLS} calls`);
  const drafts = obj.calls.map((c: unknown, i: number): DraftCall => {
    const call = c as { target?: unknown; value?: unknown; data?: unknown };
    try {
      const value = String(call.value ?? "0");
      if (!/^\d+$/.test(value)) throw new Error("value must be a whole number of wei");
      const built = callBuilders.raw(address(String(call.target ?? ""), "target"), String(call.data ?? "0x") as `0x${string}`, BigInt(value));
      return { id: draftId(), kind: "prebuilt", call: built, summary: `Prepared call to ${shortAddress(built.target)}` };
    } catch (error) {
      throw new Error(`Call #${i + 1}: ${(error as Error).message}`);
    }
  });
  const title = typeof obj.title === "string" ? obj.title.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").slice(0, 120) : null;
  return { title, drafts };
}
