import { getAddress, isAddress } from "ethers";
import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { VaultAppProvider, accountProblem, saveLastWallet, syncAccounts, useApp, type AppConfig, type KeyValueStore, type Notice } from "@litho-vault/app-core";
import { parseChainId, shortAccount, toLithoAddress } from "@litho-vault/sdk";
import { Button, TxLink } from "./components/common";
import { ThemeToggle } from "./components/ThemeToggle";
import { ConnectDialog, useAutoReconnect } from "./connect/ConnectDialog";
import type { PlatformOptions } from "./platform";
import { Link, match, navigate, useRoute } from "./router";
import { AgentsAI } from "./screens/AgentsAI";
import { CreateVault } from "./screens/CreateVault";
import { History } from "./screens/History";
import { ImportVault } from "./screens/ImportVault";
import { NewTransaction } from "./screens/NewTransaction";
import { Overview } from "./screens/Overview";
import { Policies } from "./screens/Policies";
import { ProposalDetail } from "./screens/ProposalDetail";
import { Proposals } from "./screens/Proposals";
import { Recovery } from "./screens/Recovery";
import { Settings } from "./screens/Settings";
import { AddressBook } from "./screens/AddressBook";
import { Signers } from "./screens/Signers";
import { VaultList } from "./screens/VaultList";
import { VaultLayout } from "./screens/VaultLayout";

function WalletButton({ platform }: { platform: PlatformOptions }) {
  const { session, setSession, config, store } = useApp();
  const [open, setOpen] = useState(false);
  useAutoReconnect(platform);
  const [chainOk, setChainOk] = useState(true);
  const accountEvents = useRef(0);

  useEffect(() => {
    const provider = session?.provider;
    if (!provider) return;
    const check = () =>
      void provider
        .request({ method: "eth_chainId" })
        .then((id) => setChainOk(parseChainId(id) === BigInt(config.chain.id)))
        .catch(() => setChainOk(false));
    check();
    const onChain = () => check();
    const onDisconnect = () => setSession(null);
    // The account shown follows eth_accounts (what the wallet will accept requests from), not the
    // event's payload: a wallet that announces one account but is connected with another is flagged.
    // Wallets can announce several times in a row (Thanos Wallet does when its popup opens): only the
    // newest announcement counts, applied to the session as it is by then.
    const onAccounts = (accounts: unknown) => {
      const event = ++accountEvents.current;
      void syncAccounts(session, accounts).then((next) => {
        if (event !== accountEvents.current) return;
        setSession((current) => {
          if (!current || current.provider !== session.provider) return current;
          if (!next) return null;
          const announced = next.announcedAccount ?? null;
          if (current.address === next.address && (current.announcedAccount ?? null) === announced) return current;
          return { ...current, address: next.address, announcedAccount: announced };
        });
      });
    };
    provider.on?.("chainChanged", onChain);
    provider.on?.("disconnect", onDisconnect);
    provider.on?.("accountsChanged", onAccounts as (...args: unknown[]) => void);
    return () => {
      provider.removeListener?.("chainChanged", onChain);
      provider.removeListener?.("disconnect", onDisconnect);
      provider.removeListener?.("accountsChanged", onAccounts as (...args: unknown[]) => void);
    };
  }, [session, config.chain.id, setSession]);

  return (
    <div className="wallet">
      {session?.address && !chainOk && <span className="badge badge-danger">Wallet on wrong network</span>}
      {session && accountProblem(session) ? (
        <span className="badge badge-danger" data-testid="wallet-account-mismatch" title={accountProblem(session) ?? undefined}>
          Wallet on another account
        </span>
      ) : null}
      {session?.flags.length ? <span className="badge badge-danger" title={session.flags.join("\n")}>Wallet warnings</span> : null}
      {session ? (
        <>
          <span
            className="wallet-address"
            data-testid="wallet-address"
            title={session.address ? `${toLithoAddress(session.address)}\n${session.address}` : undefined}
          >
            {session.address ? shortAccount(session.address) : "Watch only"}
          </span>
          <Button
            kind="ghost"
            onClick={() => {
              void session.disconnect();
              void saveLastWallet(store, null);
              setSession(null);
            }}
          >
            Disconnect
          </Button>
        </>
      ) : (
        <Button kind="primary" onClick={() => setOpen(true)} testId="connect">
          Connect wallet
        </Button>
      )}
      {open && <ConnectDialog platform={platform} onClose={() => setOpen(false)} />}
    </div>
  );
}

/** How long a success or info notice stays; errors stay until dismissed. */
const NOTICE_MS = 7_000;

