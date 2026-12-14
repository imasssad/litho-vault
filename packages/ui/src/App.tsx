import { Component, Suspense, lazy, useEffect, useRef, useState, type ReactNode } from "react";
import { VaultAppProvider, accountProblem, initDisplayCurrency,
  initMarketPrices, refreshAccounts, saveLastWallet, syncAccounts, useApp, type AppConfig, type KeyValueStore, type Notice } from "@litho-vault/app-core";
import { ensureChain, parseAddress, parseChainId, shortAccount, toLithoAddress, type VaultSnapshot } from "@litho-vault/sdk";
import { Button, Loading, TxLink } from "./components/common";
import { ConnectDialog, useAutoReconnect } from "./connect/ConnectDialog";
import type { PlatformOptions } from "./platform";
import { Link, match, navigate, replacePath, useRoute } from "./router";
import { VaultLayout } from "./screens/VaultLayout";

/**
 * Every other screen loads on first visit, not at startup: the first paint (vault list, connect)
 * used to wait on all fourteen screens' code and their only-there dependencies (ABI decoders, the
 * batch builder, QR/CSV handling) in one bundle. Each named export becomes its own chunk, fetched
 * once and cached by the browser from then on; `Routes` renders them behind one `Suspense`.
 */
const AgentsAI = lazy(() => import("./screens/AgentsAI").then((m) => ({ default: m.AgentsAI })));
const CreateVault = lazy(() => import("./screens/CreateVault").then((m) => ({ default: m.CreateVault })));
const History = lazy(() => import("./screens/History").then((m) => ({ default: m.History })));
const ImportVault = lazy(() => import("./screens/ImportVault").then((m) => ({ default: m.ImportVault })));
const NewTransaction = lazy(() => import("./screens/NewTransaction").then((m) => ({ default: m.NewTransaction })));
const Overview = lazy(() => import("./screens/Overview").then((m) => ({ default: m.Overview })));
const Policies = lazy(() => import("./screens/Policies").then((m) => ({ default: m.Policies })));
const ProposalDetail = lazy(() => import("./screens/ProposalDetail").then((m) => ({ default: m.ProposalDetail })));
const Proposals = lazy(() => import("./screens/Proposals").then((m) => ({ default: m.Proposals })));
const Recovery = lazy(() => import("./screens/Recovery").then((m) => ({ default: m.Recovery })));
const Settings = lazy(() => import("./screens/Settings").then((m) => ({ default: m.Settings })));
const Upgrade = lazy(() => import("./screens/Upgrade").then((m) => ({ default: m.Upgrade })));
const AddressBook = lazy(() => import("./screens/AddressBook").then((m) => ({ default: m.AddressBook })));
const Signers = lazy(() => import("./screens/Signers").then((m) => ({ default: m.Signers })));
const VaultList = lazy(() => import("./screens/VaultList").then((m) => ({ default: m.VaultList })));

