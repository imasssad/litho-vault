import { useState } from "react";
import { durationInput, roleOf, useApp, useRecoveryRequests, useTransaction } from "@litho-vault/app-core";
import {
  isAnyAddress,
  RecoveryGuardClient,
  SignerType,
  adminCalls,
  displayAccount,
  formatDuration,
  formatTimestamp,
  isHumanSigner,
  parseDuration,
  recoveryRequestState,
  type Call,
  type VaultSnapshot,
} from "@litho-vault/sdk";
import { AddressInput, AddressText, Badge, Button, Card, Checkbox, Empty, ErrorText, Field, Select, TextInput } from "../components/common";
import { ProposeModal } from "../components/ProposeModal";

export function Recovery({ snapshot }: { snapshot: VaultSnapshot }) {
  const { session, readProvider } = useApp();
  const role = roleOf(snapshot, session?.address);
  const requests = useRecoveryRequests(snapshot);
  const tx = useTransaction();
  const cfg = snapshot.recoveryConfig;
  const guardians = snapshot.signers.filter((s) => s.type === SignerType.RECOVERY);
  const humans = snapshot.signers.filter((s) => isHumanSigner(s.type));
  const [pending, setPending] = useState<{ title: string; calls: Call[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(cfg.enabled || guardians.length > 0);
  const [threshold, setThreshold] = useState(Math.max(1, cfg.threshold || Math.ceil(guardians.length / 2)));
  // Pre-filled with the current settings, so changing one of them keeps the others.
  const [delay, setDelay] = useState(cfg.enabled ? durationInput(cfg.delay) : "3d");
  const [window_, setWindow] = useState(cfg.enabled ? durationInput(cfg.window) : "7d");
  const [oldSigner, setOldSigner] = useState("");
  const [newSigner, setNewSigner] = useState("");

  const guard = (signer?: Parameters<RecoveryGuardClient["withSigner"]>[0]) =>
    signer ? new RecoveryGuardClient(snapshot.recoveryGuard, readProvider, signer) : new RecoveryGuardClient(snapshot.recoveryGuard, readProvider);

  return (
    <div className="stack">
      <Card title="Recovery settings">
        <p>
          Status: <Badge tone={cfg.enabled ? "success" : "muted"}>{cfg.enabled ? "On" : "Off"}</Badge>{" "}
          {cfg.enabled && (
            <span>
              {cfg.threshold} of {guardians.length} guardians, {formatDuration(cfg.delay)} delay, then {formatDuration(cfg.window)} to execute
            </span>
          )}
        </p>
        <p className="field-hint">
          Guardians can replace a lost Key or Contract signer once a quorum approves and the delay, counted from the request, has passed. They can never move funds. Owners can cancel any request, without waiting for the
          timelock. Any configuration change also voids open requests.
        </p>
        <h3>Guardians</h3>
        {guardians.length === 0 ? (
          <Empty>No guardians. Add recovery guardians on the Signers page first.</Empty>
        ) : (
          <ul className="plain">
            {guardians.map((g) => (
              <li key={g.address}>
                <AddressText address={g.address} />
              </li>
            ))}
          </ul>
        )}
        {role === "signer" && (
          <>
            <Checkbox checked={enabled} onChange={setEnabled}>
              Recovery enabled
            </Checkbox>
            {enabled && (
              <div className="grid-3">
                <Field label={`Guardian approvals needed (1–${guardians.length})`}>
                  <input className="input" type="number" min={1} max={guardians.length} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} />
                </Field>
                <Field label="Delay (1–90 days)" hint="e.g. 3d">
                  <TextInput value={delay} onChange={setDelay} />
                </Field>
                <Field label="Window to execute (1–90 days)">
                  <TextInput value={window_} onChange={setWindow} />
                </Field>
              </div>
            )}
            <Button
              kind="primary"
              disabled={enabled && guardians.length === 0}
              onClick={() => {
                setError(null);
                try {
                  setPending({
                    title: enabled ? "Configure recovery" : "Turn off recovery",
                    calls: [
                      adminCalls(snapshot.address).configureRecovery(
                        enabled
                          ? { enabled: true, threshold, delay: BigInt(parseDuration(delay)), window: BigInt(parseDuration(window_)) }
                          : { enabled: false, threshold: 0, delay: 0n, window: 0n },
                      ),
                    ],
                  });
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
              testId="propose-recovery-config"
            >
              Propose
            </Button>
          </>
        )}
        <ErrorText error={error} />
      </Card>

      {role === "guardian" && cfg.enabled && (
        <Card title="Start a recovery (guardian)">
          <div className="grid-2">
            <Field label="Signer to replace">
              <Select value={oldSigner} options={[{ value: "", label: "Choose…" }, ...humans.map((s) => ({ value: s.address, label: displayAccount(s.address) }))]} onChange={setOldSigner} />
            </Field>
            <Field label="New address">
              <AddressInput value={newSigner} onChange={setNewSigner} />
            </Field>
          </div>
          <Button kind="primary" disabled={!oldSigner || !isAnyAddress(newSigner) || tx.pending !== null} onClick={() => void tx.run("Propose recovery", (s) => guard(s).propose(snapshot.address, oldSigner, newSigner.trim()))}>
            Propose recovery
          </Button>
        </Card>
      )}

      <Card title="Recovery requests">
        {(requests.data ?? []).length === 0 ? (
          <Empty>No recovery requests.</Empty>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Replace</th>
                <th>With</th>
                <th>Approvals</th>
                <th>Status</th>
                <th>Executable</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {requests.data!.map((r) => {
                const state = recoveryRequestState(r, snapshot.configEpoch, cfg.threshold, snapshot.blockTimestamp);
                const open = state === "pending" || state === "ready";
                return (
                  <tr key={r.id.toString()}>
                    <td>{r.id.toString()}</td>
                    <td>
                      <AddressText address={r.oldSigner} />
                    </td>
                    <td>
                      <AddressText address={r.newSigner} />
                    </td>
                    <td>
                      {r.approvals.toString()} / {cfg.threshold}
                    </td>
                    <td>
                      <Badge tone={state === "ready" ? "success" : state === "pending" ? "warning" : "muted"}>{state}</Badge>
                    </td>
                    <td className="muted">
                      {formatTimestamp(r.executeAfter)} – {formatTimestamp(r.expiresAt)}
                    </td>
                    <td>
                      {open && role === "guardian" && (
                        <Button onClick={() => void tx.run("Approve recovery", (s) => guard(s).approve(snapshot.address, r.id))} disabled={tx.pending !== null}>
                          Approve
                        </Button>
                      )}
                      {state === "ready" && session?.address && (
                        <Button kind="primary" onClick={() => void tx.run("Execute recovery", (s) => guard(s).execute(snapshot.address, r.id))} disabled={tx.pending !== null}>
                          Execute
                        </Button>
                      )}
                      {open && role === "signer" && (
                        <Button kind="danger" onClick={() => setPending({ title: `Cancel recovery #${r.id}`, calls: [adminCalls(snapshot.address).cancelRecovery(r.id)] })}>
                          Cancel
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <ErrorText error={tx.error ?? requests.error} />
      </Card>
      {pending && <ProposeModal vault={snapshot.address} snapshot={snapshot} calls={pending.calls} title={pending.title} onClose={() => setPending(null)} />}
    </div>
  );
}
