import { useState } from "react";
import { formatWeiAsFiat, priceBasis, roleOf, useApp, useAsync, useDisplayCurrency, useHistory, useLithicBalances, useOpenProposals } from "@litho-vault/app-core";
import { AI_MODE_LABEL, HISTORY_BUDGET, NATIVE_ASSET, ProposalState, describeFreeze, formatDuration, type VaultSnapshot } from "@litho-vault/sdk";
import { AddressText, Amount, AssetLabel, Badge, Button, Card, CoinIcon, Empty, Loading, SignerTypeBadge, StateBadge } from "../components/common";
import { EventRow } from "./History";
import { Link, navigate, vaultPath } from "../router";

export function Overview({ snapshot }: { snapshot: VaultSnapshot }) {
  // Re-renders the figures below when the display currency changes in Settings.
  useDisplayCurrency();
  const { registry, session } = useApp();
  const me = session?.address ?? null;
  const role = roleOf(snapshot, me);
  // What this account can do about a proposal, if anything. Approving and executing both go
  // through the proposal's own screen rather than happening from this list: both are gated on
  // acknowledging the decoded review there, and a signer should never be one click away from
  // approving a batch they have not read.
  const actionFor = (p: (typeof open)[number]): "Sign" | "Execute" | null => {
    if (!me || (role !== "signer" && role !== "agent")) return null;
    if (p.state === ProposalState.READY) return "Execute";
    const mine = p.approvals.find((a) => a.signer.toLowerCase() === me.toLowerCase());
    return mine && !mine.approved ? "Sign" : null;
  };
  const proposals = useOpenProposals(snapshot.address);
  const lithic = useLithicBalances(snapshot.address);
  // The chain fallback is a tap, not something opening a vault waits for: see the comment on
  // `useHistory`. With an indexer this card still fills itself.
  const [historyBlocks, setHistoryBlocks] = useState(0);
  const history = useHistory(snapshot.address, snapshot, historyBlocks);
  const recent = (history.data?.events ?? []).slice(0, 5);
  const open = proposals.data ?? [];
  const tokens = useAsync(
    async () =>
      Promise.all(
        snapshot.limitedAssets.map(async (a) => {
          const info = await registry.tokenInfo(a.asset).catch(() => null);
          return { ...a, info };
        }),
      ),
    [snapshot.address, snapshot.blockNumber],
  );
  const base = vaultPath(snapshot.address);
  return (
    <div className="stack">
      <div className="grid-3">
        <Card title="Balance">
          <p className="big" data-testid="balance-total" title={priceBasis()}>
            {formatWeiAsFiat(snapshot.balance)}
          </p>
          {/* One row per asset, the way Safe lists them: what it is on the left, how much of it
              and what that is worth on the right. Only the native asset is held directly by the
              vault here; limited tokens appear under Policies. */}
          <ul className="asset-list" data-testid="asset-list">
            <li className="asset-row">
              <span className="asset-row-name">
                <CoinIcon symbol="LITHO" size={28} />
                <span>LITHO</span>
              </span>
              <span className="asset-row-amounts">
                <span className="asset-row-amount" data-testid="balance">
                  <Amount value={snapshot.balance} size={15} />
                </span>
                <span className="asset-row-value muted small">{formatWeiAsFiat(snapshot.balance)}</span>
              </span>
            </li>
            {/* Native LithoVM (Lithic) holdings, read through the gateway: they cannot appear in
                the list above, because a Lithic token has no EVM balance to read. */}
            {(lithic.data ?? []).map((h) => (
              <li className="asset-row" key={h.token.address} data-testid="lithic-asset-row">
                <span className="asset-row-name">
                  <CoinIcon symbol={h.token.symbol} size={28} />
                  <span>{h.token.symbol}</span>
                  {/* What KIND of token this is belongs next to its name. It used to sit in the
                      second amount slot, where every other row carries a fiat value — so the
                      column read "€0.00" above "Lithic (LithoVM)", a caption dressed as a price. */}
                  <Badge tone="info">Lithic</Badge>
                </span>
                <span className="asset-row-amounts">
                  <span className="asset-row-amount" data-testid="lithic-balance">
                    {/* The same component the LITHO row uses, so the two agree on how a number
                        looks: formatTokenUnits is raw formatUnits and printed "0.0 LAX" beside
                        Amount's "0 LITHO". */}
                    <Amount value={h.balance} decimals={h.token.decimals} symbol={h.token.symbol} size={15} />
                  </span>
                  {/* Deliberately not a fiat figure. There is no price feed for a Lithic token,
                      and an empty slot here would read as a value of zero. */}
                  <span className="asset-row-value muted small" data-testid="lithic-no-price">
                    No price feed
                  </span>
                </span>
              </li>
            ))}
          </ul>
          {(lithic.data ?? []).length > 0 && (
            <>
              {/* The headline figure above is LITHO only. Saying so matters once a Lithic balance
                  is actually held: without this the card shows a total and a holding it silently
                  excludes, and a reader reasonably concludes the holding is worth nothing. */}
              {(lithic.data ?? []).some((h) => h.balance > 0n) && (
                <p className="field-hint" data-testid="lithic-excluded-note">
                  The total above covers LITHO only — Lithic tokens have no price feed.
                </p>
              )}
              {/* Shown whether or not a balance is held: it describes what this vault CAN hold,
                  and someone about to receive a Lithic token is exactly who needs to read it.
                  One sentence, because a four-line warning in a narrow card is one people learn
                  to skip. */}
              <p className="field-hint" data-testid="lithic-unbounded-note">
                Lithic balances are bounded only by the signer quorum, the timelock and the emergency freeze — not by
                this vault's asset limits or any agent's caps.
              </p>
            </>
          )}
          {snapshot.nativeLimit.maxPerDay > 0n && (
            <p className="field-hint">
              Daily LITHO budget: <Amount value={snapshot.nativeSpentToday} /> of <Amount value={snapshot.nativeLimit.maxPerDay} /> used today
            </p>
          )}
        </Card>
        <Card title="Approvals">
          <p className="big" data-testid="threshold-summary">
            {snapshot.threshold.toString()} of {snapshot.counts.humans.toString()}
          </p>
          <p className="field-hint">
            At least {snapshot.minHumanApprovals.toString()} human · {snapshot.counts.agents.toString()} agents · {snapshot.counts.guardians.toString()} guardians
          </p>
        </Card>
        <Card title="Protection">
          <ul className="plain">
            <li>Timelock: {formatDuration(snapshot.defaultDelay)}</li>
            <li>Allow list: {snapshot.targetAllowlistEnabled ? "on" : "off"}</li>
            <li>AI guard: {AI_MODE_LABEL[snapshot.aiConfig.mode]}</li>
            <li>Recovery: {snapshot.recoveryConfig.enabled ? `${snapshot.recoveryConfig.threshold} guardians, ${formatDuration(snapshot.recoveryConfig.delay)}` : "off"}</li>
            <li>Emergency freeze: {describeFreeze(snapshot.freeze, snapshot.blockTimestamp)}</li>
            <li>Configuration epoch: {snapshot.configEpoch.toString()}</li>
          </ul>
        </Card>
      </div>
      <Card
        title="Open proposals"
        actions={
          <Button kind="primary" onClick={() => navigate(`${base}/new`)} testId="new-transaction">
            New transaction
          </Button>
        }
      >
        {open.length === 0 ? (
          <Empty>Nothing waiting for approval.</Empty>
        ) : (
          <ul className="proposal-list">
            {open.map((p) => (
              <li key={p.proposal.id.toString()}>
                <Link to={`${base}/proposals/${p.proposal.id}`}>#{p.proposal.id.toString()}</Link> <StateBadge state={p.state} />{" "}
                <span className="muted">
                  {(p.status.humanApprovals + p.status.agentApprovals).toString()} of {p.status.requiredApprovals.toString()} approvals · {p.calls.length} call
                  {p.calls.length === 1 ? "" : "s"}
                </span>
                {actionFor(p) && (
                  <Button
                    kind="primary"
                    className="btn-small proposal-action"
                    onClick={() => navigate(`${base}/proposals/${p.proposal.id}`)}
                    testId={`proposal-action-${p.proposal.id}`}
                  >
                    {actionFor(p)}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <div className="grid-2">
        <Card title="Signers" actions={<Link to={`${base}/signers`} className="btn btn-ghost btn-small">Manage</Link>}>
          <ul className="signer-list" data-testid="overview-signers">
            {snapshot.signers.map((s) => (
              <li key={s.address}>
                <AddressText address={s.address} />
                <SignerTypeBadge type={s.type} />
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Recent activity" actions={<Link to={`${base}/history`} className="btn btn-ghost btn-small">All history</Link>}>
          {history.loading && !history.data && <Loading what="Reading events" />}
          {recent.length > 0 && (
            <ul className="event-list compact">
              {recent.map((e) => (
                <EventRow key={`${e.transactionHash}-${e.logIndex}`} event={e} vault={snapshot.address} />
              ))}
            </ul>
          )}
          {history.data?.source === "indexer" && recent.length === 0 && <Empty>No activity yet.</Empty>}
          {history.data?.source === "none" && (
            <p className="field-hint">
              No indexer is configured, so events are read from the chain a window at a time.{" "}
              <button type="button" className="btn btn-secondary btn-small" onClick={() => setHistoryBlocks(HISTORY_BUDGET)}>
                Read recent events
              </button>
            </p>
          )}
          {history.data?.source === "chain" && (
            <p className="field-hint">
              {recent.length === 0
                ? "Nothing in the last few hours of blocks. Open All history to read further back."
                : "Recent blocks only. Open All history to read further back."}
            </p>
          )}
        </Card>
      </div>
      {snapshot.limitedAssets.length > 0 && (
        <Card title="Token limits">
          <table className="data-table">
            <thead>
              <tr>
                <th>Token</th>
                <th>Per transaction</th>
                <th>Per day</th>
                <th>Spent today</th>
              </tr>
            </thead>
            <tbody>
              {(tokens.data ?? snapshot.limitedAssets.map((a) => ({ ...a, info: null }))).map((a) => (
                <tr key={a.asset}>
                  <td>
                    <AssetLabel asset={a.asset} symbol={a.asset === NATIVE_ASSET ? "LITHO" : a.info?.symbol} />
                  </td>
                  <td>{a.limit.maxPerTx === 0n ? "—" : <Amount value={a.limit.maxPerTx} decimals={a.info?.decimals ?? 18} symbol={a.info?.symbol ?? ""} />}</td>
                  <td>{a.limit.maxPerDay === 0n ? "—" : <Amount value={a.limit.maxPerDay} decimals={a.info?.decimals ?? 18} symbol={a.info?.symbol ?? ""} />}</td>
                  <td>
                    <Amount value={a.spentToday} decimals={a.info?.decimals ?? 18} symbol={a.info?.symbol ?? ""} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
