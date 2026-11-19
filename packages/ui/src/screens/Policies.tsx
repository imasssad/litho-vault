import { useState } from "react";
import { roleOf, useApp, useAsync, useVault } from "@litho-vault/app-core";
import {
  isAnyAddress,
  DELAYABLE_FUNCTIONS,
  NATIVE_ASSET,
  SECURITY_PRESETS,
  adminCalls,
  formatDuration,
  parseAmount,
  parseDuration,
  presetSetupCalls,
  type AdminFunction,
  type Call,
  type PresetId,
  type VaultSnapshot,
} from "@litho-vault/sdk";
import { AddressInput, Amount, AssetLabel, Badge, Button, Card, ErrorText, Field, Select, TextInput } from "../components/common";
import { ProposeModal } from "../components/ProposeModal";
import { FreezeCard } from "./Freeze";

export function Policies({ snapshot }: { snapshot: VaultSnapshot }) {
  const { session, registry } = useApp();
  const canPropose = roleOf(snapshot, session?.address) === "signer";
  const admin = adminCalls(snapshot.address);
  const [pending, setPending] = useState<{ title: string; calls: Call[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const propose = async (title: string, build: () => Call[] | Promise<Call[]>) => {
    setError(null);
    try {
      setPending({ title, calls: await build() });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // Timelock
  const [defaultDelay, setDefaultDelay] = useState("");
  const [fnDelayFn, setFnDelayFn] = useState<AdminFunction>("replaceSigner");
  const [fnDelay, setFnDelay] = useState("");

  // Limits
  const [limitAsset, setLimitAsset] = useState("");
  const [perTx, setPerTx] = useState("");
  const [perDay, setPerDay] = useState("");

  const limitTokens = useAsync(async () => {
    const infos = await Promise.all(snapshot.limitedAssets.map((a) => registry.tokenInfo(a.asset).catch(() => null)));
    return new Map(snapshot.limitedAssets.map((a, i) => [a.asset.toLowerCase(), infos[i]?.kind === "erc20" ? infos[i] : null]));
  }, [registry, snapshot.address, snapshot.configEpoch]);

  // Targets
  const [target, setTarget] = useState("");
  const vault = useVault(snapshot.address);
  const targetStatus = useAsync(async () => {
    if (!vault || !isAnyAddress(target)) return null;
    const [allowed, denied] = await Promise.all([vault.targetAllowed(target.trim()), vault.targetDenied(target.trim())]);
    return { allowed, denied };
  }, [vault, target, snapshot.configEpoch]);

  // Presets
  const [preset, setPreset] = useState<PresetId>("business");
  const [attester, setAttester] = useState(snapshot.aiConfig.attester === "0x0000000000000000000000000000000000000000" ? "" : snapshot.aiConfig.attester);

  return (
    <div className="stack">
      <Card title="Security preset">
        <p className="field-hint">Apply a ready-made set of delays and policies in one proposal. You can change any setting afterwards.</p>
        <div className="grid-2">
          <Field label="Preset">
            <Select value={preset} options={Object.values(SECURITY_PRESETS).map((p) => ({ value: p.id, label: p.name }))} onChange={setPreset} testId="policy-preset" />
          </Field>
          {SECURITY_PRESETS[preset].aiMode !== 0 && (
            <Field label="AI attester address">
              <AddressInput value={attester} onChange={setAttester} />
            </Field>
          )}
        </div>
        <p>{SECURITY_PRESETS[preset].summary}</p>
        <Button
          kind="primary"
          disabled={!canPropose}
          onClick={() => propose(`Apply ${SECURITY_PRESETS[preset].name} preset`, () => presetSetupCalls(snapshot.address, SECURITY_PRESETS[preset], snapshot.signers, { aiAttester: attester.trim() || undefined }))}
          testId="apply-preset"
        >
          Propose preset
        </Button>
      </Card>

      <Card title="Timelock">
        <table className="data-table">
          <tbody>
            <tr>
              <td>Every proposal</td>
              <td data-testid="default-delay">{formatDuration(snapshot.defaultDelay)}</td>
            </tr>
            {DELAYABLE_FUNCTIONS.filter((f) => (snapshot.selfCallDelays[f] ?? 0n) > 0n).map((f) => (
              <tr key={f}>
                <td className="mono">{f}</td>
                <td>{formatDuration(snapshot.selfCallDelays[f] ?? 0n)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="field-hint">Cancelling a proposal or a recovery request and revoking an agent never wait for the timelock.</p>
        {canPropose && (
          <div className="grid-2">
            <div>
              <Field label="Default delay" hint="e.g. 1h, 2d, 0">
                <TextInput value={defaultDelay} onChange={setDefaultDelay} testId="default-delay-input" />
              </Field>
              <Button onClick={() => propose("Change default timelock", () => [admin.setDefaultDelay(parseDuration(defaultDelay))])} disabled={!defaultDelay.trim()} testId="propose-default-delay">
                Propose
              </Button>
            </div>
            <div>
              <Field label="Delay for a configuration change">
                <Select value={fnDelayFn} options={DELAYABLE_FUNCTIONS.map((f) => ({ value: f, label: f }))} onChange={setFnDelayFn} />
              </Field>
              <Field label="Delay">
                <TextInput value={fnDelay} onChange={setFnDelay} />
              </Field>
              <Button onClick={() => propose(`Change timelock for ${fnDelayFn}`, () => [admin.setSelfCallDelay(fnDelayFn, parseDuration(fnDelay))])} disabled={!fnDelay.trim()}>
                Propose
              </Button>
            </div>
          </div>
        )}
      </Card>

      <Card title="Spending limits">
        <table className="data-table">
          <thead>
            <tr>
              <th>Asset</th>
              <th>Per transaction</th>
              <th>Per day</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <AssetLabel symbol="LITHO" />
              </td>
              <td>{snapshot.nativeLimit.maxPerTx ? <Amount value={snapshot.nativeLimit.maxPerTx} /> : "No limit"}</td>
              <td>{snapshot.nativeLimit.maxPerDay ? <Amount value={snapshot.nativeLimit.maxPerDay} /> : "No limit"}</td>
            </tr>
            {snapshot.limitedAssets.map((a) => {
              const token = limitTokens.data?.get(a.asset.toLowerCase());
              const show = (value: bigint) =>
                !value ? "No limit" : token ? <Amount value={value} decimals={token.decimals} symbol={token.symbol} /> : <span className="mono">{value.toString()} base units</span>;
              return (
                <tr key={a.asset}>
                  <td>
                    <AssetLabel asset={a.asset} symbol={token?.symbol} />
                  </td>
                  <td>{show(a.limit.maxPerTx)}</td>
                  <td>{show(a.limit.maxPerDay)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="field-hint">
          Limits apply to every proposal, including swaps and bridges: the vault measures token balances before and after each batch. Because the measurement has to
          fail closed, a limited token whose <code>balanceOf</code> stops answering blocks <em>every</em> outgoing payment until its limit is removed — and removing it
          waits out the delay set for <code>setAssetLimit</code>, up to 14 days on the High Security preset. Only limit tokens you are willing to be stopped by.
        </p>
        {canPropose && (
          <>
            <div className="grid-3">
              <Field label="Token (empty for LITHO)">
                <AddressInput value={limitAsset} onChange={setLimitAsset} />
              </Field>
              <Field label="Per transaction (0 = none)">
                <TextInput value={perTx} onChange={setPerTx} placeholder="0" testId="limit-per-tx" />
              </Field>
              <Field label="Per day (0 = none)">
                <TextInput value={perDay} onChange={setPerDay} placeholder="0" testId="limit-per-day" />
              </Field>
            </div>
            <Button
              onClick={() =>
                void propose("Set spending limit", async () => {
                  const asset = limitAsset.trim() || NATIVE_ASSET;
                  if (asset !== NATIVE_ASSET && !isAnyAddress(asset)) throw new Error("Enter a token address or leave it empty for LITHO");
                  // Amounts are entered in whole tokens, so the token's own decimals must be known.
                  const info = asset === NATIVE_ASSET ? null : await registry.tokenInfo(asset);
                  if (asset !== NATIVE_ASSET && (!info || info.kind !== "erc20")) throw new Error("This address is not an LEP100/ERC-20 token");
                  const decimals = info?.decimals ?? 18;
                  return [admin.setAssetLimit(asset, parseAmount(perTx || "0", decimals), parseAmount(perDay || "0", decimals))];
                })
              }
              testId="propose-limit"
            >
              Propose
            </Button>
          </>
        )}
      </Card>

      <Card title="Allowed and blocked contracts">
        <p>
          Allow list: <Badge tone={snapshot.targetAllowlistEnabled ? "success" : "muted"}>{snapshot.targetAllowlistEnabled ? "On — only listed contracts can be called" : "Off"}</Badge>
        </p>
        <Field label="Check or change a contract">
          <AddressInput value={target} onChange={setTarget} />
        </Field>
        {targetStatus.data && (
          <p>
            {targetStatus.data.denied ? <Badge tone="danger">Blocked</Badge> : null} {targetStatus.data.allowed ? <Badge tone="success">Allowed</Badge> : <Badge>Not on allow list</Badge>}
          </p>
        )}
        {canPropose && (
          <div className="actions">
            <Button disabled={!isAnyAddress(target)} onClick={() => propose("Allow contract", () => [admin.setTargetAllowed(target.trim(), true)])}>
              Allow
            </Button>
            <Button disabled={!isAnyAddress(target)} onClick={() => propose("Remove from allow list", () => [admin.setTargetAllowed(target.trim(), false)])}>
              Un-allow
            </Button>
            <Button kind="danger" disabled={!isAnyAddress(target)} onClick={() => propose("Block contract", () => [admin.setTargetDenied(target.trim(), true)])}>
              Block
            </Button>
            <Button disabled={!isAnyAddress(target)} onClick={() => propose("Unblock contract", () => [admin.setTargetDenied(target.trim(), false)])}>
              Unblock
            </Button>
            <Button onClick={() => propose(snapshot.targetAllowlistEnabled ? "Turn off allow list" : "Turn on allow list", () => [admin.setTargetAllowlistEnabled(!snapshot.targetAllowlistEnabled)])}>
              {snapshot.targetAllowlistEnabled ? "Turn off allow list" : "Turn on allow list"}
            </Button>
          </div>
        )}
      </Card>
      <ErrorText error={error} />
      <FreezeCard snapshot={snapshot} />
      {pending && <ProposeModal vault={snapshot.address} snapshot={snapshot} calls={pending.calls} title={pending.title} onClose={() => setPending(null)} />}
    </div>
  );
}
