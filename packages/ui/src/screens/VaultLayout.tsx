import { useEffect, useRef, type ReactNode } from "react";
import { formatWeiAsFiat, priceBasis, roleOf, useApp, useDisplayCurrency, useSnapshot } from "@litho-vault/app-core";
import type { VaultSnapshot } from "@litho-vault/sdk";
import { AddressText, Amount, Badge, ErrorText, Identicon, Loading } from "../components/common";
import { Link, vaultPath } from "../router";
import { FrozenBanner } from "./Freeze";

const TABS = [
  ["", "Overview"],
  ["/proposals", "Proposals"],
  ["/new", "New transaction"],
  ["/signers", "Signers"],
  ["/policies", "Policies"],
  ["/recovery", "Recovery"],
  ["/agents", "Agents & AI"],
  ["/history", "History"],
  ["/upgrade", "Upgrade"],
] as const;

export function VaultLayout({
  address,
  path,
  children,
}: {
  address: string;
  path: string;
  children: (snapshot: VaultSnapshot) => ReactNode;
}) {
  // Re-renders this header when the display currency changes in Settings.
  useDisplayCurrency();
  const { userData, session, config } = useApp();
  const snapshot = useSnapshot(address);
  const saved = userData.vaults.find((v) => v.address.toLowerCase() === address.toLowerCase());
  const role = roleOf(snapshot.data, session?.address);
  const base = vaultPath(address);
  // On narrow screens the tabs scroll sideways: keep the current one in view.
  const tabs = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = tabs.current;
    const tab = nav?.querySelector<HTMLElement>(".tab.active");
    if (!nav || !tab) return;
    const left = tab.getBoundingClientRect().left - nav.getBoundingClientRect().left + nav.scrollLeft;
    if (left < nav.scrollLeft || left + tab.offsetWidth > nav.scrollLeft + nav.clientWidth) {
      nav.scrollTo({ left: Math.max(0, left - (nav.clientWidth - tab.offsetWidth) / 2) });
    }
  }, [path]);
  return (
    <div className="vault-layout">
      <header className="vault-header" data-testid="vault-header">
        <div className="vault-identity">
          <span className="vault-avatar">
            <Identicon address={address} size={52} />
          </span>
          <div>
            <h1>{saved?.name ?? "Vault"}</h1>
            <AddressText address={address} full />
          </div>
        </div>
        {snapshot.data && (
          <div className="vault-stats">
            <div className="vault-stat">
              <span className="vault-stat-label">Balance</span>
              <span className="vault-stat-value" data-testid="vault-header-balance" title={priceBasis()}>
                {formatWeiAsFiat(snapshot.data.balance)}
              </span>
              <span className="vault-stat-sub" data-testid="vault-header-balance-native">
                <Amount value={snapshot.data.balance} maxFraction={4} size={13} />
              </span>
            </div>
            <div className="vault-stat">
              <span className="vault-stat-label">Approvals</span>
              <span className="vault-stat-value">
                {snapshot.data.threshold.toString()} of {snapshot.data.counts.humans.toString()}
              </span>
            </div>
            <div className="vault-header-badges">
              <Badge tone="muted">{config.chain.name}</Badge>
              <Badge tone="info">
                {snapshot.data.threshold.toString()} of {snapshot.data.counts.humans.toString()} humans
              </Badge>
              <Badge tone={role === "watcher" ? "muted" : "success"}>{role === "watcher" ? "Watch only" : `You: ${role}`}</Badge>
            </div>
          </div>
        )}
      </header>
      <nav className="tabs" aria-label="Vault sections" ref={tabs}>
        {TABS.map(([suffix, label]) => {
          const to = `${base}${suffix}`;
          const active = suffix === "" ? path === base : path.startsWith(to);
          return (
            <Link key={suffix} to={to} className={active ? "tab active" : "tab"}>
              {label}
            </Link>
          );
        })}
      </nav>
      {snapshot.data && <FrozenBanner snapshot={snapshot.data} />}
      {snapshot.error && <ErrorText error={snapshot.data ? `Could not refresh the vault; showing the last state read. ${snapshot.error}` : snapshot.error} />}
      {!snapshot.data && snapshot.loading && <Loading what="Reading the vault" />}
      {snapshot.data && children(snapshot.data)}
    </div>
  );
}
