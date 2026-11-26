import { isAddress } from "ethers";
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { roleOf, useApp } from "@litho-vault/app-core";
import { AIFailMode, AIMode, AI_MODE_LABEL, adminCalls, formatTimestamp, type Call, type VaultSnapshot } from "@litho-vault/sdk";
import { ProposeSheet } from "../../../src/components/review";
import { AddressField, AddressText, Badge, Button, Card, Choice, Field, T } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";

function AgentsBody({ snapshot }: { snapshot: VaultSnapshot }) {
  const { session } = useApp();
  const canPropose = roleOf(snapshot, session?.address) === "signer";
  const admin = adminCalls(snapshot.address);
  const [pending, setPending] = useState<{ title: string; calls: Call[] } | null>(null);
  const [ai, setAi] = useState(snapshot.aiConfig);
  return (
    <>
      <Card title="Agents">
        <T muted>Agents act inside a permission envelope and can never change settings or their own permissions. Revoking removes their pending approvals immediately.</T>
        {snapshot.agents.length === 0 && <T muted>No agents.</T>}
        {snapshot.agents.map((a) => {
          const p = a.permission;
          return (
            <View key={a.address} style={{ gap: 5, paddingVertical: 7.5 }}>
              <AddressText address={a.address} />
              <Badge tone={p.enabled ? "success" : "danger"}>{p.enabled ? "Enabled" : "Disabled"}</Badge>
              <T muted>{`May ${[p.canPropose && "propose", p.canApprove && "approve", p.canExecute && "execute"].filter(Boolean).join(", ") || "nothing"}. Needs ${p.minHumanCosigners} human co-signer(s)${p.requireAIAssessment ? " and an AI assessment" : ""}`}</T>
              <T muted>{`${p.maxTxPerDay ? `max ${p.maxTxPerDay} a day` : "no daily cap"}. Valid ${p.validAfter ? `from ${formatTimestamp(p.validAfter)}` : "now"} ${p.validUntil ? `until ${formatTimestamp(p.validUntil)}` : ""}`}</T>
              {canPropose && p.enabled && <Button title="Revoke now" kind="danger" onPress={() => setPending({ title: "Revoke agent", calls: [admin.revokeAgent(a.address)] })} />}
            </View>
          );
        })}
      </Card>
      <Card title="AI Transaction Guard" right={<Badge tone={snapshot.aiConfig.mode ? "info" : "muted"}>{AI_MODE_LABEL[snapshot.aiConfig.mode]}</Badge>}>
        <T muted>Signed, expiring assessments bound to one proposal. AI never approves; it can only raise the approvals needed or block.</T>
        {canPropose && (
          <>
            <Choice options={[0, 1, 2, 3].map((m) => ({ value: m as AIMode, label: AI_MODE_LABEL[m as AIMode] }))} value={ai.mode} onChange={(mode) => setAi({ ...ai, mode })} />
            <Choice
              options={[
                { value: AIFailMode.FAIL_CLOSED as number, label: "Block when missing" },
                { value: AIFailMode.HUMAN_OVERRIDE as number, label: "Unanimous humans override" },
              ]}
              value={ai.failMode}
              onChange={(v) => setAi({ ...ai, failMode: v as AIFailMode })}
            />
            <AddressField label="Attester" value={ai.attester} onChangeText={(attester) => setAi({ ...ai, attester })} />
            <Field label="Block above risk (0-10000)" value={String(ai.maxRiskScore)} onChangeText={(v) => setAi({ ...ai, maxRiskScore: Number(v) || 0 })} keyboardType="numeric" />
            <Field label="Moderate risk from" value={String(ai.moderateRisk)} onChangeText={(v) => setAi({ ...ai, moderateRisk: Number(v) || 0 })} keyboardType="numeric" />
            <Field label="...requires approvals" value={String(ai.moderateThreshold)} onChangeText={(v) => setAi({ ...ai, moderateThreshold: Number(v) || 0 })} keyboardType="numeric" />
            <Field label="High risk from" value={String(ai.highRisk)} onChangeText={(v) => setAi({ ...ai, highRisk: Number(v) || 0 })} keyboardType="numeric" />
            <Field label="...requires approvals" value={String(ai.highThreshold)} onChangeText={(v) => setAi({ ...ai, highThreshold: Number(v) || 0 })} keyboardType="numeric" />
            <Button title="Propose" kind="primary" disabled={ai.mode !== AIMode.OFF && !isAddress(ai.attester)} onPress={() => setPending({ title: "Change AI guard settings", calls: [admin.setAIConfig(ai)] })} />
          </>
        )}
      </Card>
      <ProposeSheet vault={snapshot.address} calls={pending?.calls ?? null} title={pending?.title ?? ""} onClose={() => setPending(null)} />
    </>
  );
}

export default function Agents() {
  const { address } = useLocalSearchParams<{ address: string }>();
  return <VaultScreen address={address}>{(s) => <AgentsBody snapshot={s} />}</VaultScreen>;
}
