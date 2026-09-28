import {
  AbiCoder,
  Contract,
  Signature,
  TypedDataEncoder,
  concat,
  getAddress,
  keccak256,
  recoverAddress,
  toUtf8Bytes,
  type Provider,
  type TypedDataDomain,
  type TypedDataField,
} from "ethers";
import { ERC1271_ABI } from "./abi";
import { ERC1271_MAGIC } from "./constants";
import type { AIAssessment, Address, Call, Hex, Proposal } from "./types";

const coder = AbiCoder.defaultAbiCoder();

export const CALL_TYPEHASH = keccak256(toUtf8Bytes("Call(address target,uint256 value,bytes data)"));

/** EIP-712 types signed to approve a proposal (SignatureValidator.APPROVAL_TYPEHASH). */
export const APPROVAL_TYPES: Record<string, TypedDataField[]> = {
  Approval: [
    { name: "proposalId", type: "uint256" },
    { name: "calls", type: "Call[]" },
    { name: "metadataHash", type: "bytes32" },
    { name: "executableAt", type: "uint64" },
    { name: "validUntil", type: "uint64" },
    { name: "configEpoch", type: "uint64" },
  ],
  Call: [
    { name: "target", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
  ],
};

/** EIP-712 types of an AI assessment (AITransactionGuard.ASSESSMENT_TYPEHASH). */
export const ASSESSMENT_TYPES: Record<string, TypedDataField[]> = {
  Assessment: [
    { name: "account", type: "address" },
    { name: "proposalId", type: "uint256" },
    { name: "callsHash", type: "bytes32" },
    { name: "configEpoch", type: "uint64" },
    { name: "riskScore", type: "uint16" },
    { name: "recommendation", type: "uint8" },
    { name: "reasonHash", type: "bytes32" },
    { name: "receiptHash", type: "bytes32" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
  ],
};

export function approvalDomain(chainId: bigint | number, vault: Address): TypedDataDomain {
  return { name: "LithoVault", version: "1", chainId: BigInt(chainId), verifyingContract: getAddress(vault) };
}

export function assessmentDomain(chainId: bigint | number, aiGuard: Address): TypedDataDomain {
  return {
    name: "LithoVault AI Guard",
    version: "1",
    chainId: BigInt(chainId),
    verifyingContract: getAddress(aiGuard),
  };
}

export function hashCall(call: Call): Hex {
  return keccak256(
    coder.encode(["bytes32", "address", "uint256", "bytes32"], [CALL_TYPEHASH, call.target, call.value, keccak256(call.data)]),
  );
}

/** EIP-712 hash of a call array, equal to the `callsHash` stored in each proposal. */
export function hashCalls(calls: readonly Call[]): Hex {
  return keccak256(calls.length === 0 ? "0x" : concat(calls.map(hashCall)));
}

export interface ApprovalTypedData {
  domain: TypedDataDomain;
  types: Record<string, TypedDataField[]>;
  primaryType: "Approval";
  message: {
    proposalId: bigint;
    calls: { target: Address; value: bigint; data: Hex }[];
    metadataHash: Hex;
    executableAt: bigint;
    validUntil: bigint;
    configEpoch: bigint;
  };
}

/**
 * The typed data a signer signs to approve a proposal off-chain. Wallets show every call
 * (target, value, calldata), and the digest binds chain, vault, proposal, calls, validity and
 * configuration epoch, so a signature cannot be replayed elsewhere.
 */
export function approvalTypedData(
  chainId: bigint | number,
  vault: Address,
  proposal: Pick<Proposal, "id" | "metadataHash" | "executableAt" | "validUntil" | "configEpoch" | "callsHash">,
  calls: readonly Call[],
): ApprovalTypedData {
  if (hashCalls(calls) !== proposal.callsHash) {
    throw new Error("The calls do not match the proposal's callsHash; refusing to sign");
  }
  return {
    domain: approvalDomain(chainId, vault),
    types: APPROVAL_TYPES,
    primaryType: "Approval",
    message: {
      proposalId: proposal.id,
      calls: calls.map((c) => ({ target: getAddress(c.target), value: c.value, data: c.data })),
      metadataHash: proposal.metadataHash,
      executableAt: proposal.executableAt,
      validUntil: proposal.validUntil,
      configEpoch: proposal.configEpoch,
    },
  };
}

export function approvalDigest(typed: ApprovalTypedData): Hex {
  return TypedDataEncoder.hash(typed.domain, typed.types, typed.message);
}

/**
 * The two hashes a hardware wallet shows when it cannot display the fields (Ledger "blind
 * signing", Trezor One): compare them with the ones in the app before confirming.
 */
export function approvalDeviceHashes(typed: ApprovalTypedData): { domainHash: Hex; messageHash: Hex } {
  return {
    domainHash: TypedDataEncoder.hashDomain(typed.domain),
    messageHash: TypedDataEncoder.from(typed.types).hash(typed.message),
  };
}

/** JSON for `eth_signTypedData_v4` (bigints as decimal strings, EIP712Domain included). */
export function typedDataJson(domain: TypedDataDomain, types: Record<string, TypedDataField[]>, message: Record<string, unknown>) {
  const payload = TypedDataEncoder.getPayload(domain, types, message);
  return JSON.stringify(payload, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
}

export function assessmentTypedData(
  chainId: bigint | number,
  aiGuard: Address,
  account: Address,
  proposalId: bigint,
  callsHash: Hex,
  configEpoch: bigint,
  assessment: AIAssessment,
) {
  return {
    domain: assessmentDomain(chainId, aiGuard),
    types: ASSESSMENT_TYPES,
    primaryType: "Assessment" as const,
    message: {
      account: getAddress(account),
      proposalId,
      callsHash,
      configEpoch,
      riskScore: assessment.riskScore,
      recommendation: assessment.recommendation,
      reasonHash: assessment.reasonHash,
      receiptHash: assessment.receiptHash,
      issuedAt: assessment.issuedAt,
      expiresAt: assessment.expiresAt,
    },
  };
}

const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Recovers the signer of a 65-byte ECDSA signature with the same rules as OpenZeppelin ECDSA
 * (low-s only, v in {27, 28}). Returns null for anything the contract would reject.
 */
export function recoverStrict(digest: Hex, signature: Hex): Address | null {
  try {
    const bytes = signature.startsWith("0x") ? signature.slice(2) : signature;
    if (bytes.length !== 130) return null;
    const s = BigInt(`0x${bytes.slice(64, 128)}`);
    const v = Number.parseInt(bytes.slice(128, 130), 16);
    if (s > SECP256K1_HALF_N || (v !== 27 && v !== 28)) return null;
    return recoverAddress(digest, Signature.from(`0x${bytes}`));
  } catch {
    return null;
  }
}

/**
 * Checks a signature the way the vault will (OpenZeppelin SignatureChecker): an ECDSA signature
 * from the signer's key, or, for contract signers, EIP-1271 `isValidSignature`.
 */
export async function isValidSignatureNow(provider: Provider, signer: Address, digest: Hex, signature: Hex): Promise<boolean> {
  const recovered = recoverStrict(digest, signature);
  if (recovered && recovered.toLowerCase() === signer.toLowerCase()) return true;
  const code = await provider.getCode(signer);
  if (code === "0x") return false;
  try {
    const result: string = await new Contract(signer, ERC1271_ABI, provider).getFunction("isValidSignature").staticCall(digest, signature);
    return result.toLowerCase() === ERC1271_MAGIC;
  } catch {
    return false;
  }
}
