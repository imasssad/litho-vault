import { useState } from "react";
import { roleOf, useApp } from "@litho-vault/app-core";
import { displayAccount, isAnyAddress, SIGNER_TYPE_DESCRIPTION, SignerType, adminCalls, formatTimestamp, isHumanSigner, shortAccount, type Call, type VaultSnapshot } from "@litho-vault/sdk";
import { AddressInput, AddressText, Badge, Button, Card, Field, Select, SignerTypeBadge } from "../components/common";
import { ProposeModal } from "../components/ProposeModal";

function agentStatus(snapshot: VaultSnapshot, address: string) {
  const agent = snapshot.agents.find((a) => a.address === address);
  if (!agent) return null;
  const p = agent.permission;
  const now = snapshot.blockTimestamp;
  if (!p.enabled) return <Badge tone="danger">Revoked / not enabled</Badge>;
  if (now < p.validAfter) return <Badge tone="warning">Not active until {formatTimestamp(p.validAfter)}</Badge>;
  if (p.validUntil !== 0n && now > p.validUntil) return <Badge tone="danger">Expired</Badge>;
  return <Badge tone="success">Active</Badge>;
}

export function Signers({ snapshot }: { snapshot: VaultSnapshot }) {
  const { session } = useApp();
  const role = roleOf(snapshot, session?.address);
  const admin = adminCalls(snapshot.address);
  const humans = Number(snapshot.counts.humans);
  const [pending, setPending] = useState<{ title: string; calls: Call[] } | null>(null);

  const [addAddress, setAddAddress] = useState("");
  const [addType, setAddType] = useState<SignerType>(SignerType.KEY);
  const [addThreshold, setAddThreshold] = useState(Number(snapshot.threshold));
  const [replaceOld, setReplaceOld] = useState("");
  const [replaceNew, setReplaceNew] = useState("");
  const [threshold, setThreshold] = useState(Number(snapshot.threshold));
  const [minHuman, setMinHuman] = useState(Number(snapshot.minHumanApprovals));

  const addHumans = humans + (isHumanSigner(addType) ? 1 : 0);
  const propose = (title: string, calls: Call[]) => setPending({ title, calls });

  return (
    <div className="stack">
      <Card title="Signers">
        <table className="data-table" data-testid="signer-table">
          <thead>
            <tr>
              <th>Signer</th>
              <th>Type</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {snapshot.signers.map((s) => {
              const newThreshold = Math.max(1, Math.min(Number(snapshot.threshold), humans - (isHumanSigner(s.type) ? 1 : 0)));
              return (
                <tr key={s.address}>
                  <td>
                    <AddressText address={s.address} /> {s.address.toLowerCase() === session?.address?.toLowerCase() && <Badge tone="info">You</Badge>}
                  </td>
                  <td>
                    <SignerTypeBadge type={s.type} />
                  </td>
                  <td>{s.type === SignerType.AGENT ? agentStatus(snapshot, s.address) : <Badge tone="success">Active</Badge>}</td>
                  <td>
                    {role === "signer" && (
                      <Button
                        kind="ghost"
                        onClick={() =>
                          // The vault requires minimum human approvals ≤ threshold after every call, so
                          // a lowered threshold first needs a matching minimum.
                          propose(`Remove signer ${shortAccount(s.address)}`, [
                            ...(snapshot.minHumanApprovals > BigInt(newThreshold) ? [admin.setMinHumanApprovals(newThreshold)] : []),
                            admin.removeSigner(s.address, newThreshold),
                          ])
                        }
                      >
                        Remove
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="field-hint">
          Threshold {snapshot.threshold.toString()} of {humans} human signers, at least {snapshot.minHumanApprovals.toString()} human approvals. Every change here is a proposal that needs the
          current quorum and waits for the configured timelock.
        </p>
      </Card>

      {role === "signer" && (
        <>
          <Card title="Add a signer">
            <div className="grid-3">
              <Field label="Address">
                <AddressInput value={addAddress} onChange={setAddAddress} testId="add-signer-address" />
              </Field>
              <Field label="Type" hint={SIGNER_TYPE_DESCRIPTION[addType]}>
                <Select
                  value={addType}
                  options={[
                    { value: SignerType.KEY, label: "Key" },
                    { value: SignerType.CONTRACT, label: "Contract (EIP-1271)" },
                    { value: SignerType.AGENT, label: "Agent" },
                    { value: SignerType.RECOVERY, label: "Recovery guardian" },
                  ]}
                  onChange={(v) => setAddType(v as SignerType)}
                />
              </Field>
              <Field label={`New threshold (1–${addHumans})`}>
                <input className="input" type="number" min={1} max={addHumans} value={addThreshold} onChange={(e) => setAddThreshold(Number(e.target.value))} />
              </Field>
            </div>
            <Button
              kind="primary"
              disabled={!isAnyAddress(addAddress) || !Number.isInteger(addThreshold) || addThreshold < 1 || addThreshold > addHumans}
              onClick={() => propose("Add signer", [admin.addSigner(addAddress.trim(), addType, addThreshold)])}
              testId="propose-add-signer"
            >
              Propose
            </Button>
          </Card>

          <Card title="Replace a signer">
            <p className="field-hint">Swaps one address for another in the same slot and type (e.g. a lost or rotated key).</p>
            <div className="grid-2">
              <Field label="Current signer">
                <Select value={replaceOld} options={[{ value: "", label: "Choose…" }, ...snapshot.signers.map((s) => ({ value: s.address, label: displayAccount(s.address) }))]} onChange={setReplaceOld} />
              </Field>
              <Field label="New address">
                <AddressInput value={replaceNew} onChange={setReplaceNew} />
              </Field>
            </div>
            <Button kind="primary" disabled={!replaceOld || !isAnyAddress(replaceNew)} onClick={() => propose("Replace signer", [admin.replaceSigner(replaceOld, replaceNew.trim())])}>
              Propose
            </Button>
          </Card>

          <Card title="Change the threshold">
            <div className="grid-2">
              <Field label={`Threshold (1–${humans})`}>
                <input className="input" type="number" min={1} max={humans} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} data-testid="change-threshold" />
              </Field>
              <Field label={`Minimum human approvals (1–${threshold})`}>
                <input className="input" type="number" min={1} max={threshold} value={minHuman} onChange={(e) => setMinHuman(Number(e.target.value))} />
              </Field>
            </div>
            <Button
              kind="primary"
              disabled={!Number.isInteger(threshold) || !Number.isInteger(minHuman) || threshold < 1 || threshold > humans || minHuman < 1 || minHuman > threshold || (BigInt(threshold) === snapshot.threshold && BigInt(minHuman) === snapshot.minHumanApprovals)}
              onClick={() => {
                const calls: Call[] = [];
                // Order matters: the vault checks minHuman ≤ threshold after each call.
                if (BigInt(minHuman) < snapshot.minHumanApprovals) calls.push(admin.setMinHumanApprovals(minHuman));
                if (BigInt(threshold) !== snapshot.threshold) calls.push(admin.changeThreshold(threshold));
                if (BigInt(minHuman) > snapshot.minHumanApprovals) calls.push(admin.setMinHumanApprovals(minHuman));
                propose("Change threshold", calls);
              }}
              testId="propose-threshold"
            >
              Propose
            </Button>
          </Card>
        </>
      )}
      {pending && <ProposeModal vault={snapshot.address} snapshot={snapshot} calls={pending.calls} title={pending.title} onClose={() => setPending(null)} />}
    </div>
  );
}
