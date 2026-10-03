import { isAddress } from "ethers";
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { roleOf, useApp, useAsync, useVault } from "@litho-vault/app-core";
import {
  DELAYABLE_FUNCTIONS,
  NATIVE_ASSET,
  SECURITY_PRESETS,
  adminCalls,
  formatAmount,
  formatDuration,
  parseAmount,
  parseDuration,
  presetSetupCalls,
  type AdminFunction,
  type Call,
  type PresetId,
  type VaultSnapshot,
} from "@litho-vault/sdk";
import { ProposeSheet } from "../../../src/components/review";
import { AddressField, Badge, Button, Card, Choice, ErrorText, Field, Row, T } from "../../../src/components/ui";
import { FreezeCard } from "../../../src/components/freeze";
import { VaultScreen } from "../../../src/components/vault";

function PoliciesBody({ snapshot }: { snapshot: VaultSnapshot }) {
  const { session, registry } = useApp();
  const vault = useVault(snapshot.address);
  const canPropose = roleOf(snapshot, session?.address) === "signer";
  const admin = adminCalls(snapshot.address);
  const [pending, setPending] = useState<{ title: string; calls: Call[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preset, setPreset] = useState<PresetId>("business");
  const [attester, setAttester] = useState("");
  const [delay, setDelay] = useState("");
  const [fn, setFn] = useState<AdminFunction>("replaceSigner");
  const [fnDelay, setFnDelay] = useState("");
  const [asset, setAsset] = useState("");
  const [perTx, setPerTx] = useState("");
  const [perDay, setPerDay] = useState("");
  const [target, setTarget] = useState("");
  const limitTokens = useAsync(async () => {
    const infos = await Promise.all(snapshot.limitedAssets.map((a) => registry.tokenInfo(a.asset).catch(() => null)));
    return new Map(snapshot.limitedAssets.map((a, i) => [a.asset.toLowerCase(), infos[i]?.kind === "erc20" ? infos[i] : null]));
  }, [registry, snapshot.address, snapshot.configEpoch]);
  const status = useAsync(async () => {
    if (!vault || !isAddress(target.trim())) return null;
    const [allowed, denied] = await Promise.all([vault.targetAllowed(target.trim()), vault.targetDenied(target.trim())]);
    return { allowed, denied };
  }, [vault, target, snapshot.configEpoch]);
  const propose = async (title: string, build: () => Call[] | Promise<Call[]>) => {
    setError(null);
    try {
      setPending({ title, calls: await build() });
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <>
      <Card title="Security preset">
        <Choice options={Object.values(SECURITY_PRESETS).map((p) => ({ value: p.id, label: p.name }))} value={preset} onChange={setPreset} />
        <T>{SECURITY_PRESETS[preset].summary}</T>
        {SECURITY_PRESETS[preset].aiMode !== 0 && <AddressField label="AI attester" value={attester} onChangeText={setAttester} />}
        {canPropose && (
          <Button
            title="Propose preset"
            kind="primary"
            onPress={() => propose(`Apply ${SECURITY_PRESETS[preset].name}`, () => presetSetupCalls(snapshot.address, SECURITY_PRESETS[preset], snapshot.signers, { aiAttester: attester.trim() || undefined }))}
          />
        )}
      </Card>
      <Card title="Timelock">
        <T>{`Every proposal: ${formatDuration(snapshot.defaultDelay)}`}</T>
        {DELAYABLE_FUNCTIONS.filter((f) => (snapshot.selfCallDelays[f] ?? 0n) > 0n).map((f) => (
          <T key={f} muted>{`${f}: ${formatDuration(snapshot.selfCallDelays[f] ?? 0n)}`}</T>
        ))}
        <T muted>Cancelling and revoking never wait for the timelock.</T>
        {canPropose && (
          <>
            <Field label="Default delay (e.g. 1h, 2d, 0)" value={delay} onChangeText={setDelay} />
            <Button title="Propose default delay" disabled={!delay.trim()} onPress={() => propose("Change default timelock", () => [admin.setDefaultDelay(parseDuration(delay))])} />
            <Choice options={DELAYABLE_FUNCTIONS.map((f) => ({ value: f, label: f }))} value={fn} onChange={setFn} />
            <Field label={`Delay for ${fn}`} value={fnDelay} onChangeText={setFnDelay} />
            <Button title="Propose" disabled={!fnDelay.trim()} onPress={() => propose(`Change timelock for ${fn}`, () => [admin.setSelfCallDelay(fn, parseDuration(fnDelay))])} />
          </>
        )}
      </Card>
      <Card title="Spending limits">
        <T>{`LITHO: per tx ${snapshot.nativeLimit.maxPerTx ? formatAmount(snapshot.nativeLimit.maxPerTx) : "no limit"}, per day ${snapshot.nativeLimit.maxPerDay ? formatAmount(snapshot.nativeLimit.maxPerDay) : "no limit"}`}</T>
        {snapshot.limitedAssets.map((a) => {
          const token = limitTokens.data?.get(a.asset.toLowerCase());
          const show = (value: bigint) => (!value ? "no limit" : token ? `${formatAmount(value, token.decimals)} ${token.symbol}` : `${value} base units`);
          return <T key={a.asset} muted mono>{`${a.asset.slice(0, 10)}… per tx ${show(a.limit.maxPerTx)}, per day ${show(a.limit.maxPerDay)}`}</T>;
        })}
        {canPropose && (
          <>
            <AddressField label="Token (empty for LITHO)" value={asset} onChangeText={setAsset} />
            <Field label="Per transaction (0 = none)" value={perTx} onChangeText={setPerTx} keyboardType="decimal-pad" />
            <Field label="Per day (0 = none)" value={perDay} onChangeText={setPerDay} keyboardType="decimal-pad" />
            <Button
              title="Propose limit"
              onPress={() =>
                void propose("Set spending limit", async () => {
                  const a = asset.trim() || NATIVE_ASSET;
                  if (a !== NATIVE_ASSET && !isAddress(a)) throw new Error("Enter a token address or leave empty for LITHO");
                  // Amounts are entered in whole tokens, so the token's own decimals must be known.
                  const info = a === NATIVE_ASSET ? null : await registry.tokenInfo(a);
                  if (a !== NATIVE_ASSET && (!info || info.kind !== "erc20")) throw new Error("This address is not an LEP100/ERC-20 token");
                  const decimals = info?.decimals ?? 18;
                  return [admin.setAssetLimit(a, parseAmount(perTx || "0", decimals), parseAmount(perDay || "0", decimals))];
                })
              }
            />
          </>
        )}
      </Card>
      <Card title="Allowed and blocked contracts" right={<Badge tone={snapshot.targetAllowlistEnabled ? "success" : "muted"}>{snapshot.targetAllowlistEnabled ? "Allow list on" : "Allow list off"}</Badge>}>
        <AddressField label="Contract" value={target} onChangeText={setTarget} />
        {status.data && <T>{`${status.data.denied ? "Blocked · " : ""}${status.data.allowed ? "Allowed" : "Not on allow list"}`}</T>}
        {canPropose && (
          <Row>
            <Button title="Allow" disabled={!isAddress(target.trim())} onPress={() => propose("Allow contract", () => [admin.setTargetAllowed(target.trim(), true)])} />
            <Button title="Block" kind="danger" disabled={!isAddress(target.trim())} onPress={() => propose("Block contract", () => [admin.setTargetDenied(target.trim(), true)])} />
            <Button title="Unblock" disabled={!isAddress(target.trim())} onPress={() => propose("Unblock contract", () => [admin.setTargetDenied(target.trim(), false)])} />
            <Button title={snapshot.targetAllowlistEnabled ? "Turn off list" : "Turn on list"} onPress={() => propose("Toggle allow list", () => [admin.setTargetAllowlistEnabled(!snapshot.targetAllowlistEnabled)])} />
          </Row>
        )}
      </Card>
      <FreezeCard snapshot={snapshot} />
      <ErrorText error={error} />
      <ProposeSheet vault={snapshot.address} calls={pending?.calls ?? null} title={pending?.title ?? ""} onClose={() => setPending(null)} />
    </>
  );
}

export default function Policies() {
  const { address } = useLocalSearchParams<{ address: string }>();
  return <VaultScreen address={address}>{(s) => <PoliciesBody snapshot={s} />}</VaultScreen>;
}
