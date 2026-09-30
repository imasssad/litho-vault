import { Contract, getAddress, isAddress, isError, isHexString, type Provider } from "ethers";
import { LithoVaultAccountAbi } from "./abi";
import { SignerType, isHumanSigner } from "./constants";
import { describeError } from "./errors";
import { isValidSignatureNow } from "./typed-data";
import type { Address, Hex, SignerInfo, SignerSignature } from "./types";

/**
 * A portable set of off-chain approvals for one proposal. Signers can pass it around as a file,
 * a QR code or a link; anyone can then submit it with `approveWithSignatures` or
 * `executeWithSignatures`. It is bound to one digest, so it is useless for any other chain,
 * vault, proposal, call list or configuration epoch.
 *
 * A bundle can hold more than one signature from the same signer (merged from different sources);
 * submit `verifyBundle(...).valid`, never `signatures` directly.
 */
export interface SignatureBundle {
  kind: "litho-vault-approvals";
  version: 1;
  chainId: string;
  vault: Address;
  proposalId: string;
  configEpoch: string;
  digest: Hex;
  signatures: SignerSignature[];
}

export interface BundleIdentity {
  chainId: bigint;
  vault: Address;
  proposalId: bigint;
  configEpoch: bigint;
  digest: Hex;
}

export function emptyBundle(id: BundleIdentity): SignatureBundle {
  return {
    kind: "litho-vault-approvals",
    version: 1,
    chainId: id.chainId.toString(),
    vault: getAddress(id.vault),
    proposalId: id.proposalId.toString(),
    configEpoch: id.configEpoch.toString(),
    digest: id.digest.toLowerCase(),
    signatures: [],
  };
}

/** Sorts by signer address ascending, as the vault requires, and drops duplicates. */
export function sortSignatures(signatures: readonly SignerSignature[]): SignerSignature[] {
  const bySigner = new Map<string, SignerSignature>();
  for (const s of signatures) bySigner.set(s.signer.toLowerCase(), { signer: getAddress(s.signer), signature: s.signature });
  return [...bySigner.values()].sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1));
}

/**
 * Sorts by signer but keeps every distinct signature, earlier ones first. A pasted file or link can
 * then add signatures but never replace one already collected; `verifyBundle` uses the first
 * signature per signer that passes.
 */
