import { Interface, JsonRpcProvider } from "ethers";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Registry, VaultFactory } from "@litho-vault/sdk";
import type { AppConfig } from "./config";
import { EMPTY_USER_DATA, loadUserData, saveUserData, sanitizeUserData, type UserData } from "./persisted";
import type { WalletSession } from "./session";
import type { KeyValueStore } from "./storage";

export interface Notice {
  id: number;
  level: "success" | "error" | "info";
  message: string;
  txHash?: string;
}

export interface AppContextValue {
  config: AppConfig;
  store: KeyValueStore;
  /** Reads go to the app's own RPC endpoint, never through the wallet. */
  readProvider: JsonRpcProvider;
  registry: Registry;
  factory: VaultFactory | null;
  userData: UserData;
  userDataLoaded: boolean;
  updateUserData(update: (data: UserData) => UserData): Promise<void>;
  userAbis: Map<string, Interface>;
  session: WalletSession | null;
  setSession(session: WalletSession | null): void;
  /** Incremented after every confirmed transaction so views refetch. */
  refreshKey: number;
  refresh(): void;
  notices: Notice[];
  notify(notice: Omit<Notice, "id">): void;
  dismiss(id: number): void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used inside <VaultAppProvider>");
  return ctx;
}

export function VaultAppProvider({ config, store, children }: { config: AppConfig; store: KeyValueStore; children: ReactNode }) {
  const readProvider = useMemo(
    () => new JsonRpcProvider(config.chain.rpcUrl, { chainId: config.chain.id, name: config.chain.name }, { staticNetwork: true, cacheTimeout: -1 }),
    [config.chain],
  );
  const [userData, setUserData] = useState<UserData>(EMPTY_USER_DATA);
  const [userDataLoaded, setLoaded] = useState(false);
  const [session, setSession] = useState<WalletSession | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [notices, setNotices] = useState<Notice[]>([]);
  const noticeId = useRef(0);
  const dataRef = useRef(userData);
  dataRef.current = userData;

  useEffect(() => {
    let alive = true;
    void loadUserData(store).then((data) => {
      if (!alive) return;
      setUserData(data);
      setLoaded(true);
    });
    return () => {
      alive = false;
    };
  }, [store]);

  const updateUserData = useCallback(
    async (update: (data: UserData) => UserData) => {
      const next = sanitizeUserData(update(dataRef.current));
      dataRef.current = next;
      setUserData(next);
      await saveUserData(store, next);
    },
    [store],
  );

  const registry = useMemo(() => {
    const r = new Registry(readProvider);
    for (const c of config.knownContracts) r.label(c.address, c.label, c.kind === "token" ? "token" : c.kind === "vault" ? "vault" : "system", true);
    for (const t of config.knownTokens) r.addToken(t, true);
    for (const v of userData.vaults.filter((v) => v.chainId === config.chain.id)) r.label(v.address, v.name, "vault", true);
    for (const c of userData.contacts) r.label(c.address, c.label, c.kind === "person" ? "eoa" : "contract", true);
    return r;
  }, [readProvider, config, userData]);

  const userAbis = useMemo(() => {
    const map = new Map<string, Interface>();
    for (const a of userData.abis) {
      try {
        map.set(a.address.toLowerCase(), new Interface(a.abi));
      } catch {
        // sanitized on load; ignore
      }
    }
    return map;
  }, [userData.abis]);

  const factory = useMemo(
    () => (config.chain.contracts?.factory ? new VaultFactory(config.chain.contracts.factory, readProvider) : null),
    [config.chain, readProvider],
  );

  const notify = useCallback((notice: Omit<Notice, "id">) => {
    noticeId.current += 1;
    const id = noticeId.current;
    setNotices((list) => [...list.slice(-4), { ...notice, id }]);
  }, []);
  const dismiss = useCallback((id: number) => setNotices((list) => list.filter((n) => n.id !== id)), []);
  const refresh = useCallback(() => setRefreshKey((k) => k + 1), []);

  const value: AppContextValue = {
    config,
    store,
    readProvider,
    registry,
    factory,
    userData,
    userDataLoaded,
    updateUserData,
    userAbis,
    session,
    setSession,
    refreshKey,
    refresh,
    notices,
    notify,
    dismiss,
  };
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
