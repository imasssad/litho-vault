import { Interface, MaxUint256, getAddress, type Result } from "ethers";
import { accountInterface, erc1155Interface, erc20Interface, erc721Interface, freezeGuardInterface } from "./abi";
import { displayAccount } from "./address";
import { adminFunctionForSelector, selectorOf, type AdminFunction } from "./calls";
import { AI_MODE_LABEL, NATIVE_ASSET, SIGNER_TYPE_LABEL, type AIMode, type SignerType } from "./constants";
import { formatDuration, formatTokenUnits, shortAddress } from "./format";
import { PUBLISHED_DEPLOYMENTS } from "./generated/deployments";
import { GATEWAY_DEPLOY_SELECTOR, KNOWN_RETURN, LITHIC_GATEWAY, LITHIC_SPEND, decodeGatewayCall } from "./lithic";
import { NATIVE_TOKEN, type AddressLabel, type Registry, type TokenInfo } from "./registry";
import type { Address, Call, Hex } from "./types";

export type CallKind =
  | "native-transfer"
  | "token-transfer"
  | "token-approval"
  | "nft-transfer"
  | "nft-approval"
  | "configuration"
  | "nested-approval"
  | "contract-call"
  | "unknown-call"
  | "empty-call"
  /** A native LithoVM (Lithic) token transfer, made through the gateway. */
  | "lithic-transfer"
  /** A Lithic allowance, spent later by a third party through the gateway. */
  | "lithic-approval"
  /** Any other call into the LithoVM runtime. */
  | "lithic-call";

export type WarningLevel = "danger" | "warning" | "info";

export interface Warning {
  level: WarningLevel;
  code: string;
  message: string;
  callIndex?: number;
}

export interface DecodedArg {
  name: string;
  type: string;
  display: string;
}

export interface DecodedCall {
  index: number;
  target: Address;
  targetLabel: AddressLabel | null;
  targetIsContract: boolean;
  isSelfCall: boolean;
  value: bigint;
  data: Hex;
  selector: Hex | null;
  kind: CallKind;
  functionName: string | null;
  signature: string | null;
  args: DecodedArg[];
  asset: TokenInfo | null;
  amount: bigint | null;
  tokenId: bigint | null;
  recipient: Address | null;
  adminFunction: AdminFunction | null;
  summary: string;
  /** The function could be decoded. */
  decoded: boolean;
  /** The target is a contract that is not in the trusted registry. */
  unknownContract: boolean;
  warnings: Warning[];
}

export interface DecodeContext {
  vault: Address;
  registry: Registry;
  /** ABIs the user supplied for specific contracts (address → ABI). */
  userAbis?: Map<string, Interface>;
  /** Decimals for amounts in configuration calls (asset limits). */
  nativeSymbol?: string;
  /** The vault's FreezeGuard: its settings, lifting and votes are decoded as configuration. */
  freezeGuard?: Address;
  /** The chain the call is for. */
  chainId?: number | bigint;
}

const UNLIMITED = MaxUint256 / 2n;

function display(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return `[${value.map(display).join(", ")}]`;
  if (value && typeof value === "object" && "toArray" in value) return display((value as Result).toArray());
  return String(value);
}

/** A decoded argument; address arguments are written as litho1…, like every address shown. */
function displayArg(value: unknown, type: string): string {
  if (type === "address") return displayAccount(String(value));
  if (type === "address[]" && Array.isArray(value)) return `[${value.map((v) => displayAccount(String(v))).join(", ")}]`;
  return display(value);
}

function argsOf(iface: Interface, data: Hex): { fn: string; signature: string; args: DecodedArg[]; values: Result } | null {
  try {
    const parsed = iface.parseTransaction({ data });
    if (!parsed) return null;
    return {
      fn: parsed.name,
      signature: parsed.signature,
      values: parsed.args,
      args: parsed.fragment.inputs.map((input, i) => ({
        name: input.name || `arg${i}`,
        type: input.type,
        display: displayArg(parsed.args[i], input.type),
      })),
    };
  } catch {
    return null;
  }
}

function amountText(amount: bigint, token: TokenInfo | null) {
  if (!token) return amount.toString();
  if (amount >= UNLIMITED) return `unlimited ${token.symbol}`;
  return formatTokenUnits(amount, token.decimals, token.symbol);
}

function label(ctx: DecodeContext, address: string) {
  const known = ctx.registry.lookup(address);
  return known ? `${known.label} (${shortAddress(address)})` : shortAddress(address);
}

