import { useState } from "react";
import { dgnPriceBasis, fetchDgnPrice, fetchLaxPrice, formatFiat, formatWeiAsFiat, laxPriceBasis, lithicHoldingUsd, priceBasis, roleOf, useApp, useAsync, useDisplayCurrency, useHistory, useErc20Balances, useLithicBalances, useOpenProposals, vaultTotalUsd } from "@litho-vault/app-core";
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
  const erc20 = useErc20Balances(snapshot.address);
  // LAX is traded, so its price is read from Ignite's book rather than assumed. Falls back to
  // the contractual peg when the venue cannot be reached, never to "no price".
  const laxPrice = useAsync(() => fetchLaxPrice(), []);
  // DGN goes through the same fetch, and today always falls back: Ignite lists no DGN market, so
  // the figure is the one set in market-price.ts. dgnPriceBasis says so beside every DGN number,
  // because "somebody set this" is a weaker claim than "a book quoted this".
  const dgnPrice = useAsync(() => fetchDgnPrice(), []);
  // Both kinds of LEP100 on this chain. The total and the unpriced note below cover each of
  // them: splitting them would make the headline depend on how a token happens to be
  // implemented, which is not something a signer reading a balance should have to know.
  const holdings = [...(lithic.data ?? []), ...(erc20.data ?? [])];
  /** USD per unit for each Lithic token this screen can price. */
  const prices = { LAX: laxPrice.data?.usd, DGN: dgnPrice.data?.usd };
  /** A Lithic holding in USD, or null while the price is still being read. */
  const lithicUsd = (h: (typeof holdings)[number]): number | null => lithicHoldingUsd(h, prices);
  /** Where this row's figure came from, for the reader who hovers it. */
  const basisFor = (h: (typeof holdings)[number]): string | undefined => {
    if (h.token.symbol === "DGN") return dgnPrice.data ? dgnPriceBasis(dgnPrice.data) : undefined;
    return laxPrice.data ? laxPriceBasis(laxPrice.data) : undefined;
  };
  /**
   * Still waiting on Ignite, as opposed to priced or genuinely unpriceable. Kept apart from the
   * two settled states because they say different things: "no price feed" is a fact about the
   * token, and so is the excluded-balances note below it, while this is a fact about this render.
   */
  const pricing = (h: (typeof holdings)[number]): boolean =>
    (laxPrice.loading && h.token.symbol === "LAX") || (dgnPrice.loading && h.token.symbol === "DGN");
  // The headline covers everything the vault holds that can be valued — LITHO plus any priced
  // Lithic balance. It used to be LITHO alone, with a footnote admitting the rest was missing.
  // Shared with the vault header above it, which showed a different figure for the same vault
  // until both were made to ask the same function.
  const totalUsd = vaultTotalUsd(snapshot.balance, holdings, prices);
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
          <p
            className="big"
            data-testid="balance-total"
            title={laxPrice.data ? `${priceBasis()} ${laxPriceBasis(laxPrice.data)}` : priceBasis()}
          >
            {formatFiat(totalUsd)}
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
                  {/* LAX is priced from Ignite's book (market-price.ts). A Lithic token the venue
                      does not trade still has no feed, and says so rather than showing a zero,
                      which would read as "this is worth nothing". */}
                  <span
                    className="asset-row-value muted small"
                    data-testid={lithicUsd(h) !== null ? "lithic-value" : pricing(h) ? "lithic-pricing" : "lithic-no-price"}
                    title={lithicUsd(h) !== null ? basisFor(h) : undefined}
                  >
                    {lithicUsd(h) !== null ? formatFiat(lithicUsd(h)!) : pricing(h) ? "Pricing…" : "No price feed"}
                  </span>
                </span>
              </li>
            ))}
            {/* The ERC-20 half of the same chain. These DO have EVM balances, but nothing read
                them: a vault holding WLITHO, in this release's own verified list, showed no sign
                of it anywhere. Only a balance above zero appears, so the list stays about what
                the vault actually holds. */}
            {(erc20.data ?? []).map((h) => (
              <li className="asset-row" key={h.token.address} data-testid="erc20-asset-row">
                <span className="asset-row-name">
                  <CoinIcon symbol={h.token.symbol} size={28} />
                  <span>{h.token.symbol}</span>
                </span>
                <span className="asset-row-amounts">
                  <span className="asset-row-amount" data-testid="erc20-balance">
                    <Amount value={h.balance} decimals={h.token.decimals} symbol={h.token.symbol} size={15} />
                  </span>
                  <span
                    className="asset-row-value muted small"
                    data-testid={lithicUsd(h) !== null ? "erc20-value" : "erc20-no-price"}
                    title={lithicUsd(h) !== null ? basisFor(h) : undefined}
                  >
                    {lithicUsd(h) !== null ? formatFiat(lithicUsd(h)!) : "No price feed"}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          {holdings.length > 0 && (
            <>
              {/* Only for what is genuinely still unpriced. The headline used to exclude every
                  Lithic balance and say so; now it includes the ones Ignite prices, so this
                  sentence would be false for a vault holding only LAX. */}
              {holdings.some((h) => h.balance > 0n && lithicUsd(h) === null && !pricing(h)) && (
                <p className="field-hint" data-testid="lithic-excluded-note">
                  The total above leaves out Lithic tokens that Ignite does not trade — there is no
                  price feed for those.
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
