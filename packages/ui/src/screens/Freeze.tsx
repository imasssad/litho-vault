import { useState } from "react";
import { roleOf, useApp, useAsync, useTransaction } from "@litho-vault/app-core";
import {
  FreezeGuardClient,
  describeFreeze,
  formatDuration,
  formatTimestamp,
  freezeCalls,
  freezeConfigErrors,
  isHumanSigner,
  parseDuration,
  type Call,
  type VaultSnapshot,
} from "@litho-vault/sdk";
import { Badge, Button, Card, Checkbox, ErrorText, Field, TextInput } from "../components/common";
import { ProposeModal } from "../components/ProposeModal";

const short = (seconds: bigint) => formatDuration(seconds).replace(/ days?/, "d").replace(/ hours?/, "h").replace(/ minutes?/, "m");

/** Red banner on every vault page while the vault is frozen. */
export function FrozenBanner({ snapshot }: { snapshot: VaultSnapshot }) {
  if (!snapshot.freeze.frozen) return null;
  return (
    <div className="frozen-banner" role="alert" data-testid="frozen-banner">
      <strong>Emergency freeze until {formatTimestamp(snapshot.freeze.frozenUntil)}.</strong> Nothing can leave this vault and it cannot sign anything new: no
      transfer, token approval or other outgoing call can execute, and no proposal can make it sign a hash. What a freeze does <strong>not</strong> do is take back
      an allowance or a signature it gave before the freeze — a spender holding one can still use it, so revoke those separately (see Emergency freeze below).
      Signers can still change the configuration (for example, rotate a compromised key), withdraw a hash the vault signed earlier, and lift the freeze early with
      an approved proposal on the Policies page — which waits out the vault's payment delay, so a freeze is not undone instantly.
    </div>
  );
}