const TOKEN_SELECTORS = new Set([
  "0xa9059cbb", // transfer(address,uint256)
  "0x23b872dd", // transferFrom(address,address,uint256)
  "0x095ea7b3", // approve(address,uint256)
  "0x39509351", // increaseAllowance(address,uint256)
  "0xa457c2d7", // decreaseAllowance(address,uint256)
  "0x4000aea0", // transferAndCall(address,uint256,bytes)
  "0x42842e0e", // safeTransferFrom(address,address,uint256)
  "0xb88d4fde", // safeTransferFrom(address,address,uint256,bytes)
  "0xf242432a", // safeTransferFrom(address,address,uint256,uint256,bytes)
  "0x2eb2c2d6", // safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)
  "0xa22cb465", // setApprovalForAll(address,bool)
]);

export async function decodeCall(call: Call, index: number, ctx: DecodeContext): Promise<DecodedCall> {
  const target = getAddress(call.target);
  const isSelfCall = target.toLowerCase() === ctx.vault.toLowerCase();
  const selector = selectorOf(call.data);
  const targetIsContract = isSelfCall || (await ctx.registry.hasCode(target));
  const base: DecodedCall = {
    index,
    target,
    targetLabel: ctx.registry.lookup(target),
    targetIsContract,
    isSelfCall,
    value: call.value,
    data: call.data,
    selector,
    kind: "unknown-call",
    functionName: null,
    signature: null,
    args: [],
    asset: null,
    amount: null,
    tokenId: null,
    recipient: null,
    adminFunction: null,
    summary: "",
    decoded: false,
    unknownContract: false,
    warnings: [],
  };
  const warn = (level: Warning["level"], code: string, message: string) =>
    base.warnings.push({ level, code, message, callIndex: index });

  // Self-calls: configuration changes.
  if (isSelfCall) {
    const parsed = argsOf(accountInterface, call.data);
    const admin = selector ? adminFunctionForSelector(selector) : null;
    if (!parsed || !admin) {
      base.kind = "unknown-call";
      base.summary = "Unrecognized call to the vault itself";
      warn("danger", "invalid-self-call", "This call to the vault is not a configuration function and will fail");
      return base;
    }
    Object.assign(base, {
      kind: "configuration",
      functionName: parsed.fn,
      signature: parsed.signature,
      args: parsed.args,
      adminFunction: admin,
      decoded: true,
    });
    base.summary = describeAdmin(admin, parsed.values, ctx);
    // Every admin function takes only static arguments, so its canonical encoding is unique.
    // The contract decodes the leading words and ignores anything after them, which means a
    // padded call BEHAVES like its decoded form on chain while readers that look elsewhere in
    // the bytes are spoofed (Autha LVT-10). There is no honest reason for the extra bytes.
    try {
      if (accountInterface.encodeFunctionData(parsed.fn, parsed.values as unknown as unknown[]).toLowerCase() !== call.data.toLowerCase()) {
        warn("danger", "non-canonical-calldata", "This configuration call carries bytes beyond its arguments. The vault will ignore them, but tooling reading the calldata can be misled about what the call does. Rebuild the proposal; do not approve it as it stands.");
      }
    } catch {
      warn("danger", "non-canonical-calldata", "This configuration call's arguments could not be re-encoded for verification; treat the calldata as unverified.");
    }
    for (const w of adminWarnings(admin, parsed.values)) warn(w.level, w.code, w.message);
    // Agent caps cannot measure NFTs: the spend decoder reads transferFrom's third word as an
    // AMOUNT, which for ERC-721 is the token ID — ID 0 is charged nothing, and any ID under the
    // cap passes whatever it is worth (Autha LVT-08). So level 1's "measured" premise is false
    // for an NFT target, and the review refuses the configuration outright; see
    // docs/AGENT_INTEGRATION.md. (At level 2 the existing opaque-target danger already states
    // that nothing bounds the target.)
    // On a chain whose release registry the SDK knows, pointing the vault at any OTHER registry
    // is danger, not a neutral change (Autha LVT-12): a registry is only worth anything when
    // its publisher is the release process, and anyone can deploy one that publishes anything.
    if (admin === "setImplementationRegistry" && ctx.chainId !== undefined) {
      const release = PUBLISHED_DEPLOYMENTS[Number(ctx.chainId)]?.registry;
      const chosen = parsed.values[0] as string;
      if (release && BigInt(chosen) !== 0n && chosen.toLowerCase() !== release.toLowerCase()) {
        warn(
          "danger",
          "registry-foreign",
          `This is NOT the release registry for this chain (${shortAddress(release)}). A registry outside the release process can publish anything its deployer likes, so pointing the vault at it removes the published-release check in all but name.`,
        );
      }
    }
    if (admin === "setAgentTarget" && Number(parsed.values[2]) === 1) {
      const info = await ctx.registry.tokenInfo(parsed.values[1] as string).catch(() => null);
      if (info && (info.kind === "erc721" || info.kind === "erc1155")) {
        warn(
          "danger",
          "erc721-agent-target",
          "This target is an NFT contract, and agent caps cannot measure NFTs (a transferFrom's token ID would be charged as if it were an amount). A level-1 agent target must be measurable, so this proposal is refused: leave NFT contracts off the agent's list.",
        );
      }
    }
    if (call.value !== 0n) warn("warning", "value-to-self", "This configuration call also sends LITHO to the vault itself");
    return base;
  }

  // Emergency freeze settings, lifting and votes (calls to the vault's FreezeGuard).
  if (ctx.freezeGuard && target.toLowerCase() === ctx.freezeGuard.toLowerCase()) {
    const parsed = argsOf(freezeGuardInterface, call.data);
    const summary = parsed ? describeFreezeCall(parsed.fn, parsed.values, ctx) : null;
    if (!parsed || !summary) {
      base.summary = "Unrecognized call to the emergency freeze guard";
      warn("danger", "invalid-freeze-call", "This call to the freeze guard is not a freeze setting or vote");
      return base;
    }
    Object.assign(base, { kind: "configuration", functionName: parsed.fn, signature: parsed.signature, args: parsed.args, decoded: true, targetLabel: { address: target, label: "Emergency freeze guard", kind: "system", trusted: true } });
    base.summary = summary;
    if (parsed.fn === "setConfig" && !(parsed.values[0] as Result)[0]) warn("warning", "freeze-off", "Turns off the emergency freeze for this vault");
    if (parsed.fn === "lift") warn("warning", "freeze-lift", "Lifts the emergency freeze: outgoing transfers and contract calls can run again");
    if (call.value !== 0n) warn("danger", "value-to-guard", "This call sends LITHO to the freeze guard, which cannot return it");
    return base;
  }

  // Lithic: a native LithoVM contract, reached through the one gateway.
  //
  // This has to come before the "does the target have code" test below. The gateway is a runtime
  // module, not an EVM contract, so `eth_getCode` finds nothing there and the generic path would
  // tell a signer the calldata "does nothing" — the exact opposite of the truth, on a call that
  // can move the vault's whole balance of a token.
  if (target.toLowerCase() === LITHIC_GATEWAY.toLowerCase()) {
    base.targetLabel = { address: target, label: "LithoVM gateway", kind: "system", trusted: true };
    base.unknownContract = false;
    if (call.value !== 0n) {
      warn("danger", "lithic-value", "This call sends LITHO to the LithoVM gateway. A Lithic call with a non-zero value fails and burns all the gas, and Lithic contracts cannot hold LITHO.");
    }
    if (selector === GATEWAY_DEPLOY_SELECTOR) {
      base.kind = "lithic-call";
      base.summary = "Deploy a Lithic (LithoVM) contract";
      warn("danger", "lithic-deploy-from-vault", "A Lithic deployment must be sent directly by an account with a key; a contract cannot deploy one. Executed from this vault, this call fails.");
      return base;
    }
    const inner = decodeGatewayCall(call.data);
    if (!inner) {
      base.kind = "unknown-call";
      base.summary = "Unreadable call to the LithoVM gateway";
      warn("danger", "lithic-undecodable", "This is not a canonical gateway call, so what it would do inside the LithoVM runtime cannot be shown. The runtime decodes its input strictly and rejects anything non-canonical, so this call is also likely to fail. Rebuild the proposal; do not approve it as it stands.");
      return base;
    }
    const lithicToken = ctx.registry.knownToken(inner.contract);
    // Only a token this release vouches for carries decimals we can format with. Anything else
    // is shown in base units, with the address, rather than a number that looks like a price.
    const asset = lithicToken?.kind === "lithic-ft" ? lithicToken : null;
    const contractName = asset ? `${asset.symbol} (${shortAddress(inner.contract)})` : `the Lithic contract at ${shortAddress(inner.contract)}`;
    Object.assign(base, {
      kind: "lithic-call",
      functionName: inner.signature,
      signature: inner.signature,
      asset,
      args: inner.args.map((v, i) => ({
        name: `arg${i}`,
        type: v.type,
        display: v.type === "address" ? displayAccount(String(v.value)) : String(v.value),
      })),
    });
    if (!inner.signature) {
      base.summary = `Unknown Lithic function on ${contractName}`;
      warn("danger", "lithic-unknown-selector", `This call runs a Lithic function this build does not know (selector ${inner.selector.slice(0, 10)}...). A Lithic selector is the full keccak of its signature, so the name cannot be recovered from it: ask the contract's authors what ${inner.selector.slice(0, 10)}... does before approving.`);
      return base;
    }
    base.decoded = true;
    const spend = LITHIC_SPEND[inner.signature];
    if (spend) {
      const amount = inner.args[spend.amountAt]?.value;
      const recipient = spend.recipientAt === null ? null : inner.args[spend.recipientAt]?.value;
      const amountShown = typeof amount === "bigint" ? (asset ? amountText(amount, asset) : `${amount} base units of`) : "an unreadable amount of";
      if (typeof amount === "bigint") {
        base.amount = amount;
        if (typeof recipient === "string") base.recipient = getAddress(recipient);
      }
      const who = typeof recipient === "string" ? label(ctx, recipient) : "an unreadable address";
      if (spend.kind === "approval") {
        base.kind = "lithic-approval";
        base.summary = asset ? `Allow ${who} to spend ${amountShown} from this vault` : `Allow ${who} to spend ${amountShown} ${contractName} from this vault`;
        warn("danger", "lithic-approval", "This grants an allowance over a Lithic token. It is spent later, by that account, in a transaction this vault never sees - and Lithic has no permit or expiry, so it stands until it is set back to zero.");
      } else {
        base.kind = "lithic-transfer";
        base.summary = asset ? `Send ${amountShown} to ${who}` : `Send ${amountShown} ${contractName} to ${who}`;
      }
      // The warning that matters most, and the reason this decoder exists.
      warn(
        "warning",
        "lithic-unbounded",
        "This vault's asset limits and agent spending caps cannot measure a Lithic token: the vault reads balances with a static call, which the LithoVM gateway refuses, so no limit you set on this token binds this transfer. Only the signer quorum, the timelock and the emergency freeze stand behind it.",
      );
      if (!asset) {
        warn("warning", "lithic-unverified-token", "This Lithic token is not one this release has verified on-chain, so its symbol and decimals are unknown and the amount above is in base units. Confirm the contract address and what one base unit is worth before approving.");
      }
      return base;
    }
    // A read in a proposal costs gas and changes nothing; worth saying so plainly.
    if (KNOWN_RETURN[inner.signature] && !LITHIC_SPEND[inner.signature]) {
      base.summary = `Call ${inner.signature} on ${contractName}`;
      if (["name()", "symbol()", "decimals()", "total_supply()", "balance_of(address)", "allowance(address,address)", "admin()", "paused()", "is_frozen(address)"].includes(inner.signature)) {
        warn("info", "lithic-read", "This call only reads Lithic state. Executed from a proposal it changes nothing, and the value it returns is not recorded anywhere the vault can use.");
      }
      return base;
    }
    base.summary = `Call ${inner.signature} on ${contractName}`;
    return base;
  }

  // Plain value transfer.
  if (call.data === "0x") {
    base.decoded = true;
    if (call.value === 0n) {
      base.kind = "empty-call";
      base.summary = `Empty call to ${label(ctx, target)}`;
      warn("warning", "empty-call", "This call sends nothing and has no calldata");
      if (targetIsContract) {
        base.unknownContract = !ctx.registry.isTrusted(target);
        warn("warning", "contract-fallback", "An empty call runs the target contract's fallback code");
      }
      return base;
    }
    Object.assign(base, { kind: "native-transfer", asset: NATIVE_TOKEN, amount: call.value, recipient: target });
    base.summary = `Send ${amountText(call.value, NATIVE_TOKEN)} to ${label(ctx, target)}`;
    if (targetIsContract) {
      base.unknownContract = !ctx.registry.isTrusted(target);
      warn(
        base.unknownContract ? "danger" : "info",
        "value-to-contract",
        "The recipient is a contract; sending LITHO runs its code",
      );
    }
    return base;
  }

  if (!targetIsContract) {
    base.summary = `Calldata sent to ${label(ctx, target)}, which has no contract code`;
    warn(
      "danger",
      "data-to-eoa",
      "The target has no contract code, so this calldata does nothing (it may be a contract on another network)",
    );
    if (call.value > 0n) {
      Object.assign(base, { kind: "native-transfer", asset: NATIVE_TOKEN, amount: call.value, recipient: target });
      base.summary = `Send ${amountText(call.value, NATIVE_TOKEN)} to ${label(ctx, target)} with calldata`;
    }
    return base;
  }

  base.unknownContract = !ctx.registry.isTrusted(target);

  // User-supplied ABI for this contract.
  const userAbi = ctx.userAbis?.get(target.toLowerCase());
  const token = selector && TOKEN_SELECTORS.has(selector) ? await ctx.registry.tokenInfo(target) : null;

  if (token && selector) {
    const decoded = decodeTokenCall(token, call.data, ctx);
    if (decoded) {
      Object.assign(base, decoded.fields, { decoded: true, asset: token });
      base.summary = decoded.summary;
      for (const w of decoded.warnings) warn(w.level, w.code, w.message);
      if (call.value > 0n) warn("warning", "value-with-token-call", `This call also sends ${amountText(call.value, NATIVE_TOKEN)}`);
      if (base.unknownContract) {
        warn(
          "danger",
          "unknown-token",
          `${token.symbol} at ${shortAddress(target)} is not in your known-token list. Anyone can deploy a token with any name; verify the address.`,
        );
        const clash = ctx.registry.symbolClash(token);
        if (clash) {
          warn(
            "danger",
            "token-impersonation",
            `This contract calls itself ${token.symbol}, but it is not the ${clash.symbol} ${clash.kind === "native" ? "native coin" : `token at ${shortAddress(clash.address)}`} you know. It may be a fake.`,
          );
        }
      }
      return base;
    }
  }

  // Nested multisig: approving a proposal on another Litho Vault. Malformed arguments fall
  // through to the unknown-call handling below.
  const nested =
    selector === accountInterface.getFunction("approve")!.selector && (await ctx.registry.isLithoVault(target))
      ? argsOf(accountInterface, call.data)
      : null;
  if (nested) {
    Object.assign(base, {
      kind: "nested-approval",
      functionName: nested.fn,
      signature: nested.signature,
      args: nested.args,
      decoded: true,
    });
    base.summary = `Approve proposal #${display(nested.values[0])} on vault ${label(ctx, target)}`;
    return base;
  }

  const parsed = userAbi ? argsOf(userAbi, call.data) : null;
  if (parsed) {
    Object.assign(base, {
      kind: "contract-call",
      functionName: parsed.fn,
      signature: parsed.signature,
      args: parsed.args,
      decoded: true,
    });
    base.summary = `Call ${parsed.fn} on ${label(ctx, target)}`;
  } else {
    base.kind = "unknown-call";
    base.summary = `Unknown function ${selector ?? "(no selector)"} on ${label(ctx, target)}`;
  }
  if (call.value > 0n) {
    base.amount = call.value;
    base.asset = NATIVE_TOKEN;
    warn("warning", "value-to-contract", `This call sends ${amountText(call.value, NATIVE_TOKEN)} to the contract`);
  }
  if (!base.decoded) {
    warn(
      "danger",
      "unknown-function",
      "UNKNOWN CONTRACT CALL: this function cannot be decoded. Do not approve unless you have verified exactly what it does with the proposer through a separate channel.",
    );
  }
  if (base.unknownContract) {
    warn(
      "danger",
      "unknown-contract",
      `UNKNOWN CONTRACT: ${shortAddress(target)} is not in your address book or the known-contract list. A malicious contract can take funds or permissions.`,
    );
  }
  return base;
}