function keepCandidates(signatures: readonly SignerSignature[]): SignerSignature[] {
  const seen = new Set<string>();
  const out: SignerSignature[] = [];
  for (const s of signatures) {
    const entry = { signer: getAddress(s.signer), signature: s.signature };
    const key = `${entry.signer}:${entry.signature.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  // Array sort is stable, so candidates of one signer keep their order.
  return out.sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : BigInt(a.signer) > BigInt(b.signer) ? 1 : 0));
}

function sameIdentity(a: SignatureBundle, b: SignatureBundle) {
  return (
    a.chainId === b.chainId &&
    a.vault.toLowerCase() === b.vault.toLowerCase() &&
    a.proposalId === b.proposalId &&
    a.configEpoch === b.configEpoch &&
    a.digest.toLowerCase() === b.digest.toLowerCase()
  );
}

/** Adds a signature the caller just made (or trusts); it replaces anything else held for that signer. */
export function addSignature(bundle: SignatureBundle, signature: SignerSignature): SignatureBundle {
  const others = bundle.signatures.filter((s) => s.signer.toLowerCase() !== signature.signer.toLowerCase());
  return { ...bundle, signatures: keepCandidates([...others, signature]) };
}

/**
 * Merges two bundles for the same proposal. Refuses bundles for anything else. Signatures in `a`
 * are kept; ones in `b` for the same signers are added as further candidates, not replacements.
 */
export function mergeBundles(a: SignatureBundle, b: SignatureBundle): SignatureBundle {
  if (!sameIdentity(a, b)) throw new Error("These approvals are for a different proposal, vault, chain or configuration");
  return { ...a, signatures: keepCandidates([...a.signatures, ...b.signatures]) };
}

/** Parses untrusted JSON (a pasted or uploaded bundle) and validates its shape strictly. */
export function parseBundle(json: string): SignatureBundle {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error("Not a valid approvals file");
  }
  const b = raw as Partial<SignatureBundle>;
  const decimal = (v: unknown) => typeof v === "string" && /^\d{1,78}$/.test(v);
  if (b?.kind !== "litho-vault-approvals" || b.version !== 1) throw new Error("Not a Litho Vault approvals file");
  if (!decimal(b.chainId) || !decimal(b.proposalId) || !decimal(b.configEpoch)) throw new Error("Invalid approvals file");
  if (typeof b.vault !== "string" || !isAddress(b.vault)) throw new Error("Invalid vault address in approvals file");
  if (typeof b.digest !== "string" || !isHexString(b.digest, 32)) throw new Error("Invalid digest in approvals file");
  if (!Array.isArray(b.signatures) || b.signatures.length > 100) throw new Error("Invalid signatures in approvals file");
  const signatures = b.signatures.map((s) => {
    if (typeof s?.signer !== "string" || !isAddress(s.signer)) throw new Error("Invalid signer in approvals file");
    if (typeof s.signature !== "string" || !isHexString(s.signature) || s.signature.length > 2 + 2 * 4096) {
      throw new Error("Invalid signature in approvals file");
    }
    return { signer: getAddress(s.signer), signature: s.signature.toLowerCase() };
  });
  return {
    kind: "litho-vault-approvals",
    version: 1,
    chainId: b.chainId!,
    vault: getAddress(b.vault),
    proposalId: b.proposalId!,
    configEpoch: b.configEpoch!,
    digest: b.digest.toLowerCase(),
    signatures: keepCandidates(signatures),
  };
}

export function serializeBundle(bundle: SignatureBundle): string {
  return JSON.stringify(bundle, null, 2);
}

/** Compact form for links and QR codes (base64url of the JSON). */
export function encodeBundle(bundle: SignatureBundle): string {
  const bytes = new TextEncoder().encode(JSON.stringify(bundle));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeBundle(encoded: string): SignatureBundle {
  if (!/^[A-Za-z0-9_-]{1,200000}$/.test(encoded)) throw new Error("Invalid approvals link");
  const base64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "===".slice((base64.length + 3) % 4));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return parseBundle(new TextDecoder().decode(bytes));
}

export interface BundleCheck {
  valid: SignerSignature[];
  invalid: { signer: Address; reason: string }[];
}

/**
 * The `isSigner` check for `verifyBundle` from the vault's signer list (`getSigners`, or a
 * snapshot's `signers`). Recovery guardians are refused with a reason here, since the vault reverts
 * a whole submission that includes one; agents are left to the on-chain check in `verifyBundle`.
 */
export function approvalSigners(signers: readonly SignerInfo[]): (address: Address) => boolean | string {
  const types = new Map(signers.map((s) => [s.address.toLowerCase(), s.type]));
  return (address) => {
    const type = types.get(address.toLowerCase());
    if (type === undefined) return false;
    return isHumanSigner(type) || type === SignerType.AGENT ? true : "Recovery guardians cannot approve proposals";
  };
}

/**
 * Checks every signature against the expected identity and the vault's current signer set.
 * Only signatures that would pass on-chain are returned as valid: each one is also submitted on
 * its own to `approveWithSignatures` in an `eth_call`, because the vault reverts the whole
 * submission for a signer it refuses (a guardian; an agent that is inactive, may not approve, or
 * whose envelope does not cover every call and spend of the proposal). `isSigner` returns true,
 * false (not a signer) or the reason an address cannot approve; see `approvalSigners`.
 */
export async function verifyBundle(
  provider: Provider,
  bundle: SignatureBundle,
  expected: BundleIdentity,
  isSigner: (address: Address) => boolean | string,
): Promise<BundleCheck> {
  const identity = emptyBundle(expected);
  if (!sameIdentity(identity, bundle)) {
    return {
      valid: [],
      invalid: bundle.signatures.map((s) => ({
        signer: s.signer,
        reason: "Signed for a different proposal, vault, chain or configuration",
      })),
    };
  }
  const vault = new Contract(identity.vault, LithoVaultAccountAbi as never, provider);
  // By signer: the first candidate that passes, or else the first reason one failed.
  const valid = new Map<string, SignerSignature>();
  const invalid = new Map<string, { signer: Address; reason: string }>();
  for (const s of bundle.signatures) {
    const key = s.signer.toLowerCase();
    if (valid.has(key)) continue;
    const eligible = isSigner(s.signer);
    let reason: string | null;
    if (eligible !== true) {
      reason = typeof eligible === "string" ? eligible : "Not a current signer of this vault";
    } else if (!(await isValidSignatureNow(provider, s.signer, expected.digest, s.signature))) {
      reason = "Signature does not match";
    } else {
      reason = await refusedOnChain(vault, expected.proposalId, s);
    }
    if (reason === null) {
      valid.set(key, s);
      invalid.delete(key);
    } else if (!invalid.has(key)) {
      invalid.set(key, { signer: s.signer, reason });
    }
  }
  return { valid: sortSignatures([...valid.values()]), invalid: [...invalid.values()] };
}

/** Why the vault would refuse this one approval, or null if it accepts it. */
async function refusedOnChain(vault: Contract, id: bigint, s: SignerSignature): Promise<string | null> {
  try {
    await vault.getFunction("approveWithSignatures").staticCall(id, [{ signer: s.signer, signature: s.signature }]);
  } catch (error) {
    if (!isError(error, "CALL_EXCEPTION")) throw error;
    return describeError(error);
  }
  // The vault skips, rather than rejects, the signature of a signer who revoked their approval.
  if (await vault.getFunction("approvalRevoked").staticCall(id, s.signer)) return "Revoked their approval; an earlier signature no longer counts";
  return null;
}
