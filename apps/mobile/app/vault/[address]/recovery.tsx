import { isAddress } from "ethers";
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { durationInput, roleOf, useApp, useRecoveryRequests, useTransaction } from "@litho-vault/app-core";
import { RecoveryGuardClient, SignerType, adminCalls, formatDuration, formatTimestamp, isHumanSigner, parseDuration, recoveryRequestState, type Call, type VaultSnapshot } from "@litho-vault/sdk";
import { ProposeSheet } from "../../../src/components/review";
import { AddressField, AddressText, Badge, Button, Card, Choice, ErrorText, Field, Row, T, Toggle } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";
import { openWalletApp } from "../../../src/wallet";

function RecoveryBody({ snapshot }: { snapshot: VaultSnapshot }) {
  const { session, readProvider } = useApp();
  const role = roleOf(snapshot, session?.address);
  const requests = useRecoveryRequests(snapshot);
  const tx = useTransaction();
  const cfg = snapshot.recoveryConfig;
  const guardians = snapshot.signers.filter((s) => s.type === SignerType.RECOVERY);
  const [pending, setPending] = useState<{ title: string; calls: Call[] } | null>(null);
  const [enabled, setEnabled] = useState(cfg.enabled || guardians.length > 0);
  const [threshold, setThreshold] = useState(String(cfg.threshold || Math.max(1, Math.ceil(guardians.length / 2))));
  // Pre-filled with the current settings, so changing one of them keeps the others.
  const [delay, setDelay] = useState(cfg.enabled ? durationInput(cfg.delay) : "3d");
  const [window_, setWindow] = useState(cfg.enabled ? durationInput(cfg.window) : "7d");
  const [oldSigner, setOldSigner] = useState("");
  const [newSigner, setNewSigner] = useState("");
  const [error, setError] = useState<string | null>(null);
  const guard = (s?: Parameters<RecoveryGuardClient["withSigner"]>[0]) => new RecoveryGuardClient(snapshot.recoveryGuard, readProvider, s);
  const run = (label: string, send: Parameters<typeof tx.run>[1]) => {
    void openWalletApp();
    return tx.run(label, send);
  };
  return (
    <>
      <Card title="Recovery settings" right={<Badge tone={cfg.enabled ? "success" : "muted"}>{cfg.enabled ? "On" : "Off"}</Badge>}>
        {cfg.enabled && <T>{`${cfg.threshold} of ${guardians.length} guardians, ${formatDuration(cfg.delay)} delay, ${formatDuration(cfg.window)} to execute`}</T>}
        <T muted>Guardians can replace a lost Key or Contract signer once a quorum approves and the delay, counted from the request, has passed; they never move funds. Owners can cancel any request.</T>
        {guardians.map((g) => (
          <AddressText key={g.address} address={g.address} />
        ))}
        {role === "signer" && (
          <>
            <Toggle label="Recovery enabled" value={enabled} onValueChange={setEnabled} />
            {enabled && (
              <>
                <Field label="Guardian approvals needed" value={threshold} onChangeText={setThreshold} keyboardType="numeric" />
                <Field label="Delay (1–90 days)" value={delay} onChangeText={setDelay} />
                <Field label="Window to execute (1–90 days)" value={window_} onChangeText={setWindow} />
              </>
            )}
            <Button
              title="Propose"
              kind="primary"
              onPress={() => {
                setError(null);
                try {
                  setPending({
                    title: enabled ? "Configure recovery" : "Turn off recovery",
                    calls: [
                      adminCalls(snapshot.address).configureRecovery(
                        enabled ? { enabled: true, threshold: Number(threshold), delay: BigInt(parseDuration(delay)), window: BigInt(parseDuration(window_)) } : { enabled: false, threshold: 0, delay: 0n, window: 0n },
                      ),
                    ],
                  });
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            />
          </>
        )}
        <ErrorText error={error} />
      </Card>
      {role === "guardian" && cfg.enabled && (
        <Card title="Start a recovery">
          <Choice options={snapshot.signers.filter((s) => isHumanSigner(s.type)).map((s) => ({ value: s.address, label: `${s.address.slice(0, 8)}…` }))} value={oldSigner} onChange={setOldSigner} />
          <AddressField label="New address" value={newSigner} onChangeText={setNewSigner} />
          <Button title="Propose recovery" kind="primary" disabled={!oldSigner || !isAddress(newSigner.trim())} onPress={() => void run("Propose recovery", (s) => guard(s).propose(snapshot.address, oldSigner, newSigner.trim()))} />
        </Card>
      )}
      <Card title="Requests">
        {(requests.data ?? []).length === 0 && <T muted>No recovery requests.</T>}
        {(requests.data ?? []).map((r) => {
          const state = recoveryRequestState(r, snapshot.configEpoch, cfg.threshold, snapshot.blockTimestamp);
          const open = state === "pending" || state === "ready";
          return (
            <View key={r.id.toString()} style={{ gap: 4, paddingVertical: 6 }}>
              <Row>
                <T bold>{`#${r.id}`}</T>
                <Badge tone={state === "ready" ? "success" : state === "pending" ? "warning" : "muted"}>{state}</Badge>
                <T muted>{`${r.approvals}/${cfg.threshold}`}</T>
              </Row>
              <T muted>Replace</T>
              <AddressText address={r.oldSigner} />
              <T muted>with</T>
              <AddressText address={r.newSigner} />
              <T muted>{`${formatTimestamp(r.executeAfter)} – ${formatTimestamp(r.expiresAt)}`}</T>
              <Row>
                {open && role === "guardian" && <Button title="Approve" onPress={() => void run("Approve recovery", (s) => guard(s).approve(snapshot.address, r.id))} />}
                {state === "ready" && session?.address && <Button title="Execute" kind="primary" onPress={() => void run("Execute recovery", (s) => guard(s).execute(snapshot.address, r.id))} />}
                {open && role === "signer" && <Button title="Cancel" kind="danger" onPress={() => setPending({ title: `Cancel recovery #${r.id}`, calls: [adminCalls(snapshot.address).cancelRecovery(r.id)] })} />}
              </Row>
            </View>
          );
        })}
        <ErrorText error={tx.error ?? requests.error} />
      </Card>
      <ProposeSheet vault={snapshot.address} calls={pending?.calls ?? null} title={pending?.title ?? ""} onClose={() => setPending(null)} />
    </>
  );
}

export default function Recovery() {
  const { address } = useLocalSearchParams<{ address: string }>();
  return <VaultScreen address={address}>{(s) => <RecoveryBody snapshot={s} />}</VaultScreen>;
}