function WalletButton({ platform }: { platform: PlatformOptions }) {
  const { session, setSession, config, store } = useApp();
  const [open, setOpen] = useState(false);
  useAutoReconnect(platform);
  const [chainOk, setChainOk] = useState(true);
  const [addingChain, setAddingChain] = useState(false);
  const accountEvents = useRef(0);

  /**
   * Offer Lithosphere to the connected wallet, with the chain's own metadata.
   *
   * Sign-in accepts any browser wallet, and most have never heard of chain 9005, so this is the
   * way back from a wrong network: connecting no longer fails on it, which would leave someone
   * signed out with nothing to act on. A refusal leaves the prompt in place rather than clearing
   * it, because nothing can be signed until the wallet is actually on the chain.
   */
  const addLithosphereNetwork = () => {
    const provider = session?.provider;
    if (!provider || addingChain) return;
    setAddingChain(true);
    void ensureChain(provider, config.chain)
      .then(() => setChainOk(true))
      .catch(() => undefined)
      .finally(() => setAddingChain(false));
  };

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

    // While the wallet is pointed at an account this site is not connected to, keep asking it
    // rather than waiting for a second announcement. Switching back, or granting the new account,
    // then clears the state on its own — the user never has to reconnect by hand. Bounded so a
    // wallet that simply stays on another account is not polled forever.
    let settle: ReturnType<typeof setInterval> | undefined;
    if (session.announcedAccount) {
      let left = 20;
      settle = setInterval(() => {
        if (--left <= 0) {
          clearInterval(settle);
          return;
        }
        void refreshAccounts(session).then((next) => {
          setSession((current) => {
            if (!current || current.provider !== session.provider) return current;
            if (!next) return null;
            const announced = next.announcedAccount ?? null;
            if (current.address === next.address && (current.announcedAccount ?? null) === announced) return current;
            return { ...current, address: next.address, announcedAccount: announced };
          });
        });
      }, 1_500);
    }

    return () => {
      if (settle) clearInterval(settle);
      provider.removeListener?.("chainChanged", onChain);
      provider.removeListener?.("disconnect", onDisconnect);
      provider.removeListener?.("accountsChanged", onAccounts as (...args: unknown[]) => void);
    };
  }, [session, config.chain.id, setSession]);

  return (
    <div className="wallet">
      {/* A prompt, not a label. This used to be a dead badge that named the problem and left the
          person to find the network switch in their wallet; now it is the button that offers the
          chain. Nothing is signable while it shows. */}
      {session?.address && !chainOk && (
        <Button
          kind="danger"
          onClick={addLithosphereNetwork}
          disabled={addingChain}
          testId="add-network"
          title={`This wallet is not on ${config.chain.name}. Nothing can be signed until it is.`}
        >
          {addingChain ? "Check your wallet…" : `Add ${config.chain.name}`}
        </Button>
      )}
      {session && accountProblem(session) ? (
        <span className="badge badge-warning" data-testid="wallet-account-mismatch" title={accountProblem(session) ?? undefined}>
          Waiting for {shortAccount(session.address!)}
        </span>
      ) : null}
      {session?.flags.length ? <span className="badge badge-danger" title={session.flags.join("\n")}>Wallet warnings</span> : null}
      {session ? (
        <>
          <span
            className="wallet-address"
            data-testid="wallet-address"
            title={session.address ? toLithoAddress(session.address) : undefined}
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

/** The tab content for an open vault, in its own Suspense: switching tabs loads only that tab's
 *  chunk, with the vault header and tab bar (VaultLayout, not lazy) staying on screen throughout,
 *  rather than the whole page flashing to a generic loader on every tab click. */
function VaultTab({ snapshot, sub }: { snapshot: VaultSnapshot; sub: string }) {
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
    case "/upgrade":
      return <Upgrade snapshot={snapshot} />;
    case "/history":
      return <History snapshot={snapshot} />;
    default:
      return <p>Not found</p>;
  }
}

function Routes() {
  const path = useRoute();
  const vaultMatch = match("/v/:address", path.split("/").slice(0, 3).join("/"));
  // A vault link may hold either form of the address. Links the app builds hold litho1…; a 0x…
  // one (an older bookmark, a link shared before this, something typed by hand) opens the same
  // vault, and the address bar is then corrected to the form the app shows everywhere else.
  // Keying on the 0x form means that correction is not a different vault, so nothing reloads.
  const typed = vaultMatch?.address;
  const address = typed ? parseAddress(typed) : null;
  useEffect(() => {
    if (!typed || !address) return;
    const canonical = toLithoAddress(address);
    if (typed !== canonical) replacePath(`/v/${canonical}${path.slice(`/v/${typed}`.length)}`);
  }, [typed, address, path]);
  if (typed) {
    if (!address) return <p className="error-text">Invalid vault address</p>;
    const base = `/v/${typed}`;
    const sub = path.split("?")[0]!.slice(base.length);
    return (
      // Keyed by address and proposal, so no state (a snapshot, collected signatures, an
      // acknowledgement) carries over from one vault or proposal to the next.
      <VaultLayout key={address} address={address} path={path.split("?")[0]!}>
        {(snapshot) => (
          <Suspense fallback={<Loading what="Loading" />}>
            <VaultTab snapshot={snapshot} sub={sub} />
          </Suspense>
        )}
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

// Fourth entry is the tab-bar label. The extension shows its nav as a bottom tab
// bar, where "Create vault" and "Address book" do not fit a fifth of a 360px dock;
// the full label stays the link's accessible name on every surface.
const NAV = [
  ["/", "Vaults", "▦", "Vaults"],
  ["/create", "Create vault", "+", "Create"],
  ["/import", "Import vault", "↧", "Import"],
  ["/contacts", "Address book", "☰", "Contacts"],
  ["/settings", "Settings", "⚙", "Settings"],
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
          {NAV.map(([to, label, icon, short]) => (
            <Link key={to} to={to} className={current(to) ? "sidenav-link active" : "sidenav-link"} ariaLabel={label}>
              <span className="sidenav-icon" aria-hidden="true">
                {icon}
              </span>
              {/* Only one of these is ever displayed; the hidden one is display:none, so
                  it is not announced, and aria-label above keeps the full name either way. */}
              <span className="sidenav-text">{label}</span>
              <span className="sidenav-text-short" aria-hidden="true">{short}</span>
            </Link>
          ))}
        </nav>
        <div className={platform.name === "web" ? "sidebar-footer has-links" : "sidebar-footer"}>
          <span className={`badge ${config.chain.testnet ? "badge-warning" : "badge-info"}`} data-testid="network-badge" title={config.chain.name}>
            <span className="dot" aria-hidden="true" /> {chainFamily && <span className="chain-family">{chainFamily}</span>}
            {config.chain.name.slice(chainFamily.length)}
          </span>
          <span className="muted small">Chain {config.chain.id}</span>
          {/* Website only. Google Play and the App Store need a privacy policy
              reachable from the site, and the packaged clients deliberately do not
              carry it. Both are plain pages served outside the app bundle — real
              links, not routes — so they open with no wallet and no JavaScript. */}
          {platform.name === "web" && (
            <nav className="sidebar-links" aria-label="About">
              <a href="/privacy" target="_blank" rel="noreferrer noopener" data-testid="privacy-link">
                Privacy
              </a>
              <a href="/terms" target="_blank" rel="noreferrer noopener" data-testid="terms-link">
                Terms
              </a>
              <a href="/docs" target="_blank" rel="noreferrer noopener" data-testid="docs-link">
                Docs
              </a>
            </nav>
          )}
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <span className="topbar-title">Multisig accounts on Lithosphere</span>
          <WalletButton platform={platform} />
        </header>
        <main className="content">
          <ScreenBoundary path={path}>
            <Suspense fallback={<Loading what="Loading" />}>
              <Routes />
            </Suspense>
          </ScreenBoundary>
        </main>
      </div>
      <Notices />
    </div>
  );
}

/** The complete Litho Vault app. Each platform passes its configuration, storage and wallet options. */
export function LithoVaultApp({ config, store, platform }: { config: AppConfig; store: KeyValueStore; platform: PlatformOptions }) {
  // Restore the saved display currency once, here rather than in each platform's entry point, so
  // web, desktop, extension and mobile all boot with the user's pick already applied. It resolves
  // to USD if a live rate cannot be fetched, so a failure here cannot show converted-looking
  // numbers at the wrong rate.
  useEffect(() => {
    void initDisplayCurrency();
    // LITHO's price is read synchronously by every fiat figure, so it has to be in the cache
    // rather than awaited at each call site. This fills it and repaints; until it lands the app
    // shows the TGE floor and priceBasis() says so.
    void initMarketPrices();
  }, []);
  return (
    <VaultAppProvider config={config} store={store}>
      <Shell platform={platform} />
    </VaultAppProvider>
  );
}

export { navigate };