function decodeTokenCall(token: TokenInfo, data: Hex, ctx: DecodeContext) {
  const warnings: Omit<Warning, "callIndex">[] = [];
  const vault = ctx.vault.toLowerCase();
  if (token.kind === "erc20") {
    const parsed = argsOf(erc20Interface, data);
    if (!parsed) return null;
    const v = parsed.values;
    const fields = { functionName: parsed.fn, signature: parsed.signature, args: parsed.args };
    switch (parsed.fn) {
      case "transfer":
      case "transferAndCall": {
        const [to, amount] = [getAddress(v[0] as string), v[1] as bigint];
        if (parsed.fn === "transferAndCall") {
          warnings.push({ level: "warning", code: "transfer-and-call", message: "transferAndCall also runs code on the recipient" });
        }
        return {
          fields: { ...fields, kind: "token-transfer" as const, amount, recipient: to },
          summary: `Send ${amountText(amount, token)} to ${label(ctx, to)}`,
          warnings,
        };
      }
      case "transferFrom": {
        const [from, to, amount] = [getAddress(v[0] as string), getAddress(v[1] as string), v[2] as bigint];
        if (from.toLowerCase() !== vault) {
          warnings.push({
            level: "warning",
            code: "transfer-from-other",
            message: `Moves tokens from ${shortAddress(from)}, not from this vault`,
          });
        }
        return {
          fields: { ...fields, kind: "token-transfer" as const, amount, recipient: to },
          summary: `Transfer ${amountText(amount, token)} from ${label(ctx, from)} to ${label(ctx, to)}`,
          warnings,
        };
      }
      case "approve":
      case "increaseAllowance": {
        const [spender, amount] = [getAddress(v[0] as string), v[1] as bigint];
        if (amount >= UNLIMITED) {
          warnings.push({
            level: "danger",
            code: "unlimited-approval",
            message: `Unlimited approval: ${shortAddress(spender)} could move ALL of the vault's ${token.symbol}, now and in the future`,
          });
        } else if (amount > 0n) {
          warnings.push({ level: "warning", code: "token-approval", message: `Lets ${shortAddress(spender)} spend the vault's ${token.symbol}` });
        }
        return {
          fields: { ...fields, kind: "token-approval" as const, amount, recipient: spender },
          summary: `${parsed.fn === "approve" ? "Approve" : "Increase allowance for"} ${label(ctx, spender)} to spend ${amountText(amount, token)}`,
          warnings,
        };
      }
      case "decreaseAllowance": {
        const [spender, amount] = [getAddress(v[0] as string), v[1] as bigint];
        return {
          fields: { ...fields, kind: "token-approval" as const, amount, recipient: spender },
          summary: `Reduce ${label(ctx, spender)}'s allowance by ${amountText(amount, token)}`,
          warnings,
        };
      }
      default:
        return null;
    }
  }
  const iface = token.kind === "erc721" ? erc721Interface : erc1155Interface;
  const parsed = argsOf(iface, data);
  if (!parsed) return null;
  const v = parsed.values;
  const fields = { functionName: parsed.fn, signature: parsed.signature, args: parsed.args };
  if (parsed.fn === "setApprovalForAll") {
    const [operator, approved] = [getAddress(v[0] as string), v[1] as boolean];
    if (approved) {
      warnings.push({
        level: "danger",
        code: "approval-for-all",
        message: `Gives ${shortAddress(operator)} control of ALL of the vault's ${token.symbol} tokens`,
      });
    }
    return {
      fields: { ...fields, kind: "nft-approval" as const, recipient: operator },
      summary: `${approved ? "Allow" : "Revoke"} ${label(ctx, operator)} as operator for all ${token.symbol}`,
      warnings,
    };
  }
  if (parsed.fn === "approve" && token.kind === "erc721") {
    const [spender, tokenId] = [getAddress(v[0] as string), v[1] as bigint];
    return {
      fields: { ...fields, kind: "nft-approval" as const, recipient: spender, tokenId },
      summary: `Allow ${label(ctx, spender)} to move ${token.symbol} #${tokenId}`,
      warnings,
    };
  }
  if (parsed.fn === "safeTransferFrom" || parsed.fn === "transferFrom") {
    const [from, to] = [getAddress(v[0] as string), getAddress(v[1] as string)];
    const tokenId = v[2] as bigint;
    const amount = token.kind === "erc1155" ? (v[3] as bigint) : 1n;
    if (from.toLowerCase() !== vault) {
      warnings.push({ level: "warning", code: "transfer-from-other", message: `Moves an NFT owned by ${shortAddress(from)}, not this vault` });
    }
    if (parsed.fn === "transferFrom") {
      warnings.push({
        level: "warning",
        code: "unsafe-nft-transfer",
        message: "transferFrom does not check that the recipient can hold NFTs; it can be lost if sent to a contract",
      });
    }
    return {
      fields: { ...fields, kind: "nft-transfer" as const, recipient: to, tokenId, amount },
      summary: `Send ${token.kind === "erc1155" ? `${amount} × ` : ""}${token.symbol} #${tokenId} to ${label(ctx, to)}`,
      warnings,
    };
  }
  if (parsed.fn === "safeBatchTransferFrom") {
    const to = getAddress(v[1] as string);
    const ids = (v[2] as Result).toArray() as bigint[];
    return {
      fields: { ...fields, kind: "nft-transfer" as const, recipient: to },
      summary: `Send ${ids.length} kinds of ${token.symbol} to ${label(ctx, to)}`,
      warnings,
    };
  }
  return null;
}

