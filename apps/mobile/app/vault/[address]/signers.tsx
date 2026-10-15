import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { roleOf, useApp } from "@litho-vault/app-core";
import { isAnyAddress, SignerType, adminCalls, isHumanSigner, type Call, type VaultSnapshot } from "@litho-vault/sdk";
import { ProposeSheet } from "../../../src/components/review";
import { AddressField, AddressText, Badge, Button, Card, Choice, Field, Row, T, TypeBadge } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";

/** Whole numbers only: `BigInt("2.")` or `BigInt("1.5")` would throw. */
const isCount = (text: string) => /^\d+$/.test(text.trim());

function SignersBody({ snapshot }: { snapshot: VaultSnapshot }) {
  const { session } = useApp();
  const role = roleOf(snapshot, session?.address);
  const admin = adminCalls(snapshot.address);
  const humans = Number(snapshot.counts.humans);
  const [pending, setPending] = useState<{ title: string; calls: Call[] } | null>(null);
  const [addr, setAddr] = useState("");
  const [type, setType] = useState<number>(SignerType.KEY);
  const [addThreshold, setAddThreshold] = useState(String(snapshot.threshold));
  const [oldSigner, setOldSigner] = useState("");
  const [newSigner, setNewSigner] = useState("");
  const [threshold, setThreshold] = useState(String(snapshot.threshold));
  const [minHuman, setMinHuman] = useState(String(snapshot.minHumanApprovals));
  const agentStatus = (a: string) => {
    const p = snapshot.agents.find((x) => x.address === a)?.permission;
    if (!p) return null;
    const now = snapshot.blockTimestamp;
    if (!p.enabled) return <Badge tone="danger">Revoked</Badge>;
    if (p.validUntil !== 0n && now > p.validUntil) return <Badge tone="danger">Expired</Badge>;
    return <Badge tone="success">Active</Badge>;
  };
  return (
    <>
      <Card title="Signers">
        {snapshot.signers.map((s) => (
          <Row key={s.address}>
            <AddressText address={s.address} as={s.type === SignerType.CONTRACT ? "contract" : "auto"} />
            <TypeBadge type={s.type} />
            {s.type === SignerType.AGENT ? agentStatus(s.address) : null}
            {role === "signer" && (
              <Button
                title="Remove"
                onPress={() => {
                  const newThreshold = Math.max(1, Math.min(Number(snapshot.threshold), humans - (isHumanSigner(s.type) ? 1 : 0)));
                  // The vault requires minimum human approvals ≤ threshold after every call.
                  setPending({
                    title: "Remove signer",
                    calls: [...(snapshot.minHumanApprovals > BigInt(newThreshold) ? [admin.setMinHumanApprovals(newThreshold)] : []), admin.removeSigner(s.address, newThreshold)],
                  });
                }}
              />
            )}
          </Row>
        ))}
        <T muted>{`Threshold ${snapshot.threshold} of ${humans} humans. Every change is a proposal with the current quorum and timelock.`}</T>
      </Card>
      {role === "signer" && (
        <>
          <Card title="Add a signer">
            <AddressField label="Address" value={addr} onChangeText={setAddr} />
            <Choice
              options={[
                { value: SignerType.KEY as number, label: "Key" },
                { value: SignerType.CONTRACT as number, label: "Contract" },
                { value: SignerType.AGENT as number, label: "Agent" },
                { value: SignerType.RECOVERY as number, label: "Guardian" },
              ]}
              value={type}
              onChange={setType}
            />
            <Field label="New threshold" value={addThreshold} onChangeText={setAddThreshold} keyboardType="numeric" />
            <Button title="Propose" kind="primary" disabled={!isAnyAddress(addr) || !isCount(addThreshold)} onPress={() => setPending({ title: "Add signer", calls: [admin.addSigner(addr.trim(), type as SignerType, Number(addThreshold))] })} />
          </Card>
          <Card title="Replace a signer">
            <Choice options={snapshot.signers.map((s) => ({ value: s.address, label: `${s.address.slice(0, 8)}…` }))} value={oldSigner} onChange={setOldSigner} />
            <AddressField label="New address" value={newSigner} onChangeText={setNewSigner} />
            <Button title="Propose" kind="primary" disabled={!oldSigner || !isAnyAddress(newSigner)} onPress={() => setPending({ title: "Replace signer", calls: [admin.replaceSigner(oldSigner, newSigner.trim())] })} />
          </Card>
          <Card title="Change the threshold">
            <Field label={`Threshold (1–${humans})`} value={threshold} onChangeText={setThreshold} keyboardType="numeric" />
            <Field label="Minimum human approvals" value={minHuman} onChangeText={setMinHuman} keyboardType="numeric" />
            <Button
              title="Propose"
              kind="primary"
              disabled={!isCount(threshold) || !isCount(minHuman)}
              onPress={() => {
                const calls: Call[] = [];
                const t = BigInt(threshold.trim());
                const m = BigInt(minHuman.trim());
                if (m < snapshot.minHumanApprovals) calls.push(admin.setMinHumanApprovals(m));
                if (t !== snapshot.threshold) calls.push(admin.changeThreshold(t));
                if (m > snapshot.minHumanApprovals) calls.push(admin.setMinHumanApprovals(m));
                if (calls.length) setPending({ title: "Change threshold", calls });
              }}
            />
          </Card>
        </>
      )}
      <ProposeSheet vault={snapshot.address} calls={pending?.calls ?? null} title={pending?.title ?? ""} onClose={() => setPending(null)} />
    </>
  );
}

export default function Signers() {
  const { address } = useLocalSearchParams<{ address: string }>();
  return <VaultScreen address={address}>{(s) => <SignersBody snapshot={s} />}</VaultScreen>;
}
