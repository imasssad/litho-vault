import { Interface, type InterfaceAbi } from "ethers";
import { requireAddress } from "./address";
import { accountInterface, erc1155Interface, erc20Interface, erc721Interface } from "./abi";
import { NATIVE_ASSET, type SignerType } from "./constants";
import { LITHIC_GATEWAY, gatewayCallData } from "./lithic";
import type {
  AgentPermission,
  AIConfig,
  Address,
  Call,
  FreezeConfig,
  Hex,
  RecoveryConfig,
} from "./types";

/** Builders take either address form (`litho1…` or `0x…`) and always encode `0x`. */
function addr(value: string, label = "address"): Address {
  return requireAddress(value, label);
}

function amount(value: bigint, label = "amount"): bigint {
  if (value < 0n) throw new Error(`${label} cannot be negative`);
  return value;
}

/** Builders for the calls a proposal can contain. */
export const callBuilders = {
  /** Send native LITHO. */
  native(to: string, value: bigint): Call {
    return { target: addr(to, "recipient"), value: amount(value), data: "0x" };
  },

  /** LEP100 / ERC-20 `transfer`. */
  tokenTransfer(token: string, to: string, value: bigint): Call {
    return {
      target: addr(token, "token"),
      value: 0n,
      data: erc20Interface.encodeFunctionData("transfer", [addr(to, "recipient"), amount(value)]),
    };
  },

  /** LEP100 / ERC-20 `approve`. */
  tokenApprove(token: string, spender: string, value: bigint): Call {
    return {
      target: addr(token, "token"),
      value: 0n,
      data: erc20Interface.encodeFunctionData("approve", [addr(spender, "spender"), amount(value)]),
    };
  },

  /**
   * A native LithoVM (Lithic) token transfer, as a vault proposal.
   *
   * The call targets the LithoVM gateway, not the token: a Lithic token's address holds no EVM
   * code, so calldata sent to it would do nothing. Inside the runtime the sender is the vault
   * itself, so this moves the vault's own balance.
   *
   * Know what this does NOT get you: the vault's asset limits and any agent's spending caps
   * cannot measure a Lithic token (the balance snapshot uses a static call, which the gateway
   * refuses), so this transfer is bounded only by the signer quorum, the timelock and the
   * emergency freeze. The review screen says so on every one of these calls.
   */
  lithicTransfer(token: string, to: string, value: bigint): Call {
    return {
      target: LITHIC_GATEWAY,
      value: 0n, // a non-zero value fails and burns all the gas
      data: gatewayCallData(addr(token, "Lithic token"), "transfer(address,u256)", [
        { type: "address", value: addr(to, "recipient") },
        { type: "u256", value: amount(value) },
      ]),
    };
  },

  /** A native LithoVM (Lithic) allowance, as a vault proposal. Lithic has no permit and no expiry. */
  lithicApprove(token: string, spender: string, value: bigint): Call {
    return {
      target: LITHIC_GATEWAY,
      value: 0n,
      data: gatewayCallData(addr(token, "Lithic token"), "approve(address,u256)", [
        { type: "address", value: addr(spender, "spender") },
        { type: "u256", value: amount(value) },
      ]),
    };
  },

  /** ERC-721 `safeTransferFrom(vault, to, tokenId)`. */
  nftTransfer(nft: string, vault: string, to: string, tokenId: bigint): Call {
    return {
      target: addr(nft, "NFT contract"),
      value: 0n,
      data: erc721Interface.encodeFunctionData("safeTransferFrom(address,address,uint256)", [
        addr(vault, "vault"),
        addr(to, "recipient"),
        tokenId,
      ]),
    };
  },

  /** ERC-1155 `safeTransferFrom(vault, to, id, amount, data)`. */
  multiTokenTransfer(token: string, vault: string, to: string, id: bigint, value: bigint, data: Hex = "0x"): Call {
    return {
      target: addr(token, "multi-token contract"),
      value: 0n,
      data: erc1155Interface.encodeFunctionData("safeTransferFrom", [
        addr(vault, "vault"),
        addr(to, "recipient"),
        id,
        amount(value),
        data,
      ]),
    };
  },

  /** Any contract function, encoded from an ABI. */
  contractCall(target: string, abi: InterfaceAbi | Interface, fn: string, args: readonly unknown[], value = 0n): Call {
    const iface = abi instanceof Interface ? abi : new Interface(abi);
    return { target: addr(target, "contract"), value: amount(value), data: iface.encodeFunctionData(fn, args) };
  },

  /** Pre-encoded calldata. */
  raw(target: string, data: Hex, value = 0n): Call {
    if (!/^0x([0-9a-fA-F]{2})*$/.test(data)) throw new Error("Calldata must be 0x-prefixed hex with whole bytes");
    return { target: addr(target, "target"), value: amount(value), data: data.toLowerCase() };
  },
};

