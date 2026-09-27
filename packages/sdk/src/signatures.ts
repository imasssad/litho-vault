import { getAddress, isAddress, isHexString, type Provider } from "ethers";
import { isValidSignatureNow } from "./typed-data";
import type { Address, Hex, SignerSignature } from "./types";

/**
 * A portable set of off-chain approvals for one proposal. Signers can pass it around as a file,
 * a QR code or a link; anyone can then submit it with `approveWithSignatures` or
 * `executeWithSignatures`. It is bound to one digest, so it is useless for any other chain,
 * vault, proposal, call list or configuration epoch.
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

function sameIdentity(a: SignatureBundle, b: SignatureBundle) {
  return (
    a.chainId === b.chainId &&
    a.vault.toLowerCase() === b.vault.toLowerCase() &&
    a.proposalId === b.proposalId &&
    a.configEpoch === b.configEpoch &&
    a.digest.toLowerCase() === b.digest.toLowerCase()
  );
}

export function addSignature(bundle: SignatureBundle, signature: SignerSignature): SignatureBundle {
  return { ...bundle, signatures: sortSignatures([...bundle.signatures, signature]) };
}

/** Merges two bundles for the same proposal. Refuses bundles for anything else. */
export function mergeBundles(a: SignatureBundle, b: SignatureBundle): SignatureBundle {
  if (!sameIdentity(a, b)) throw new Error("These approvals are for a different proposal, vault, chain or configuration");
  return { ...a, signatures: sortSignatures([...a.signatures, ...b.signatures]) };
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
    signatures: sortSignatures(signatures),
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
 * Checks every signature against the expected identity and the vault's current signer set.
 * Only signatures that would pass on-chain are returned as valid.
 */
export async function verifyBundle(
  provider: Provider,
  bundle: SignatureBundle,
  expected: BundleIdentity,
  isSigner: (address: Address) => boolean,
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
  const result: BundleCheck = { valid: [], invalid: [] };
  for (const s of bundle.signatures) {
    if (!isSigner(s.signer)) {
      result.invalid.push({ signer: s.signer, reason: "Not a current signer of this vault" });
    } else if (!(await isValidSignatureNow(provider, s.signer, expected.digest, s.signature))) {
      result.invalid.push({ signer: s.signer, reason: "Signature does not match" });
    } else {
      result.valid.push(s);
    }
  }
  result.valid = sortSignatures(result.valid);
  return result;
}
