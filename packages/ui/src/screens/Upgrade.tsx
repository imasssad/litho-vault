// Moving a vault to the current contract version, from the app, by its own signers.
//
// There is no upgrade in place: accounts are EIP-1167 clones of a fixed implementation, so nobody
// -- including whoever runs this app -- can change the code under a vault. A newer version is a
// new vault, and moving to it means creating one and transferring everything with ordinary
// proposals the signers review and approve.
//
// That has a consequence this screen states before anything else: THE VAULT ADDRESS CHANGES.
// Anyone who pays in, and anything integrated against the old address, has to be told. A screen
// that let someone click through a migration without reading that would be doing them harm.
import { useState } from "react";
import { useApp, useAsync } from "@litho-vault/app-core";
import {
  VaultFactory,
  describeMigration,
  displayAccount,
  planMigration,
  shortAccount,
  toLithoAddress,
  upgradeStatus,
  type MigrationPlan,
  type VaultSnapshot,
} from "@litho-vault/sdk";
import { LithoVault } from "@litho-vault/sdk";
import { AddressText, Amount, Badge, Button, Card, ErrorText, Field, Loading, TextInput } from "../components/common";
import { Link, vaultPath } from "../router";

export function Upgrade({ snapshot }: { snapshot: VaultSnapshot }) {
  const { config, readProvider, session } = useApp();
  // Assets are listed by the signers, not guessed: only what is listed moves, and a token the
  // vault holds without a limit set on it is invisible to the snapshot.
  const [tokens, setTokens] = useState(snapshot.limitedAssets.map((a) => a.asset).join(", "));
  const [plan, setPlan] = useState<MigrationPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const status = useAsync(() => upgradeStatus(snapshot.address, config.chain.id, readProvider), [snapshot.address, config.chain.id]);

  async function makePlan() {
    setError(null);
    setPlanning(true);
    setPlan(null);
    try {
      const deployment = status.data?.deployment;
      if (!deployment) throw new Error("This chain has no published deployment to move to.");
      if (!session?.address) throw new Error("Connect the wallet that will create the new vault.");
      const next = await planMigration(new LithoVault(snapshot.address, { provider: readProvider }), readProvider, {
        factory: new VaultFactory(deployment.factory, readProvider),
        creator: session.address,
        assets: { tokens: tokens.split(/[,\s]+/).filter(Boolean) },
        fromBlock: config.chain.contracts?.deployBlock ?? 0,
      });
      setPlan(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPlanning(false);
    }
  }

  if (status.loading && !status.data) return <Loading what="Checking this vault's version" />;

  if (status.data && !status.data.available) {
    return (
      <Card title="Version">
        {status.data.reason === "current" && (
          <p data-testid="upgrade-state">
            This vault already runs the current version. <Badge tone="success">Up to date</Badge>
          </p>
        )}
        {status.data.reason === "not-a-clone" && (
          <p data-testid="upgrade-state">
            This address does not answer as a Litho Vault account, so its version cannot be read. Nothing is offered here rather
            than guessing.
          </p>
        )}
        {status.data.reason === "no-published-deployment" && (
          <p data-testid="upgrade-state">
            This app has no published deployment on {config.chain.name}, so there is nowhere to move this vault to.
          </p>
        )}
        {status.data.current && (
          <p className="field-hint">
            Implementation <AddressText address={status.data.current} />
          </p>
        )}
      </Card>
    );
  }

  return (
    <div className="stack">
      <Card title="A newer version is available">
        <p data-testid="upgrade-state">
          This vault runs <AddressText address={status.data!.current!} />. New vaults are created from{" "}
          <AddressText address={status.data!.latest!} />.
        </p>
        {/* Stated before the mechanics, because it is the part that cannot be undone afterwards. */}
        <div className="warning warning-warning" data-testid="upgrade-address-warning">
          <strong>Your vault address will change.</strong> The contracts cannot be upgraded in place: nobody holds a key that
          could swap the code under a vault, which is deliberate. Moving to the new version means creating a new vault and
          transferring everything to it, with proposals this vault's signers approve as usual. Tell anyone who pays into this
          vault, and update anything integrated against its address, before you move the assets.
        </div>
        <p className="field-hint">
          Nothing on this screen signs or moves anything. It reads the vault and writes out the proposals the signers would
          approve.
        </p>
      </Card>

      <Card title="What to move">
        <Field label="Token contracts" hint="Comma separated. Only listed assets move. LITHO moves automatically.">
          <TextInput value={tokens} onChange={setTokens} placeholder="0x… , 0x…" testId="upgrade-tokens" />
        </Field>
        <p className="field-hint">
          Prefilled with the assets this vault has limits for. A token it holds with no limit set does not appear here — add it
          by hand, or it stays behind.
        </p>
        <Button kind="primary" onClick={() => void makePlan()} disabled={planning} testId="upgrade-plan">
          {planning ? "Reading the vault…" : "Plan the move"}
        </Button>
        {error && <ErrorText error={error} />}
      </Card>

      {plan && <PlanView plan={plan} />}
    </div>
  );
}

function PlanView({ plan }: { plan: MigrationPlan }) {
  return (
    <div className="stack" data-testid="upgrade-plan-result">
      <Card title="The plan">
        {plan.blockers.length > 0 && (
          // Blockers come first and the steps are not shown as actionable: the planner refuses
          // while any remain, and a half-followed migration is worse than none.
          <div className="warning warning-danger" data-testid="upgrade-blockers">
            <strong>This cannot proceed yet.</strong>
            <ul>
              {plan.blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </div>
        )}
        <dl className="kv">
          <dt>New vault address</dt>
          <dd className="mono" data-testid="upgrade-target">
            {toLithoAddress(plan.target)}
          </dd>
          <dt>Read at block</dt>
          <dd>{plan.block}</dd>
          <dt>Signers carried over</dt>
          <dd>
            {plan.create.signers.length}, threshold {plan.create.threshold.toString()}
          </dd>
        </dl>
        <p className="field-hint">
          The new address is fixed by the signers, threshold and salt in this plan: creating it with anything else produces a
          different address. Check it matches before approving the step that moves the assets.
        </p>
      </Card>

      <Card title="Assets that move">
        {plan.balances.length === 0 ? (
          <p className="field-hint">Nothing to move: this vault holds none of the assets listed.</p>
        ) : (
          <ul className="asset-list" data-testid="upgrade-balances">
            {plan.balances.map((b) => (
              <li className="asset-row" key={`${b.asset}-${b.tokenId ?? ""}`}>
                <span className="asset-row-name">{b.kind === "native" ? "LITHO" : shortAccount(b.asset, 8)}</span>
                <span className="asset-row-amounts">
                  <span className="asset-row-amount">
                    {b.kind === "native" ? <Amount value={b.amount} maxFraction={6} size={15} /> : b.amount.toString()}
                    {b.tokenId !== undefined ? ` #${b.tokenId}` : ""}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Steps">
        <ol className="upgrade-steps" data-testid="upgrade-steps">
          <li>
            <strong>Create the new vault</strong>
            <p className="field-hint">
              Same signers, threshold and minimum human approvals. Its address must equal {displayAccount(plan.target)} — if it
              does not, stop.
            </p>
          </li>
          {plan.steps.map((step) => (
            <li key={step.title}>
              <strong>{step.title}</strong>
              {step.optional && <Badge tone="muted">optional</Badge>}
              <p className="field-hint">
                {step.calls.length} call{step.calls.length === 1 ? "" : "s"}, proposed on{" "}
                <Link to={vaultPath(step.vault)}>{shortAccount(step.vault, 6)}</Link>
                {step.delay > 0n ? ` · waits after approval` : ""}
              </p>
              <details className="batch-import">
                <summary>The prepared batch for this step</summary>
                {/* The app already loads these under New transaction → Load a prepared batch, so
                    the signers review each call there exactly as they would any other proposal. */}
                <pre className="mono small">{JSON.stringify(step.calls, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2)}</pre>
              </details>
            </li>
          ))}
        </ol>
        <p className="field-hint">
          Re-plan immediately before proposing the asset move: balances change, and a plan written earlier moves what was there
          then.
        </p>
      </Card>

      <Card title="The whole plan">
        <details className="batch-import">
          <summary>Plan as text, for the signers</summary>
          <pre className="mono small" data-testid="upgrade-describe">
            {describeMigration(plan)}
          </pre>
        </details>
        {plan.notes.length > 0 && (
          <ul className="field-hint" data-testid="upgrade-notes">
            {plan.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
