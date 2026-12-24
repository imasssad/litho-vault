import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { useApp, useAsync, useTransaction } from "@litho-vault/app-core";
import {
  isAnyAddress,
  parseAddress,
  LithoVault,
  SECURITY_PRESETS,
  SignerType,
  VaultFactory,
  isHumanSigner,
  presetSetupCalls,
  presetThresholds,
  proposalIdFromReceipt,
  randomSalt,
  validateVaultConfig,
  vaultCreationHold,
  type PresetId,
} from "@litho-vault/sdk";
import { AddressField, AddressText, Button, Card, Choice, ErrorText, CreationHeldNotice, Field, NotDeployedNotice, T, Toggle } from "../src/components/ui";
import { AppScreen } from "../src/components/tabbar";
import { openWalletApp } from "../src/wallet";

const TYPES = [
  { value: SignerType.KEY as number, label: "Key" },
  { value: SignerType.CONTRACT as number, label: "Contract" },
  { value: SignerType.AGENT as number, label: "Agent" },
  { value: SignerType.RECOVERY as number, label: "Guardian" },
];

export default function Create() {
  const { factory, session, readProvider, updateUserData, config } = useApp();
  const tx = useTransaction();
  const [name, setName] = useState("Treasury");
  const [rows, setRows] = useState([{ address: session?.address ?? "", type: SignerType.KEY as number }, { address: "", type: SignerType.KEY as number }, { address: "", type: SignerType.KEY as number }]);
  const [threshold, setThreshold] = useState("2");
  const [minHuman, setMinHuman] = useState("1");
  const [preset, setPreset] = useState<PresetId | "none">("none");
  const [applyPreset, setApplyPreset] = useState(true);
  const [attester, setAttester] = useState("");
  const [salt] = useState(randomSalt);
  const signers = rows.filter((r) => isAnyAddress(r.address)).map((r) => ({ address: parseAddress(r.address)!, type: r.type as SignerType }));
  const cfg = { signers, threshold: Number(threshold) || 0, minHumanApprovals: Number(minHuman) || 0, salt };
  const errors = rows.some((r) => r.address.trim() && !isAnyAddress(r.address)) ? ["Fix the invalid addresses"] : validateVaultConfig(cfg);
  const humans = signers.filter((s) => isHumanSigner(s.type)).length;
  const predicted = useAsync(async () => (factory && session?.address && errors.length === 0 ? factory.predictAddress(session.address, cfg) : null), [factory, session?.address, JSON.stringify(cfg), errors.length]);
  const presetInfo = preset === "none" ? null : SECURITY_PRESETS[preset];

  const create = async () => {
    if (!factory) return;
    void openWalletApp();
    const created = await tx.run("Create vault", (s) => new VaultFactory(factory.address, readProvider, s).create(cfg), (r) => VaultFactory.createdFromReceipt(r));
    if (!created) return;
    await updateUserData((d) => ({ ...d, vaults: [...d.vaults, { address: created.account, name: name || "Vault", chainId: config.chain.id, addedAt: Date.now() }] }));
    if (presetInfo && applyPreset) {
      const calls = presetSetupCalls(created.account, presetInfo, signers, { aiAttester: isAnyAddress(attester) ? attester : undefined });
      const id = await tx.run(`Propose ${presetInfo.name} settings`, (s) => new LithoVault(created.account, { provider: readProvider, signer: s }).propose(calls), (r) => proposalIdFromReceipt(r));
      if (id !== undefined) return router.replace(`/vault/${created.account}/proposal/${id}`);
    }
    router.replace(`/vault/${created.account}`);
  };

  if (!factory) return <AppScreen><NotDeployedNotice /></AppScreen>;
  // Before the form, not on the submit button: the hold is on creating a vault
  // at all, so refusing at the end would waste the user's time and read as a
  // failure rather than a decision.
  const hold = vaultCreationHold(config.chain.id, config.chain.contracts?.factory);
  if (hold) return <AppScreen><CreationHeldNotice hold={hold} /></AppScreen>;
  return (
    <AppScreen>
      <Card title="Vault">
        <Field label="Name (only on this device)" value={name} onChangeText={setName} />
      </Card>
      <Card title="Signers">
        <T muted>The threshold counts human signers (Key and Contract). Agents and guardians never approve configuration changes.</T>
        {rows.map((r, i) => (
          <View key={i} style={{ gap: 5 }}>
            <AddressField label={`Signer ${i + 1}`} value={r.address} onChangeText={(v) => setRows((x) => x.map((y, j) => (j === i ? { ...y, address: v } : y)))} />
            <Choice options={TYPES} value={r.type} onChange={(v) => setRows((x) => x.map((y, j) => (j === i ? { ...y, type: v } : y)))} />
            {rows.length > 1 && <Button title="Remove" onPress={() => setRows((x) => x.filter((_, j) => j !== i))} />}
          </View>
        ))}
        <Button title="Add signer" onPress={() => setRows((x) => [...x, { address: "", type: SignerType.KEY }])} />
      </Card>
      <Card title="Security preset">
        <Choice
          options={[{ value: "none" as const, label: "None" }, ...Object.values(SECURITY_PRESETS).map((p) => ({ value: p.id, label: p.name }))]}
          value={preset}
          onChange={(id) => {
            setPreset(id);
            if (id !== "none") {
              const t = presetThresholds(SECURITY_PRESETS[id], signers);
              setThreshold(String(t.threshold));
              setMinHuman(String(t.minHumanApprovals));
            }
          }}
        />
        {presetInfo && (
          <>
            <T>{presetInfo.summary}</T>
            <Toggle label="Propose the preset's delays and policies after creating" value={applyPreset} onValueChange={setApplyPreset} />
            {presetInfo.aiMode !== 0 && applyPreset && <AddressField label="AI attester address" value={attester} onChangeText={setAttester} />}
          </>
        )}
      </Card>
      <Card title="Approvals">
        <Field label={`Threshold (1-${Math.max(1, humans)})`} value={threshold} onChangeText={setThreshold} keyboardType="numeric" />
        <Field label="Minimum human approvals" value={minHuman} onChangeText={setMinHuman} keyboardType="numeric" />
        {predicted.data && (
          <View>
            <T muted>Vault address</T>
            <AddressText address={predicted.data} full />
          </View>
        )}
        {errors.map((e) => (
          <ErrorText key={e} error={e} />
        ))}
        <Button
          title={tx.pending ?? "Create vault"}
          kind="primary"
          disabled={errors.length > 0 || !session?.address || tx.pending !== null || Boolean(presetInfo && presetInfo.aiMode !== 0 && applyPreset && !isAnyAddress(attester))}
          onPress={() => void create()}
        />
        {!session?.address && <T muted>Connect a wallet to create a vault.</T>}
        <ErrorText error={tx.error} />
      </Card>
    </AppScreen>
  );
}
