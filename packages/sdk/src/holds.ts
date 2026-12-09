import { getAddress } from "ethers";
import type { Address } from "./types";

/**
 * Factories that exist on chain but must not create vaults yet.
 *
 * A deployed factory is normally the signal that a release is usable. These two
 * things can come apart: a release may be live and verified while new custody is
 * deliberately withheld from it.
 *
 * Nothing on chain enforces such a hold — the chain-9005 factory has no owner and
 * no pause, which is deliberate — so it lives in the clients. That makes this list
 * the one place that decides it: the web, desktop and extension screens and the
 * mobile one all read it, rather than each hard-coding a disabled button that
 * someone would later have to find and remove.
 *
 * **The list is currently empty, and that is a decision, not an oversight.** It
 * held the chain-9005 v1.2.0 factory for Autha LVT-R4 condition C-5 — "the v1.2.0
 * factory creates no vaults" until a release carrying the C-1 fixes had been
 * verified. That hold was lifted on 2026-12-09 at the owner's instruction, before
 * the reviewer verified such a release. docs/AUTHA_REVIEW_REPLY_LVT-R4.md records
 * the decision and who took it.
 *
 * To add a hold, add its entry; to lift one, delete it. Lifting a hold that stands
 * for an audit condition is the owner's call to make explicitly, not a routine
 * change: it is not a feature flag.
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

// Empty: no factory is held. The chain-9005 v1.2.0 hold that stood for Autha LVT-R4 condition C-5
// was lifted on 2026-12-09 at the owner's instruction, before the reviewer verified a release
// carrying the C-1 fixes, so new custody on that factory is now the owner's accepted risk rather
// than something these clients withhold. docs/AUTHA_REVIEW_REPLY_LVT-R4.md records the decision.
//
// The mechanism stays. It is how a future hold is applied, and emptying the list is what lifting
// one looks like -- deleting the entry rather than the machinery means the next hold is one object
// away and the four clients need no change at all.
const HOLDS: readonly CreationHold[] = [];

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