/** Emergency freeze (LEP100-15 §74): status, vote, settings and early lifting. */
export function FreezeCard({ snapshot }: { snapshot: VaultSnapshot }) {
  const { session, readProvider } = useApp();
  const tx = useTransaction();
  const role = roleOf(snapshot, session?.address);
  const me = session?.address ?? null;
  const isHuman = !!me && snapshot.signers.some((s) => s.address.toLowerCase() === me.toLowerCase() && isHumanSigner(s.type));
  const { config, frozen, votes, required } = snapshot.freeze;
  const humans = snapshot.signers.filter((s) => isHumanSigner(s.type)).length;
  const calls = freezeCalls(snapshot.address, snapshot.freezeGuard);

  const mine = useAsync(async () => {
    if (!me || !isHuman) return null;
    const guard = new FreezeGuardClient(snapshot.freezeGuard, readProvider);
    const [voted, cooldownUntil] = await Promise.all([guard.hasVoted(snapshot.address, me, snapshot.blockTimestamp), guard.cooldownUntil(snapshot.address, me)]);
    return { voted, cooldownUntil };
  }, [snapshot.address, snapshot.blockNumber, me]);

  const [enabled, setEnabled] = useState(config.enabled);
  const [threshold, setThreshold] = useState(config.enabled ? config.threshold : Math.min(2, Math.max(1, humans)));
  const [duration, setDuration] = useState(config.enabled ? short(config.duration) : "2d");
  const [cooldown, setCooldown] = useState(config.enabled ? short(config.cooldown) : "3d");
  const [pending, setPending] = useState<{ title: string; calls: Call[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const cooling = mine.data && mine.data.cooldownUntil > snapshot.blockTimestamp ? mine.data.cooldownUntil : null;

  return (
    <Card title="Emergency freeze" id="freeze">
      <p>
        Status:{" "}
        <Badge tone={frozen ? "danger" : config.enabled ? "success" : "muted"}>{frozen ? "Frozen" : config.enabled ? "Ready" : "Off"}</Badge>{" "}
        <span data-testid="freeze-status">{describeFreeze(snapshot.freeze, snapshot.blockTimestamp)}</span>
      </p>
      <p className="field-hint">
        If a key may be compromised, signers can freeze the vault at once, without a proposal. While frozen the vault cannot act outwards: no transfer, token approval or
        other outgoing call can execute. It also cannot sign anything new — a proposal that would have the vault approve a hash is refused while frozen, because that
        signature would move funds through whoever holds it without any outgoing call of the vault's own. It does <strong>not</strong> revoke a token allowance or an
        EIP-712/EIP-1271 approval the vault gave or signed <em>before</em> the freeze: an external contract or spender holding one from before can still use it, so
        revoke those separately if that's part of your response — withdrawing a hash still works while frozen. Configuration changes still work, so the owners can
        replace the key. A freeze ends by itself (at most 7 days) or earlier through an approved proposal, and the signers who started one cannot start another until
        the cooldown has passed. Lifting early is a proposal like any other and takes the vault's <em>default</em> delay, the same one a payment waits out: `lift` is a
        call to the freeze guard rather than a self-call, and only self-calls can be given their own per-function delay, so a lift cannot be made slower than that
        either.
      </p>

      {config.enabled && !frozen && isHuman && (
        <div className="actions">
          <Button
            kind="danger"
            disabled={tx.pending !== null || mine.data?.voted === true || cooling !== null}
            onClick={() => void tx.run("Vote to freeze", (s) => new FreezeGuardClient(snapshot.freezeGuard, readProvider, s).vote(snapshot.address))}
            testId="freeze-vote"
          >
            {mine.data?.voted ? "You voted to freeze" : required <= 1n || votes + 1n >= required ? "Freeze the vault now" : `Vote to freeze (${votes} of ${required})`}
          </Button>
          {cooling !== null && <span className="field-hint">You can vote again after {formatTimestamp(cooling)} (cooldown).</span>}
        </div>
      )}
      {frozen && role === "signer" && (
        <div className="actions">
          <Button onClick={() => setPending({ title: "Lift the emergency freeze", calls: [calls.lift()] })} testId="freeze-lift">
            Propose lifting the freeze (takes the payment delay)
          </Button>
        </div>
      )}

      {role === "signer" && (
        <>
          <h3>Settings</h3>
          <Checkbox checked={enabled} onChange={setEnabled} testId="freeze-enabled">
            Signers can freeze this vault
          </Checkbox>
          {enabled && (
            <div className="grid-3">
              <Field label={`Signers needed to freeze (1–${humans})`} hint="Each vote counts for 24 hours">
                <input className="input" type="number" min={1} max={humans} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} data-testid="freeze-threshold" />
              </Field>
              <Field label="Freeze lasts (1 hour – 7 days)" hint="e.g. 2d or 12h">
                <TextInput value={duration} onChange={setDuration} />
              </Field>
              <Field label="Cooldown for the voters (0 – 30 days)" hint="Stops one key from freezing again and again">
                <TextInput value={cooldown} onChange={setCooldown} />
              </Field>
            </div>
          )}
          <Button
            kind="primary"
            onClick={() => {
              setError(null);
              try {
                const next = enabled
                  ? { enabled: true, threshold, duration: BigInt(parseDuration(duration)), cooldown: BigInt(parseDuration(cooldown)) }
                  : { enabled: false, threshold: 0, duration: 0n, cooldown: 0n };
                const problems = freezeConfigErrors(next, humans);
                if (problems.length) throw new Error(problems.join("; "));
                setPending({ title: enabled ? "Configure the emergency freeze" : "Turn off the emergency freeze", calls: [calls.configure(next)] });
              } catch (e) {
                setError((e as Error).message);
              }
            }}
            testId="propose-freeze-config"
          >
            Propose
          </Button>
        </>
      )}
      <ErrorText error={error ?? tx.error} />
      {pending && <ProposeModal vault={snapshot.address} snapshot={snapshot} calls={pending.calls} title={pending.title} onClose={() => setPending(null)} />}
    </Card>
  );
}
