import { Interface } from "ethers";
import { parseAddress } from "@litho-vault/sdk";
import type { KeyValueStore } from "./storage";

export interface SavedVault {
  address: string;
  name: string;
  chainId: number;
  addedAt: number;
}

export interface Contact {
  address: string;
  label: string;
  /** A person (wallet) or a contract. Older entries have no kind and are treated as contracts. */
  kind?: "person" | "contract";
  note?: string;
}

export interface SavedAbi {
  address: string;
  abi: string;
}

export interface UserData {
  vaults: SavedVault[];
  contacts: Contact[];
  abis: SavedAbi[];
}

const KEY = "litho-vault:user-data:v1";

export const EMPTY_USER_DATA: UserData = { vaults: [], contacts: [], abis: [] };

function cleanLabel(value: unknown, max = 40): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "")
    .trim()
    .slice(0, max);
}

/** Upper bounds, so a crafted file cannot make the app unusable. */
export const USER_DATA_LIMITS = { vaults: 500, contacts: 2_000, abis: 500 } as const;

const list = <T>(value: unknown, max: number): T[] => (Array.isArray(value) ? (value.slice(0, max) as T[]) : []);

/** Validates user data read from storage or imported from a file; drops invalid entries. */
export function sanitizeUserData(raw: unknown): UserData {
  const data = (raw ?? {}) as Partial<UserData>;
  const vaults = list<SavedVault>(data.vaults, USER_DATA_LIMITS.vaults)
    // Either address form is read (an imported file may hold litho1…); 0x is what is stored.
    .filter((v) => v && typeof v.address === "string" && parseAddress(v.address) && Number.isSafeInteger(v.chainId))
    .map((v) => ({ address: parseAddress(v.address)!, name: cleanLabel(v.name) || "Vault", chainId: v.chainId, addedAt: Number(v.addedAt) || 0 }));
  const contacts = list<Contact>(data.contacts, USER_DATA_LIMITS.contacts)
    .filter((c) => c && typeof c.address === "string" && parseAddress(c.address) && cleanLabel(c.label))
    .map((c) => {
      const kind = c.kind === "person" || c.kind === "contract" ? c.kind : undefined;
      const note = cleanLabel(c.note, 200);
      return { address: parseAddress(c.address)!, label: cleanLabel(c.label), ...(kind ? { kind } : {}), ...(note ? { note } : {}) };
    });
  const abis = list<SavedAbi>(data.abis, USER_DATA_LIMITS.abis)
    .filter((a) => {
      if (!a || typeof a.address !== "string" || !parseAddress(a.address) || typeof a.abi !== "string" || a.abi.length > 200_000) return false;
      try {
        new Interface(a.abi);
        return true;
      } catch {
        return false;
      }
    })
    .map((a) => ({ address: parseAddress(a.address)!, abi: a.abi }));
  const unique = <T extends { address: string }>(list: T[], extra: (x: T) => string = () => "") => {
    const seen = new Set<string>();
    return list.filter((x) => {
      const key = `${x.address.toLowerCase()}${extra(x)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  return {
    vaults: unique(vaults, (v) => `:${v.chainId}`),
    contacts: unique(contacts),
    abis: unique(abis),
  };
}

export async function loadUserData(store: KeyValueStore): Promise<UserData> {
  try {
    const raw = await store.getItem(KEY);
    return raw ? sanitizeUserData(JSON.parse(raw)) : EMPTY_USER_DATA;
  } catch {
    return EMPTY_USER_DATA;
  }
}

export async function saveUserData(store: KeyValueStore, data: UserData): Promise<void> {
  await store.setItem(KEY, JSON.stringify(data));
}
