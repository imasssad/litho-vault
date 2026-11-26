import { getAddress } from "ethers";
import type { Address } from "./types";

/**
 * Factories that exist on chain but must not create vaults yet.
 *
 * A deployed factory is normally the signal that a release is usable. Autha's
 * LVT-R4 disposition separates those two things: it accepted the build with
 * conditions, and condition **C-5** says the v1.2.0 factory creates no vaults
 * until a release carrying the C-1 fixes has been verified. The contracts are
 * live and verified; what is withheld is new custody.
 *
 * Nothing on chain enforces this — the factory has no owner and no pause, which
 * is deliberate — so the hold lives in the clients. That makes this list the one
 * place that decides it: the web, desktop and extension screens and the mobile
 * one all read it, rather than each hard-coding a disabled button that someone
 * would later have to find and remove.
 *
 * To lift a hold, delete its entry. Do that only once the release it names has
 * been verified: this is an audit condition, not a feature flag.
 */
export interface CreationHold {
  chainId: number;
  /** The factory under hold, checksummed. */
  factory: Address;
  /** Shown to the user, in their terms, not the audit's. */
  reason: string;
  /** What has to happen for the hold to lift. */
  lifts: string;
}

const HOLDS: readonly CreationHold[] = [
  {
    chainId: 9005,
    factory: "0xE9A9532a5d2504bA2C431ED7fEE3d29dcfe706a7",
    reason:
      "New vaults are paused on this release while its security review finishes. The contracts are deployed and verified, and vaults that already exist are unaffected - this withholds new custody, nothing else.",
    lifts: "The next release, once the reviewer has verified the fixes it carries.",
  },
];

/**
 * The hold on creating a vault with `factory` on `chainId`, or null when there
 * is none. Addresses are compared case-insensitively: a configured address may
 * arrive in any case, and a hold that a lowercase address slipped past would be
 * worse than no hold at all.
 */
export function vaultCreationHold(chainId: number | bigint, factory: string | undefined | null): CreationHold | null {
  if (!factory) return null;
  let normalized: string;
  try {
    normalized = getAddress(factory);
  } catch {
    // Not an address. Nothing can be created with it either way, so report no
    // hold and let the ordinary validation say what is wrong with it.
    return null;
  }
  const id = Number(chainId);
  return HOLDS.find((h) => h.chainId === id && h.factory.toLowerCase() === normalized.toLowerCase()) ?? null;
}
