import { useEffect, useRef, useState } from "react";
import { useApp, useAsync, useTransaction } from "@litho-vault/app-core";
import {
  isAnyAddress,
  parseAddress,
  LithoVault,
  SECURITY_PRESETS,
  SIGNER_TYPE_DESCRIPTION,
  SignerType,
  VaultFactory,
  isHumanSigner,
  presetSetupCalls,
  presetThresholds,
  proposalIdFromReceipt,
  randomSalt,
  validateVaultConfig,
  type PresetId,
  type SignerInfo,
  vaultCreationHold,
} from "@litho-vault/sdk";
import { AddressInput, AddressText, Button, Card, Checkbox, ErrorText, Field, CreationHeldNotice, NotDeployedNotice, Select, TextInput } from "../components/common";
import { navigate, vaultPath } from "../router";

interface Row {
  address: string;
  type: SignerType;
}

const TYPE_OPTIONS = [
  { value: SignerType.KEY, label: "Key (wallet, hardware, HSM, MPC)" },
  { value: SignerType.CONTRACT, label: "Contract (EIP-1271, e.g. another vault)" },
  { value: SignerType.AGENT, label: "Agent (automated, bounded)" },
  { value: SignerType.RECOVERY, label: "Recovery guardian" },
] as const;

export function CreateVault() {
  const { config, factory, session, updateUserData, readProvider } = useApp();
  const [name, setName] = useState("Treasury");
  const [rows, setRows] = useState<Row[]>(() => [{ address: session?.address ?? "", type: SignerType.KEY }, { address: "", type: SignerType.KEY }, { address: "", type: SignerType.KEY }]);
  // The first signer follows the connected account (a reconnect or account switch) until edited.
  const shownAccount = useRef(session?.address ?? "");
  useEffect(() => {
    const previous = shownAccount.current;
    const next = session?.address ?? "";
    shownAccount.current = next;
    if (next && next !== previous) setRows((r) => (r[0] && (r[0].address === previous || r[0].address === "") ? [{ ...r[0], address: next }, ...r.slice(1)] : r));
  }, [session?.address]);
  const [threshold, setThreshold] = useState(2);
  const [minHuman, setMinHuman] = useState(1);
  const [preset, setPreset] = useState<PresetId | "none">("none");
  const [applyPreset, setApplyPreset] = useState(true);
  const [attester, setAttester] = useState("");
  const [salt] = useState(randomSalt);
  const tx = useTransaction();

  const signers: SignerInfo[] = rows
    .filter((r) => isAnyAddress(r.address))
    .map((r) => ({ address: parseAddress(r.address)!, type: r.type }));
  const humans = signers.filter((s) => isHumanSigner(s.type)).length;
  const config_ = { signers, threshold, minHumanApprovals: minHuman, salt };
  const errors = rows.some((r) => r.address.trim() && !isAnyAddress(r.address)) ? ["Fix the invalid addresses"] : validateVaultConfig(config_);

  const predicted = useAsync<string | null>(
    async () => (factory && session?.address && errors.length === 0 ? factory.predictAddress(session.address, config_) : null),
    [factory, session?.address, JSON.stringify(signers), threshold, minHuman, salt, errors.length],
  );

  const selectPreset = (id: PresetId | "none") => {
    setPreset(id);
    if (id !== "none") {
      const t = presetThresholds(SECURITY_PRESETS[id], signers);
      setThreshold(t.threshold);
      setMinHuman(t.minHumanApprovals);
    }
  };

  const presetInfo = preset === "none" ? null : SECURITY_PRESETS[preset];
  const needsAttester = presetInfo && presetInfo.aiMode !== 0;

  const create = async () => {
    if (!factory) return;
    const created = await tx.run("Create vault", (signer) => new VaultFactory(factory.address, readProvider, signer).create(config_), (r) => VaultFactory.createdFromReceipt(r));
    if (!created) return;
    await updateUserData((d) => ({ ...d, vaults: [...d.vaults, { address: created.account, name: name || "Vault", chainId: config.chain.id, addedAt: Date.now() }] }));
    if (presetInfo && applyPreset) {
      // Self-calls for the vault that was actually created, not the address shown while typing.
      const setupCalls = presetSetupCalls(created.account, presetInfo, signers, { aiAttester: isAnyAddress(attester) ? attester : undefined });
      const id = await tx.run(
        `Propose ${presetInfo.name} settings`,
        (signer) => new LithoVault(created.account, { provider: readProvider, signer }).propose(setupCalls),
        (r) => proposalIdFromReceipt(r),
      );
      if (id !== undefined) return navigate(vaultPath(created.account, `/proposals/${id}`));
    }
    navigate(vaultPath(created.account));
  };

  if (!factory) return <NotDeployedNotice />;
  // Checked here rather than on the submit button: the hold is on creating a
  // vault at all, so offering the whole form and refusing at the end would
  // waste the user's time and read as a failure rather than a decision.
  const hold = vaultCreationHold(config.chain.id, config.chain.contracts?.factory);
  if (hold) return <CreationHeldNotice hold={hold} />;

  return (
    <div className="stack">
      <Card title="Create a vault">
        <Field label="Name (only stored on this device)">
          <TextInput value={name} onChange={setName} testId="vault-name" />
        </Field>
        <h3>Signers</h3>
        <p className="field-hint">The threshold counts human signers (Key and Contract). Agents and guardians never approve configuration changes.</p>
        {rows.map((row, i) => (
          <div className="signer-row" key={i}>
            <AddressInput value={row.address} onChange={(v) => setRows((r) => r.map((x, j) => (j === i ? { ...x, address: v } : x)))} testId={`signer-${i}`} />
            <Select
              value={row.type}
              options={TYPE_OPTIONS.map((o) => ({ ...o }))}
              onChange={(v) => setRows((r) => r.map((x, j) => (j === i ? { ...x, type: v as SignerType } : x)))}
              testId={`signer-type-${i}`}
            />
            <Button kind="ghost" onClick={() => setRows((r) => r.filter((_, j) => j !== i))} disabled={rows.length === 1}>
              Remove
            </Button>
            <span className="field-hint">{SIGNER_TYPE_DESCRIPTION[row.type]}</span>
          </div>
        ))}
        <Button onClick={() => setRows((r) => [...r, { address: "", type: SignerType.KEY }])} testId="add-signer-row">
          Add signer
        </Button>
        <h3>Security preset</h3>
        <Select
          value={preset}
          options={[{ value: "none" as const, label: "None (set everything yourself)" }, ...Object.values(SECURITY_PRESETS).map((p) => ({ value: p.id, label: p.name }))]}
          onChange={selectPreset}
          testId="preset"
        />
        {presetInfo && (
          <div className="preset-info">
            <p>{presetInfo.summary}</p>
            <p className="field-hint">Recommended: {presetInfo.recommendedSigners}</p>
            <Checkbox checked={applyPreset} onChange={setApplyPreset}>
              Propose the preset's delays and policies right after the vault is created
            </Checkbox>
            {needsAttester && applyPreset && (
              <Field label="AI assessment attester address" hint="The key or contract of the AI risk service that signs assessments.">
                <AddressInput value={attester} onChange={setAttester} />
              </Field>
            )}
          </div>
        )}
        <div className="grid-2">
          <Field label={`Threshold (1 to ${humans || 1})`}>
            <input className="input" type="number" min={1} max={Math.max(1, humans)} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} data-testid="threshold" />
          </Field>
          <Field label="Minimum human approvals">
            <input className="input" type="number" min={1} max={Math.max(1, threshold)} value={minHuman} onChange={(e) => setMinHuman(Number(e.target.value))} data-testid="min-human" />
          </Field>
        </div>
        {predicted.data && (
          <p>
            Vault address: <AddressText address={predicted.data} full />
          </p>
        )}
        {errors.map((e) => (
          <p key={e} className="field-error">
            {e}
          </p>
        ))}
        <div className="actions">
          <Button kind="primary" onClick={() => void create()} disabled={errors.length > 0 || !session?.address || tx.pending !== null || Boolean(needsAttester && applyPreset && !isAnyAddress(attester))} testId="create-vault">
            {tx.pending ?? "Create vault"}
          </Button>
        </div>
        {!session?.address && <p className="field-hint">Connect a wallet to create a vault.</p>}
        <ErrorText error={tx.error} />
      </Card>
    </div>
  );
}
