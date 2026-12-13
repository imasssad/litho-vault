import { useState } from "react";
import {
  formatWeiAsFiat,
  loadDashboard,
  lithoOnlyPriceBasis,
  useApp,
  useAsync,
  useDisplayCurrency,
  type VaultSummary,
} from "@litho-vault/app-core";
import { displayAccount, shortAccount, type VaultCreatedEvent } from "@litho-vault/sdk";
import { AddressText, Amount, Badge, Button, Card, Empty, ErrorText, Identicon, Loading, NotDeployedNotice } from "../components/common";
import { useReveal } from "../motion/reveal";
import { Link, navigate, vaultPath } from "../router";

export function VaultList() {
  const { userData, config, updateUserData, session, factory, readProvider } = useApp();
  const vaults = userData.vaults.filter((v) => v.chainId === config.chain.id);
  const [scan, setScan] = useState(false);
  const me = session?.address ?? null;
  // Subscribing here is what re-renders every figure below when the currency changes in Settings.
  useDisplayCurrency();
  // One view across all vaults (additional scope #14): balances, open proposals, what waits for you.
  const dashboard = useAsync(() => loadDashboard(readProvider, vaults, me), [vaults.map((v) => v.address).join(), me], 30_000);
  const summary = new Map<string, VaultSummary>((dashboard.data?.vaults ?? []).map((v) => [v.address.toLowerCase(), v]));

  const found = useAsync<VaultCreatedEvent[] | null>(async () => {
    if (!scan || !session?.address) return null;
    const me = session.address.toLowerCase();
    if (config.indexerUrl) {
      const res = await fetch(`${config.indexerUrl.replace(/\/$/, "")}/v1/signers/${session.address}/vaults`);
      if (res.ok) {
        const body = (await res.json()) as { vaults: { address: string; createdBlock: number }[] };
        return body.vaults.map((v) => ({ account: v.address, creator: "", salt: "", signers: [], threshold: 0n, minHumanApprovals: 0n, blockNumber: v.createdBlock, transactionHash: "" }));
      }
    }
    if (!factory) return [];
    const latest = await readProvider.getBlockNumber();
    const created = await factory.createdVaults(config.chain.contracts?.deployBlock ?? Math.max(0, latest - 50_000), latest);
    return created.filter((c) => c.signers.some((s) => s.address.toLowerCase() === me));
  }, [scan, session?.address]);

  const reveal = useReveal<HTMLDivElement>({ stagger: 0.06 });

  return (
    // The dashboard's sections fade up once, staggered. Only opacity and 8px of translate, and
    // never on the figures themselves: the totals and balances inside are rendered normally, so a
    // number is never still moving while someone reads it. Skipped outright under
    // prefers-reduced-motion, which leaves the content in place rather than hidden.
    <div className="stack" ref={reveal}>
      {!factory && <NotDeployedNotice />}
      {vaults.length > 0 && (
        <div className="stat-row" data-testid="dashboard">
          <div className="stat-tile">
            {/* "Total" until a vault's own screens began counting priced Lithic balances too. This
                tile still counts LITHO alone, so it stopped being the total and now says which
                figure it is. */}
            <span className="stat-label">LITHO in your vaults</span>
            <span className="stat-value" data-testid="dashboard-total" title={lithoOnlyPriceBasis()}>
              {dashboard.data ? formatWeiAsFiat(dashboard.data.totalBalance) : "…"}
            </span>
            {dashboard.data && (
              // The native amount stays on screen: it is the figure that is actually on chain,
              // and the converted one rests on a configured rate rather than a market.
              <span className="stat-sub" data-testid="dashboard-total-native">
                <Amount value={dashboard.data.totalBalance} maxFraction={4} size={13} />
              </span>
            )}
          </div>
          <div className="stat-tile">
            <span className="stat-label">Vaults</span>
            <span className="stat-value">{vaults.length}</span>
          </div>
          <div className="stat-tile">
            <span className="stat-label">Open proposals</span>
            <span className="stat-value">{dashboard.data ? dashboard.data.vaults.reduce((n, v) => n + v.open, 0) : "…"}</span>
          </div>
          <div className="stat-tile">
            <span className="stat-label">Waiting for you</span>
            <span className="stat-value" data-testid="dashboard-waiting-count">
              {me ? (dashboard.data ? dashboard.data.waiting.length : "…") : "—"}
            </span>
          </div>
        </div>
      )}
      {me && (dashboard.data?.waiting.length ?? 0) > 0 && (
        <Card title="Waiting for your approval">
          <ul className="waiting-list" data-testid="dashboard-waiting">
            {dashboard.data!.waiting.map((w) => (
              <li key={`${w.vault}-${w.id}`}>
                <Identicon address={w.vault} size={22} />
                <span>
                  <strong>{w.name}</strong> · proposal #{w.id.toString()}
                </span>
                <span className="muted small">
                  {w.approvals.toString()} of {w.required.toString()} approvals
                </span>
                <Link to={vaultPath(w.vault, `/proposals/${w.id}`)} className="btn btn-primary btn-small">
                  Review
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Card
        title="Your vaults"
        actions={
          <>
            <Button kind="primary" onClick={() => navigate("/create")} testId="nav-create">
              Create vault
            </Button>
            <Button onClick={() => navigate("/import")} testId="nav-import">
              Import or watch
            </Button>
          </>
        }
      >
        {vaults.length === 0 ? (
          <Empty>No vaults yet. Create one, or import an existing vault by its address.</Empty>
        ) : (
          <ul className="vault-list" data-testid="vault-list">
            {vaults.map((v) => (
              <li key={v.address} className="vault-row">
                <Link to={vaultPath(v.address)} className="vault-avatar-sm" ariaHidden tabIndex={-1}>
                  <Identicon address={v.address} size={40} />
                </Link>
                <div className="vault-row-main">
                  <Link to={vaultPath(v.address)} className="vault-link">
                    {v.name}
                  </Link>
                  <span className="mono muted small" title={displayAccount(v.address)}>{shortAccount(v.address, 8)}</span>
                </div>
                <VaultRowStats summary={summary.get(v.address.toLowerCase())} loading={dashboard.loading && !dashboard.data} />
                <Link to={vaultPath(v.address)} className="btn btn-secondary btn-small">
                  Open
                </Link>
                <Button
                  kind="ghost"
                  onClick={() => void updateUserData((d) => ({ ...d, vaults: d.vaults.filter((x) => x.address !== v.address || x.chainId !== v.chainId) }))}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {session?.address && (
        <Card title="Find vaults you sign for">
          <p className="field-hint">
            {config.indexerUrl ? "Looks up vaults where your address is a signer." : "Scans the factory's recent vault creations for your address."}
          </p>
          <Button onClick={() => setScan(true)} disabled={found.loading && scan}>
            Search
          </Button>
          <ErrorText error={found.error} />
          {found.data && found.data.length === 0 && <Empty>No vaults found for {displayAccount(session.address)}.</Empty>}
          {found.data && found.data.length > 0 && (
            <ul className="vault-list">
              {found.data.map((c) => (
                <li key={c.account} className="vault-row">
                  <AddressText address={c.account} />
                  <Button onClick={() => navigate(`/import?address=${c.account}`)}>Add</Button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </div>
  );
}

function VaultRowStats({ summary, loading }: { summary: VaultSummary | undefined; loading: boolean }) {
  if (!summary) return loading ? <Loading what="" /> : null;
  if (summary.error) return <span className="field-error small">Could not read</span>;
  return (
    <span className="vault-row-stats">
      <span className="vault-row-balance" title={lithoOnlyPriceBasis()}>
        {formatWeiAsFiat(summary.balance)}
      </span>
      <span className="vault-row-balance-native muted small">
        <Amount value={summary.balance} maxFraction={4} size={13} />
      </span>
      <span className="muted small">
        {summary.threshold.toString()} of {summary.humans.toString()}
        {summary.open > 0 ? ` · ${summary.open} open` : ""}
      </span>
      {summary.frozen && <Badge tone="danger">Frozen</Badge>}
      {summary.waiting.length > 0 && <Badge tone="warning">{summary.waiting.length} for you</Badge>}
      {summary.ready > 0 && <Badge tone="success">{summary.ready} ready</Badge>}
    </span>
  );
}
