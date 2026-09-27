import { getAddress, isAddress } from "ethers";
import { useEffect, useState } from "react";
import { VaultAppProvider, saveLastWallet, useApp, type AppConfig, type KeyValueStore } from "@litho-vault/app-core";
import { parseChainId, shortAddress } from "@litho-vault/sdk";
import { Button, TxLink } from "./components/common";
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
import { Signers } from "./screens/Signers";
import { VaultList } from "./screens/VaultList";
import { VaultLayout } from "./screens/VaultLayout";

function WalletButton({ platform }: { platform: PlatformOptions }) {
  const { session, setSession, config, store } = useApp();
  const [open, setOpen] = useState(false);
  useAutoReconnect(platform);
  const [chainOk, setChainOk] = useState(true);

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
    const onAccounts = (accounts: unknown) => {
      const next = Array.isArray(accounts) && typeof accounts[0] === "string" && isAddress(accounts[0]) ? getAddress(accounts[0]) : null;
      if (!next) setSession(null);
      else if (next !== session.address) setSession({ ...session, address: next });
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
      {session?.flags.length ? <span className="badge badge-danger" title={session.flags.join("\n")}>Wallet warnings</span> : null}
      {session ? (
        <>
          <span className="wallet-address" data-testid="wallet-address">
            {session.address ? shortAddress(session.address) : "Watch only"}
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

function Notices() {
  const { notices, dismiss } = useApp();
  return (
    <div className="notices" aria-live="polite">
      {notices.map((n) => (
        <div key={n.id} className={`notice notice-${n.level}`} data-testid={`notice-${n.level}`}>
          <span>{n.message}</span> {n.txHash && <TxLink hash={n.txHash} />}
          <button type="button" className="btn btn-ghost btn-small" onClick={() => dismiss(n.id)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      ))}
    </div>
  );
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
      <VaultLayout address={getAddress(address)} path={path.split("?")[0]!}>
        {(snapshot) => {
          const proposal = match("/proposals/:id", sub);
          if (proposal && /^\d+$/.test(proposal.id!)) return <ProposalDetail snapshot={snapshot} id={BigInt(proposal.id!)} />;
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
  return <VaultList />;
}

function Shell({ platform }: { platform: PlatformOptions }) {
  const { config } = useApp();
  return (
    <div className={`app app-${platform.name}`}>
      <header className="topbar">
        <Link to="/" className="brand">
          <span className="brand-mark">◆</span> {config.appName}
        </Link>
        <span className={`badge ${config.chain.testnet ? "badge-warning" : "badge-info"}`} data-testid="network-badge">
          {config.chain.name}
        </span>
        <nav className="topnav">
          <Link to="/">Vaults</Link>
          <Link to="/settings">Settings</Link>
        </nav>
        <WalletButton platform={platform} />
      </header>
      <main className="content">
        <Routes />
      </main>
      <Notices />
    </div>
  );
}

/** The complete Thanos MultiSig app. Each platform passes its configuration, storage and wallet options. */
export function ThanosMultiSigApp({ config, store, platform }: { config: AppConfig; store: KeyValueStore; platform: PlatformOptions }) {
  return (
    <VaultAppProvider config={config} store={store}>
      <Shell platform={platform} />
    </VaultAppProvider>
  );
}

export { navigate };