function describeAdmin(fn: AdminFunction, v: Result, ctx: DecodeContext): string {
  const a = (i: number) => label(ctx, String(v[i]));
  switch (fn) {
    case "addSigner":
      return `Add signer ${a(0)} (${SIGNER_TYPE_LABEL[Number(v[1]) as SignerType]}) and set threshold to ${display(v[2])}`;
    case "removeSigner":
      return `Remove signer ${a(0)} and set threshold to ${display(v[1])}`;
    case "replaceSigner":
      return `Replace signer ${a(0)} with ${a(1)}`;
    case "changeThreshold":
      return `Change threshold to ${display(v[0])}`;
    // The most powerful call in the contract: it replaces the code that decides who may spend. The
    // summary says what it does AND what it does not do, because the address not changing is the
    // thing a reviewer would otherwise go looking for.
    case "upgradeTo":
      return `Take a new contract version: run implementation ${a(0)} from now on. This vault's address does NOT change. Every proposal approved under the current version is voided and must be approved again`;
    case "setImplementationRegistry":
      return /^0x0{40}$/i.test(String(v[0]))
        ? "Stop requiring implementations to be published: this vault will accept any contract version its signers approve"
        : `Accept contract versions published by registry ${a(0)} only`;
    case "setMinHumanApprovals":
      return `Require at least ${display(v[0])} human approvals`;
    case "setDefaultDelay":
      return `Set the default timelock to ${formatDuration(Number(v[0]))}`;
    case "setSelfCallDelay": {
      const target = adminFunctionForSelector(String(v[0]));
      return `Set the timelock for ${target ?? String(v[0])} to ${formatDuration(Number(v[1]))}`;
    }
    case "setAssetLimit": {
      const asset = String(v[0]) === NATIVE_ASSET ? "LITHO" : a(0);
      const fmt = (x: unknown) => (BigInt(x as bigint) === 0n ? "no limit" : display(x));
      return `Set limits for ${asset}: per transaction ${fmt(v[1])}, per day ${fmt(v[2])} (base units)`;
    }
    case "setTargetAllowlistEnabled":
      return v[0] ? "Turn on the target allow list" : "Turn off the target allow list";
    case "setTargetAllowed":
      return `${v[1] ? "Add" : "Remove"} ${a(0)} ${v[1] ? "to" : "from"} the allow list`;
    case "setTargetDenied":
      return `${v[1] ? "Add" : "Remove"} ${a(0)} ${v[1] ? "to" : "from"} the deny list`;
    case "setAgentPermission":
      return `Set permissions for agent ${a(0)}`;
    case "setAgentTarget": {
      const level = Number(v[2]);
      if (level === 0) return `Disallow agent ${a(0)} to call ${a(1)}`;
      // Level 2 is the one a reviewer has to weigh: it says this agent's per-asset caps and daily
      // budget do not bound what that target can move (Autha LVT-01).
      return level >= 2
        ? `Allow agent ${a(0)} to call ${a(1)} with ANY calldata - its asset limits will not bound what ${a(1)} moves`
        : `Allow agent ${a(0)} to call ${a(1)}`;
    }
    case "setAgentSelector":
      return `${v[2] ? "Allow" : "Disallow"} agent ${a(0)} to use function ${String(v[1])}`;
    case "setAgentAssetLimit":
      return `Set agent ${a(0)} limits for ${String(v[1]) === NATIVE_ASSET ? "LITHO" : a(1)}`;
    case "revokeAgent":
      return `Revoke agent ${a(0)}`;
    case "setAIConfig": {
      const cfg = v[0] as Result;
      return `Set AI transaction guard to ${AI_MODE_LABEL[Number(cfg[0]) as AIMode]}`;
    }
    case "configureRecovery": {
      // (enabled, threshold, delay, window): the threshold is a quorum of guardians, not their number.
      const cfg = v[0] as Result;
      const quorum = Number(cfg[1]);
      return cfg[0]
        ? `Turn on recovery: ${quorum} guardian approval${quorum === 1 ? "" : "s"}, ${formatDuration(Number(cfg[2]))} delay, then ${formatDuration(Number(cfg[3]))} to execute`
        : "Turn off recovery";
    }
    case "cancelRecovery":
      return `Cancel recovery request #${display(v[0])}`;
    case "configureFreeze":
      return describeFreezeCall("setConfig", v, ctx)!;
    case "approveHash":
      return `${v[1] ? "Sign" : "Withdraw signature of"} hash ${String(v[0]).slice(0, 18)}... as this vault (EIP-1271)`;
    case "cancel":
      return `Cancel proposal #${display(v[0])}`;
  }
}

