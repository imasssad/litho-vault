import { useState } from "react";
import { roleOf, useApp, useAsync, useVault } from "@litho-vault/app-core";
import {
  isAnyAddress,
  AIFailMode,
  AIMode,
  AI_MODE_LABEL,
  NATIVE_ASSET,
  adminCalls,
  displayAccount,
  formatTimestamp,
  parseAmount,
  shortAccount,
  type AgentPermission,
  type Call,
  type VaultSnapshot,
} from "@litho-vault/sdk";
import { AddressInput, AddressText, Badge, Button, Card, Checkbox, Empty, ErrorText, Field, Select, TextInput } from "../components/common";
import { ProposeModal } from "../components/ProposeModal";

function PermissionSummary({ p }: { p: AgentPermission }) {
  const flags = [p.canPropose && "propose", p.canApprove && "approve", p.canExecute && "execute"].filter(Boolean).join(", ") || "nothing";
  return (
    <ul className="plain">
      <li>
        Enabled: {p.enabled ? "yes" : "no"} · may {flags}
      </li>
      <li>
        Needs {p.minHumanCosigners} human co-signer{p.minHumanCosigners === 1 ? "" : "s"}
        {p.requireAIAssessment ? " and an AI assessment" : ""} · {p.maxTxPerDay === 0 ? "no daily count cap" : `at most ${p.maxTxPerDay} per day`}
      </li>
      <li>
        Valid {p.validAfter ? `from ${formatTimestamp(p.validAfter)}` : "now"} {p.validUntil ? `until ${formatTimestamp(p.validUntil)}` : "with no end"}
      </li>
    </ul>
  );
}