/**
 * Admin functions reachable only through an approved self-call. The order is the order used for
 * timelock presets and for display.
 */
export const ADMIN_FUNCTIONS = [
  "addSigner",
  "removeSigner",
  "replaceSigner",
  "changeThreshold",
  "setMinHumanApprovals",
  "setDefaultDelay",
  "setSelfCallDelay",
  "setAssetLimit",
  "setTargetAllowlistEnabled",
  "setTargetAllowed",
  "setTargetDenied",
  "setAgentPermission",
  "setAgentTarget",
  "setAgentSelector",
  "setAgentAssetLimit",
  "revokeAgent",
  "setAIConfig",
  "configureRecovery",
  "cancelRecovery",
  "configureFreeze",
  "approveHash",
  "cancel",
  // Taking a new contract version. Delayed like any other admin self-call (it is NOT protective),
  // and it voids every pending proposal, because they were approved against the old code.
  "upgradeTo",
  "setImplementationRegistry",
] as const;
export type AdminFunction = (typeof ADMIN_FUNCTIONS)[number];

/** Protective actions skip the timelock when proposed on their own (TimelockGuard.delayFor). */
export const PROTECTIVE_FUNCTIONS: readonly AdminFunction[] = ["cancel", "cancelRecovery", "revokeAgent"];

export const ADMIN_SELECTORS: Record<AdminFunction, Hex> = Object.fromEntries(
  ADMIN_FUNCTIONS.map((name) => [name, accountInterface.getFunction(name)!.selector]),
) as Record<AdminFunction, Hex>;

/** Configuration functions a timelock preset can delay (everything except protective actions). */
export const DELAYABLE_FUNCTIONS: readonly AdminFunction[] = ADMIN_FUNCTIONS.filter(
  (name) => !PROTECTIVE_FUNCTIONS.includes(name),
);

export function adminFunctionForSelector(selector: string): AdminFunction | null {
  const lower = selector.toLowerCase();
  return (ADMIN_FUNCTIONS.find((name) => ADMIN_SELECTORS[name] === lower) as AdminFunction | undefined) ?? null;
}