function describeFreezeCall(fn: string, v: Result, ctx: DecodeContext): string | null {
  switch (fn) {
    case "setConfig": {
      const cfg = v[0] as Result;
      if (!cfg[0]) return "Turn off the emergency freeze";
      const n = Number(cfg[1]);
      return `Turn on the emergency freeze: ${n} signer${n === 1 ? "" : "s"} can freeze it for ${formatDuration(Number(cfg[2]))}, cooldown ${formatDuration(Number(cfg[3]))}`;
    }
    case "lift":
      return "Lift the emergency freeze now";
    case "freeze":
      return `Vote to freeze vault ${label(ctx, String(v[0]))} (this vault signs for it)`;
    default:
      return null;
  }
}

function adminWarnings(fn: AdminFunction, v: Result): Omit<Warning, "callIndex">[] {
  const out: Omit<Warning, "callIndex">[] = [];
  const configChange = {
    level: "warning" as const,
    code: "configuration-change",
    message: "Configuration change: executing this invalidates every other pending proposal",
  };
  if (fn !== "cancel" && fn !== "cancelRecovery" && fn !== "approveHash") out.push(configChange);
  switch (fn) {
    case "addSigner":
    case "removeSigner":
    case "replaceSigner":
      out.push({ level: "warning", code: "signer-change", message: "Changes who controls the vault" });
      break;
    case "changeThreshold":
    case "setMinHumanApprovals":
      out.push({ level: "warning", code: "threshold-change", message: "Changes how many approvals the vault needs" });
      break;
    case "setDefaultDelay":
    case "setSelfCallDelay":
      if (BigInt(v[fn === "setDefaultDelay" ? 0 : 1] as bigint) === 0n) {
        out.push({ level: "warning", code: "timelock-removed", message: "Removes a timelock delay" });
      }
      break;
    case "setTargetAllowlistEnabled":
      if (!v[0]) out.push({ level: "warning", code: "allowlist-off", message: "Lets proposals call any contract again" });
      break;
    case "setAIConfig":
      if (Number((v[0] as Result)[0]) === 0) out.push({ level: "warning", code: "ai-off", message: "Turns off AI assessments" });
      break;
    case "configureFreeze":
      if (!(v[0] as Result)[0]) out.push({ level: "warning", code: "freeze-off", message: "Turns off the emergency freeze for this vault" });
      break;
    case "approveHash":
      if (v[1]) {
        out.push({
          level: "danger",
          code: "vault-signs-hash",
          message:
            "The vault will sign an opaque hash. Any contract that checks this vault's signature will accept it. Only approve if you know exactly what the hash authorizes.",
        });
      }
      break;
    // Level 2 is the one a reviewer has to weigh: it says this agent's per-asset caps and daily
    // budget do not bound what that target can move (Autha LVT-01).
    case "setAgentTarget":
      out.push(
        Number(v[2]) >= 2
          ? {
              level: "danger",
              code: "agent-opaque-target",
              message:
                "Lets this agent call that contract with calldata the vault cannot account for. The agent's per-asset limits and daily budget will not bound what the contract moves.",
            }
          : { level: "info", code: "agent-change", message: "Changes what an automated agent may do" },
      );
      break;
    case "setAgentPermission":
    case "setAgentAssetLimit":
    case "setAgentSelector":
      out.push({ level: "info", code: "agent-change", message: "Changes what an automated agent may do" });
      break;
    // The two most powerful calls a vault can approve (Autha LVT-07): an upgrade replaces the
    // code that enforces every other rule, and leaving the registry removes the only check that
    // the replacement is a published release.
    case "upgradeTo":
      out.push({
        level: "danger",
        code: "vault-upgrade",
        message:
          "REPLACES THE VAULT'S CODE: every rule this vault enforces - signers, limits, delays, the freeze - will be whatever the new implementation says. Verify the address against a published release before approving. The vault's address does not change.",
      });
      break;
    case "setImplementationRegistry":
      out.push(
        BigInt(v[0] as string) === 0n
          ? {
              level: "danger",
              code: "registry-opt-out",
              message:
                "Removes the published-release check: after this, an upgrade can point the vault at ANY contract its signers approve, not only releases the registry has published. Paired with an upgrade in the same proposal, nothing on-chain vouches for the new code.",
            }
          : {
              level: "warning",
              code: "registry-change",
              message: "Changes which registry's published releases this vault will accept as upgrades",
            },
      );
      break;
    default:
      break;
  }
  return out;
}

export async function decodeCalls(calls: readonly Call[], ctx: DecodeContext): Promise<DecodedCall[]> {
  const out: DecodedCall[] = [];
  for (let i = 0; i < calls.length; i++) out.push(await decodeCall(calls[i]!, i, ctx));
  return out;
}
