// Taking a new contract version, from the app, by the vault's own signers.
//
// There are two kinds of vault on chain and they need opposite advice, so this screen reads which
// one it is looking at before it offers anything:
//
//   proxy (every vault from the current factory) -- the implementation is a storage slot the
//     signers can rewrite, so an update is an ordinary proposal and THE ADDRESS DOES NOT CHANGE.
//     This is the normal path. Nobody has to tell their counterparties anything.
//
//   clone (vaults from the factories before the proxy) -- the implementation is in immutable
//     bytecode. No transaction from anyone can change it, so the only route to a new version is a
//     new vault at a new address with the assets moved across. That set is closed and never grows.
//
// Offering the wrong one would be harmful in both directions: a migration to a proxy vault moves
// someone's address for no reason, and an in-place upgrade on a clone simply reverts. So the
// address warning below belongs to the clone path ONLY, and a new address is never something an
// update forces -- it is something a user chooses.
import { useState } from "react";
import { useApp, useAsync } from "@litho-vault/app-core";
import {
  VaultFactory,
  adminCalls,
  describeMigration,
  displayAccount,
  planMigration,
  shortAccount,
  toLithoAddress,
  upgradeStatus,
  type MigrationPlan,
  type UpgradeStatus,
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
        {status.data.reason === "current" && status.data.inPlace && (
          <p className="field-hint">
            Future versions are taken in place, so this vault keeps its address. If you want a vault at a{" "}
            <em>new</em> address, create one — that is a choice, never something an update forces on you.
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

  // A proxy vault takes the new version in place. No migration, no new address, nothing to tell
  // anyone -- so none of the migration machinery below is reached.
  if (status.data?.inPlace) return <InPlaceUpgrade snapshot={snapshot} status={status.data} />;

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

/**
 * The normal path: a proposal that repoints this vault at the new implementation.
 *
 * It states the three things a signer needs and nothing else: the address does not move, the
 * proposal waits out this vault's timelock, and approving it voids every proposal approved against
 * the old code. The last one matters because a signer who approved a payment yesterday will have to
 * approve it again, and finding that out by surprise is how people lose confidence in a wallet.
 */
function InPlaceUpgrade({ snapshot, status }: { snapshot: VaultSnapshot; status: UpgradeStatus }) {
  const upgradeCall = adminCalls(snapshot.address).upgradeTo(status.latest!);
  return (
    <div className="stack">
      <Card title="A new version is available">
        <p data-testid="upgrade-state">
          This vault runs <AddressText address={status.current!} />. The current version is{" "}
          <AddressText address={status.latest!} />.
        </p>
        <div className="warning warning-success" data-testid="upgrade-keeps-address">
          <strong>Your vault address does not change.</strong> This vault takes the new version in place: there is
          nothing to move, nobody to tell, and nothing to update anywhere you have published this address.
        </div>
        {/* The hazard that is invisible in the proposal itself. The AI, recovery and freeze settings
            live in the guard contracts keyed by this vault, and the guards are fixed per
            implementation -- so moving to an implementation wired to different guards reads those
            settings back as zero: the AI gate off and THE FREEZE DISABLED. Nothing on chain says
            so. If this is not shown here, a signer approves "take a new contract version" and ends
            up with the vault's protections off. */}
        {status.guardChange && status.guardChange.changed.some((k) => k !== "signatureOracle") && (
          <div className="warning warning-danger" data-testid="upgrade-guard-warning">
            <strong>This upgrade would turn off this vault's protections.</strong> The new version uses different
            guard contracts ({status.guardChange.changed.filter((k) => k !== "signatureOracle").join(", ")}), and your AI policy, recovery and freeze
            settings are stored in the guards this vault uses now. They do not move across.
            <ul>
              <li>
                Your AI configuration and recovery configuration would read back as unset, and{" "}
                <strong>the emergency freeze would be disabled</strong>.
              </li>
              <li>
                Nothing on chain announces this. The proposal says only that the vault takes a new contract version.
              </li>
              <li>
                Re-apply those settings in the <em>same</em> proposal as the upgrade, or approve them immediately
                afterwards. Check the Agents &amp; AI, Recovery and Freeze screens once it has executed.
              </li>
            </ul>
          </div>
        )}
        {/* A different hazard from the settings loss above: the signature oracle decides which
            wallet signatures this vault accepts, so a change to it is a change to who can approve,
            and the proposal itself does not say so. */}
        {status.guardChange && status.guardChange.changed.includes("signatureOracle") && (
          <div className="warning warning-danger" data-testid="upgrade-signature-oracle-warning">
            <strong>The new version checks signatures through a different contract.</strong> Which wallet signatures
            this vault accepts would be decided by code this proposal does not show. Only approve if the release notes
            for the new version name this change and say why.
          </div>
        )}
        <p className="field-hint">
          Nothing on this screen signs anything. It writes out the proposal this vault's signers would approve, the same
          as any other change.
        </p>
      </Card>

      <Card title="What approving it does">
        <ul className="field-hint">
          <li>
            It needs the vault's usual quorum: {snapshot.threshold.toString()} approval
            {snapshot.threshold === 1n ? "" : "s"}, and it waits out this vault's timelock like any configuration change.
          </li>
          <li>
            <strong>Every proposal already approved is voided.</strong> They were reviewed against the old code, so each
            one has to be approved again afterwards. Execute anything you want to go out under the current version
            first.
          </li>
          <li>It is refused while the vault is frozen — lift the freeze first, which has its own delay.</li>
          <li>Signers can cancel it during the timelock, as with any other proposal.</li>
        </ul>
      </Card>

      <Card title="The proposal">
        <details className="batch-import">
          <summary>The prepared call, for New transaction → Load a prepared batch</summary>
          {/* Loaded through the ordinary batch import, so the signers review it on the review
              screen exactly as they would a payment -- including the decoded summary, which spells
              out that the address does not change and that pending proposals are voided. */}
          <pre className="mono small" data-testid="upgrade-call">
            {JSON.stringify([upgradeCall], (_, value) => (typeof value === "bigint" ? value.toString() : value), 2)}
          </pre>
        </details>
      </Card>

      <Card title="If you want a new address instead">
        <p className="field-hint">
          You never have to move to get a new version. But if you want a vault at a different address — a fresh account
          for a different purpose, or to leave an address behind — create one and move what you choose to move.{" "}
          <Link to="/new">Create a vault</Link>.
        </p>
      </Card>
    </div>
  );
}
