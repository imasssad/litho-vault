import { useApp, useAsync, useHistory, useOpenProposals } from "@litho-vault/app-core";
import { AI_MODE_LABEL, NATIVE_ASSET, SignerType, describeFreeze, formatDuration, type VaultSnapshot } from "@litho-vault/sdk";
import { AddressText, Amount, Button, Card, Empty, Loading, SignerTypeBadge, StateBadge } from "../components/common";
import { EventRow } from "./History";
import { Link, navigate } from "../router";

export function Overview({ snapshot }: { snapshot: VaultSnapshot }) {
  const { registry } = useApp();
  const proposals = useOpenProposals(snapshot.address);
  const history = useHistory(snapshot.address, snapshot);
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
  const base = `/v/${snapshot.address}`;
  return (
    <div className="stack">
      <div className="grid-3">
        <Card title="Balance">
          <p className="big" data-testid="balance">
            <Amount value={snapshot.balance} />
          </p>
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
                <AddressText address={s.address} as={s.type === SignerType.CONTRACT ? "contract" : "auto"} />
                <SignerTypeBadge type={s.type} />
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Recent activity" actions={<Link to={`${base}/history`} className="btn btn-ghost btn-small">All history</Link>}>
          {history.loading && !history.data && <Loading what="Reading events" />}
          {history.data && history.data.length === 0 && <Empty>No activity yet.</Empty>}
          {history.data && history.data.length > 0 && (
            <ul className="event-list compact">
              {history.data.slice(0, 5).map((e) => (
                <EventRow key={`${e.transactionHash}-${e.logIndex}`} event={e} vault={snapshot.address} />
              ))}
            </ul>
          )}
        </Card>
      </div>
      {snapshot.limitedAssets.length > 0 && (
        <Card title="Token limits">
          <table className="table">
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
                  <td>{a.asset === NATIVE_ASSET ? "LITHO" : <AddressText address={a.asset} as="contract" />}</td>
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