/** Self-call builders for one vault. Each returns a Call to include in a proposal. */
export function adminCalls(vault: string) {
  const target = addr(vault, "vault");
  const self = (fn: AdminFunction, args: readonly unknown[]): Call => ({
    target,
    value: 0n,
    data: accountInterface.encodeFunctionData(fn, args),
  });
  return {
    addSigner: (signer: string, type: SignerType, newThreshold: bigint | number) =>
      self("addSigner", [addr(signer, "signer"), type, newThreshold]),
    removeSigner: (signer: string, newThreshold: bigint | number) =>
      self("removeSigner", [addr(signer, "signer"), newThreshold]),
    replaceSigner: (oldSigner: string, newSigner: string) =>
      self("replaceSigner", [addr(oldSigner, "old signer"), addr(newSigner, "new signer")]),
    changeThreshold: (threshold: bigint | number) => self("changeThreshold", [threshold]),
    /**
     * Point this vault at a new implementation. THE VAULT'S ADDRESS DOES NOT CHANGE.
     *
     * Only works on an ERC-1967 proxy vault; a legacy EIP-1167 clone reverts, because its
     * implementation is in immutable bytecode. Check `upgradeStatus().inPlace` before offering it.
     */
    upgradeTo: (implementation: string) => self("upgradeTo", [addr(implementation, "implementation")]),
    /**
     * Choose which registry this vault accepts implementations from, or the zero address to accept
     * any its signers approve (Safe's model). The zero address is meaningful here, so unlike every
     * other builder this one does not reject it.
     */
    setImplementationRegistry: (registry: string) =>
      self("setImplementationRegistry", [addr(registry, "registry")]),
    setMinHumanApprovals: (value: bigint | number) => self("setMinHumanApprovals", [value]),
    setDefaultDelay: (seconds: bigint | number) => self("setDefaultDelay", [seconds]),
    setSelfCallDelay: (fn: AdminFunction, seconds: bigint | number) =>
      self("setSelfCallDelay", [ADMIN_SELECTORS[fn], seconds]),
    setAssetLimit: (asset: string, maxPerTx: bigint, maxPerDay: bigint) =>
      self("setAssetLimit", [asset === NATIVE_ASSET ? NATIVE_ASSET : addr(asset, "asset"), maxPerTx, maxPerDay]),
    setTargetAllowlistEnabled: (enabled: boolean) => self("setTargetAllowlistEnabled", [enabled]),
    setTargetAllowed: (targetAddress: string, allowed: boolean) =>
      self("setTargetAllowed", [addr(targetAddress, "target"), allowed]),
    setTargetDenied: (targetAddress: string, denied: boolean) =>
      self("setTargetDenied", [addr(targetAddress, "target"), denied]),
    setAgentPermission: (agent: string, permission: AgentPermission) =>
      self("setAgentPermission", [addr(agent, "agent"), permission]),
    /**
     * Allow an agent to call a target, and say how much that carries. 0 refuses it; 1 allows
     * calls the vault can account for; 2 also allows calls it cannot, which means the agent's
     * per-asset caps and daily budget do not bound what the target moves (Autha LVT-01). A
     * boolean is still accepted and means 1, the safe level.
     */
    setAgentTarget: (agent: string, targetAddress: string, level: boolean | number) =>
      self("setAgentTarget", [addr(agent, "agent"), addr(targetAddress, "target"), typeof level === "boolean" ? (level ? 1 : 0) : level]),
    setAgentSelector: (agent: string, selector: Hex, allowed: boolean) =>
      self("setAgentSelector", [addr(agent, "agent"), selector, allowed]),
    setAgentAssetLimit: (agent: string, asset: string, maxPerTx: bigint, maxPerDay: bigint) =>
      self("setAgentAssetLimit", [
        addr(agent, "agent"),
        asset === NATIVE_ASSET ? NATIVE_ASSET : addr(asset, "asset"),
        maxPerTx,
        maxPerDay,
      ]),
    revokeAgent: (agent: string) => self("revokeAgent", [addr(agent, "agent")]),
    setAIConfig: (config: AIConfig) => self("setAIConfig", [{ ...config, attester: addr(config.attester, "attester") }]),
    configureRecovery: (config: RecoveryConfig) => self("configureRecovery", [config]),
    cancelRecovery: (requestId: bigint) => self("cancelRecovery", [requestId]),
    /** A direct proposal call to FreezeGuard.setConfig is refused; this self-call is the only
     * path, and is the one `freezeCalls(...).configure` builds. */
    configureFreeze: (config: FreezeConfig) => self("configureFreeze", [config]),
    approveHash: (hash: Hex, approved: boolean) => self("approveHash", [hash, approved]),
    /** Cancel any pending proposal through quorum (the proposer can also cancel directly). */
    cancelProposal: (proposalId: bigint) => self("cancel", [proposalId]),
  };
}

/** For nested multisigs: the call a parent vault makes to approve a proposal on a child vault. */
export function nestedApprovalCall(childVault: string, proposalId: bigint): Call {
  return {
    target: addr(childVault, "child vault"),
    value: 0n,
    data: accountInterface.encodeFunctionData("approve", [proposalId]),
  };
}

export function selectorOf(data: Hex): Hex | null {
  return data.length >= 10 ? data.slice(0, 10).toLowerCase() : null;
}

export function isSelfCall(vault: string, call: Call): boolean {
  return call.target.toLowerCase() === vault.toLowerCase();
}