function NoticeItem({ notice, dismiss }: { notice: Notice; dismiss: (id: number) => void }) {
  useEffect(() => {
    if (notice.level === "error") return;
    const timer = setTimeout(() => dismiss(notice.id), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice, dismiss]);
  return (
    <div className={`notice notice-${notice.level}`} data-testid={`notice-${notice.level}`}>
      <span className="notice-text">{notice.message}</span> {notice.txHash && <TxLink hash={notice.txHash} />}
      <button type="button" className="btn btn-ghost btn-small" onClick={() => dismiss(notice.id)} aria-label="Dismiss">
        ✕
      </button>
    </div>
  );
}

function Notices() {
  const { notices, dismiss } = useApp();
  return (
    <div className="notices" aria-live="polite">
      {notices.map((n) => (
        <NoticeItem key={n.id} notice={n} dismiss={dismiss} />
      ))}
    </div>
  );
}

/** Keeps a failing screen from blanking the whole app; the next navigation tries again. */
class ScreenBoundary extends Component<{ path: string; children: ReactNode }, { error: Error | null; path: string }> {
  override state = { error: null as Error | null, path: this.props.path };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  static getDerivedStateFromProps(props: { path: string }, state: { error: Error | null; path: string }) {
    return props.path === state.path ? null : { error: null, path: props.path };
  }

  override render() {
    if (this.state.error) return <p className="error-text">This screen could not be shown: {this.state.error.message}</p>;
    return this.props.children;
  }
}

function Routes() {
  const path = useRoute();
  const vaultMatch = match("/v/:address", path.split("/").slice(0, 3).join("/"));
  if (vaultMatch) {
    const address = vaultMatch.address!;
    if (!isAddress(address)) return <p className="error-text">Invalid vault address</p>;
    const base = `/v/${address}`;
    const sub = path.split("?")[0]!.slice(base.length);
    return (
      // Keyed by address and proposal, so no state (a snapshot, collected signatures, an
      // acknowledgement) carries over from one vault or proposal to the next.
      <VaultLayout key={getAddress(address)} address={getAddress(address)} path={path.split("?")[0]!}>
        {(snapshot) => {
          const proposal = match("/proposals/:id", sub);
          if (proposal && /^\d+$/.test(proposal.id!)) return <ProposalDetail key={proposal.id} snapshot={snapshot} id={BigInt(proposal.id!)} />;
          switch (sub) {
            case "":
            case "/":
              return <Overview snapshot={snapshot} />;
            case "/proposals":
              return <Proposals snapshot={snapshot} />;
            case "/new":
              return <NewTransaction snapshot={snapshot} />;
            case "/signers":
              return <Signers snapshot={snapshot} />;
            case "/policies":
              return <Policies snapshot={snapshot} />;
            case "/recovery":
              return <Recovery snapshot={snapshot} />;
            case "/agents":
              return <AgentsAI snapshot={snapshot} />;
            case "/history":
              return <History snapshot={snapshot} />;
            default:
              return <p>Not found</p>;
          }
        }}
      </VaultLayout>
    );
  }
  const route = path.split("?")[0];
  if (route === "/create") return <CreateVault />;
  if (route === "/import") return <ImportVault />;
  if (route === "/settings") return <Settings />;
  if (route === "/contacts") return <AddressBook />;
  return <VaultList />;
}

const NAV = [
  ["/", "Vaults", "▦"],
  ["/create", "Create vault", "+"],
  ["/import", "Import vault", "↧"],
  ["/contacts", "Address book", "☰"],
  ["/settings", "Settings", "⚙"],
] as const;

function Shell({ platform }: { platform: PlatformOptions }) {
  const { config } = useApp();
  const path = useRoute().split("?")[0]!;
  const current = (to: string) => (to === "/" ? path === "/" || path.startsWith("/v/") : path.startsWith(to));
  // On phones the network badge drops the family name ("Lithosphere Mainnet" → "Mainnet").
  const chainFamily = config.chain.name.startsWith("Lithosphere ") ? "Lithosphere " : "";
  // On phones the navigation folds into a menu button; going somewhere closes it.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => setMenuOpen(false), [path]);
  return (
    <div className={`app app-${platform.name}`}>
      <aside className={menuOpen ? "sidebar menu-open" : "sidebar"}>
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-text">
            <span className="brand-name">{config.appName}</span>
            <span className="brand-sub">Multisig vaults · LEP100-15</span>
          </span>
        </Link>
        <button
          type="button"
          className="menu-toggle"
          aria-expanded={menuOpen}
          aria-controls="main-nav"
          aria-label={menuOpen ? "Close menu" : "Open menu"}
          onClick={() => setMenuOpen((o) => !o)}
          data-testid="menu-toggle"
        >
          <span aria-hidden="true">{menuOpen ? "✕" : "☰"}</span>
        </button>
        <nav className="sidenav" id="main-nav" aria-label="Main">
          {NAV.map(([to, label, icon]) => (
            <Link key={to} to={to} className={current(to) ? "sidenav-link active" : "sidenav-link"}>
              <span className="sidenav-icon" aria-hidden="true">
                {icon}
              </span>
              {label}
            </Link>
          ))}
        </nav>
        <div className="sidebar-footer">
          <span className={`badge ${config.chain.testnet ? "badge-warning" : "badge-info"}`} data-testid="network-badge" title={config.chain.name}>
            <span className="dot" aria-hidden="true" /> {chainFamily && <span className="chain-family">{chainFamily}</span>}
            {config.chain.name.slice(chainFamily.length)}
          </span>
          <span className="muted small">Chain {config.chain.id}</span>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <span className="topbar-title">Multisig accounts on Lithosphere</span>
          <ThemeToggle />
          <WalletButton platform={platform} />
        </header>
        <main className="content">
          <ScreenBoundary path={path}>
            <Routes />
          </ScreenBoundary>
        </main>
      </div>
      <Notices />
    </div>
  );
}

/** The complete Litho Vault app. Each platform passes its configuration, storage and wallet options. */
export function LithoVaultApp({ config, store, platform }: { config: AppConfig; store: KeyValueStore; platform: PlatformOptions }) {
  return (
    <VaultAppProvider config={config} store={store}>
      <Shell platform={platform} />
    </VaultAppProvider>
  );
}

export { navigate };