export function AgentsAI({ snapshot }: { snapshot: VaultSnapshot }) {
  const { session } = useApp();
  const vault = useVault(snapshot.address);
  const canPropose = roleOf(snapshot, session?.address) === "signer";
  const admin = adminCalls(snapshot.address);
  const [pending, setPending] = useState<{ title: string; calls: Call[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [agent, setAgent] = useState(snapshot.agents[0]?.address ?? "");
  const current = snapshot.agents.find((a) => a.address === agent)?.permission;
  const [perm, setPerm] = useState<AgentPermission>(
    current ?? { enabled: true, canPropose: true, canApprove: true, canExecute: false, requireAIAssessment: false, minHumanCosigners: 1, maxTxPerDay: 10, validAfter: 0n, validUntil: 0n },
  );
  const [checkTarget, setCheckTarget] = useState("");
  const [selector, setSelector] = useState("");
  const [limitAsset, setLimitAsset] = useState("");
  const [limitPerTx, setLimitPerTx] = useState("");
  const [limitPerDay, setLimitPerDay] = useState("");
  // The permissions form always starts from the selected agent's current envelope.
  const selectAgent = (address: string) => {
    setAgent(address);
    const permission = snapshot.agents.find((a) => a.address === address)?.permission;
    if (permission) setPerm(permission);
  };

  const lookup = useAsync(async () => {
    if (!vault || !isAnyAddress(agent)) return null;
    const target = isAnyAddress(checkTarget) ? await vault.agentTargetLevel(agent, checkTarget.trim()) : null;
    const sel = /^0x[0-9a-fA-F]{8}$/.test(selector.trim()) ? await vault.agentSelectorAllowed(agent, selector.trim()) : null;
    const asset = limitAsset.trim() === "" || isAnyAddress(limitAsset) ? await vault.agentAssetLimit(agent, limitAsset.trim() || NATIVE_ASSET) : null;
    return { target, sel, asset };
  }, [vault, agent, checkTarget, selector, limitAsset, snapshot.configEpoch]);

  const [ai, setAi] = useState(snapshot.aiConfig);
  const propose = (title: string, build: () => Call[]) => {
    setError(null);
    try {
      setPending({ title, calls: build() });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="stack">
      <Card title="Agents">
        <p className="field-hint">
          Agents are automated signers inside a permission envelope: allowed contracts, functions and amounts, a daily cap and human co-signers. They can never change the
          vault's settings or their own permissions. Revoking an agent removes its pending approvals and skips the timelock.
        </p>
        {snapshot.agents.length === 0 ? (
          <Empty>No agents. Add an Agent signer on the Signers page.</Empty>
        ) : (
          <ul className="agent-list">
            {snapshot.agents.map((a) => (
              <li key={a.address} className="agent">
                <AddressText address={a.address} /> <Badge tone={a.permission.enabled ? "success" : "danger"}>{a.permission.enabled ? "Enabled" : "Disabled"}</Badge>
                <PermissionSummary p={a.permission} />
                {canPropose && a.permission.enabled && (
                  <Button kind="danger" onClick={() => propose(`Revoke agent ${shortAccount(a.address)}`, () => [admin.revokeAgent(a.address)])}>
                    Revoke now
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      {snapshot.agents.length > 0 && (
        <Card title="Agent envelope">
          <Field label="Agent">
            <Select value={agent} options={snapshot.agents.map((a) => ({ value: a.address, label: displayAccount(a.address) }))} onChange={selectAgent} />
          </Field>
          <h3>Check permissions</h3>
          <div className="grid-3">
            <Field label="Contract">
              <AddressInput value={checkTarget} onChange={setCheckTarget} />
            </Field>
            <Field label="Function selector" hint="4 bytes, e.g. 0xa9059cbb; 0x00000000 = plain transfer">
              <TextInput value={selector} onChange={setSelector} mono />
            </Field>
            <Field label="Asset (empty = LITHO)">
              <AddressInput value={limitAsset} onChange={setLimitAsset} />
            </Field>
          </div>
          {lookup.data && (
            <p>
              {lookup.data.target !== null && (
                <Badge tone={lookup.data.target === 0 ? "muted" : lookup.data.target >= 2 ? "warning" : "success"}>
                  {lookup.data.target === 0
                    ? "Contract not allowed"
                    : lookup.data.target >= 2
                      ? "Allowed with any calldata — limits do not bound it"
                      : "Contract allowed"}
                </Badge>
              )}{" "}
              {lookup.data.sel !== null && <Badge tone={lookup.data.sel ? "success" : "muted"}>{lookup.data.sel ? "Function allowed" : "Function not allowed"}</Badge>}{" "}
              {lookup.data.asset && (
                <span className="muted">
                  Limit per tx {lookup.data.asset.maxPerTx.toString()}, per day {lookup.data.asset.maxPerDay.toString()} (0 = nothing allowed)
                </span>
              )}
            </p>
          )}
          {canPropose && (
            <>
              <div className="actions">
                <Button disabled={!isAnyAddress(checkTarget)} onClick={() => propose("Allow agent contract", () => [admin.setAgentTarget(agent, checkTarget.trim(), 1)])}>
                  Allow contract
                </Button>
                {/* Level 2. Separated from "Allow contract" on purpose: it is the decision that
                    takes the agent's limits out of the picture for this contract. */}
                <Button
                  kind="ghost"
                  disabled={!isAnyAddress(checkTarget)}
                  onClick={() => propose("Allow agent contract with any calldata", () => [admin.setAgentTarget(agent, checkTarget.trim(), 2)])}
                >
                  Allow with any calldata
                </Button>
                <Button disabled={!isAnyAddress(checkTarget)} onClick={() => propose("Remove agent contract", () => [admin.setAgentTarget(agent, checkTarget.trim(), 0)])}>
                  Remove contract
                </Button>
                <Button disabled={!/^0x[0-9a-fA-F]{8}$/.test(selector.trim())} onClick={() => propose("Allow agent function", () => [admin.setAgentSelector(agent, selector.trim(), true)])}>
                  Allow function
                </Button>
                <Button disabled={!/^0x[0-9a-fA-F]{8}$/.test(selector.trim())} onClick={() => propose("Remove agent function", () => [admin.setAgentSelector(agent, selector.trim(), false)])}>
                  Remove function
                </Button>
              </div>
              <div className="grid-2">
                <Field label="Asset limit per transaction">
                  <TextInput value={limitPerTx} onChange={setLimitPerTx} />
                </Field>
                <Field label="Asset limit per day">
                  <TextInput value={limitPerDay} onChange={setLimitPerDay} />
                </Field>
              </div>
              <Button
                onClick={() =>
                  propose("Set agent limits", () => [admin.setAgentAssetLimit(agent, limitAsset.trim() || NATIVE_ASSET, parseAmount(limitPerTx || "0"), parseAmount(limitPerDay || "0"))])
                }
              >
                Propose limits (in 18-decimal units)
              </Button>
              <h3>Permissions</h3>
              <div className="grid-3">
                <Checkbox checked={perm.enabled} onChange={(v) => setPerm({ ...perm, enabled: v })}>
                  Enabled
                </Checkbox>
                <Checkbox checked={perm.canPropose} onChange={(v) => setPerm({ ...perm, canPropose: v })}>
                  May propose
                </Checkbox>
                <Checkbox checked={perm.canApprove} onChange={(v) => setPerm({ ...perm, canApprove: v })}>
                  May approve
                </Checkbox>
                <Checkbox checked={perm.canExecute} onChange={(v) => setPerm({ ...perm, canExecute: v })}>
                  May execute
                </Checkbox>
                <Checkbox checked={perm.requireAIAssessment} onChange={(v) => setPerm({ ...perm, requireAIAssessment: v })}>
                  Needs AI assessment
                </Checkbox>
              </div>
              <div className="grid-2">
                <Field label="Human co-signers required">
                  <input className="input" type="number" min={0} max={255} value={perm.minHumanCosigners} onChange={(e) => setPerm({ ...perm, minHumanCosigners: Number(e.target.value) })} />
                </Field>
                <Field label="Max executions per day (0 = no cap)">
                  <input className="input" type="number" min={0} value={perm.maxTxPerDay} onChange={(e) => setPerm({ ...perm, maxTxPerDay: Number(e.target.value) })} />
                </Field>
              </div>
              <Button kind="primary" onClick={() => propose("Set agent permissions", () => [admin.setAgentPermission(agent, perm)])}>
                Propose permissions
              </Button>
            </>
          )}
        </Card>
      )}

      <Card title="AI Transaction Guard">
        <p>
          Mode: <Badge tone={snapshot.aiConfig.mode === AIMode.OFF ? "muted" : "info"}>{AI_MODE_LABEL[snapshot.aiConfig.mode]}</Badge>{" "}
          {snapshot.aiConfig.mode !== AIMode.OFF && (
            <>
              attester <AddressText address={snapshot.aiConfig.attester} />
            </>
          )}
        </p>
        <p className="field-hint">
          Assessments are signed by the attester, bound to one proposal and expire. AI can only raise the approvals needed (policy guard) or block; it never approves.
        </p>
        {canPropose && (
          <>
            <div className="grid-3">
              <Field label="Mode">
                <Select value={ai.mode} options={[0, 1, 2, 3].map((m) => ({ value: m as AIMode, label: AI_MODE_LABEL[m as AIMode] }))} onChange={(mode) => setAi({ ...ai, mode })} />
              </Field>
              <Field label="When the AI is missing or too risky">
                <Select
                  value={ai.failMode}
                  options={[
                    { value: AIFailMode.FAIL_CLOSED, label: "Block" },
                    { value: AIFailMode.HUMAN_OVERRIDE, label: "Allow if every human approves" },
                  ]}
                  onChange={(failMode) => setAi({ ...ai, failMode })}
                />
              </Field>
              <Field label="Attester">
                <AddressInput value={ai.attester} onChange={(attester) => setAi({ ...ai, attester })} />
              </Field>
              <Field label="Block above risk (0–10000)">
                <input className="input" type="number" value={ai.maxRiskScore} onChange={(e) => setAi({ ...ai, maxRiskScore: Number(e.target.value) })} />
              </Field>
              <Field label="Moderate risk from / approvals">
                <div className="inline">
                  <input className="input" type="number" value={ai.moderateRisk} onChange={(e) => setAi({ ...ai, moderateRisk: Number(e.target.value) })} />
                  <input className="input" type="number" value={ai.moderateThreshold} onChange={(e) => setAi({ ...ai, moderateThreshold: Number(e.target.value) })} />
                </div>
              </Field>
              <Field label="High risk from / approvals">
                <div className="inline">
                  <input className="input" type="number" value={ai.highRisk} onChange={(e) => setAi({ ...ai, highRisk: Number(e.target.value) })} />
                  <input className="input" type="number" value={ai.highThreshold} onChange={(e) => setAi({ ...ai, highThreshold: Number(e.target.value) })} />
                </div>
              </Field>
            </div>
            <Button
              kind="primary"
              disabled={ai.mode !== AIMode.OFF && !isAnyAddress(ai.attester)}
              onClick={() => propose("Change AI guard settings", () => [admin.setAIConfig(ai)])}
            >
              Propose
            </Button>
          </>
        )}
        <ErrorText error={error} />
      </Card>
      {pending && <ProposeModal vault={snapshot.address} snapshot={snapshot} calls={pending.calls} title={pending.title} onClose={() => setPending(null)} />}
    </div>
  );
}
