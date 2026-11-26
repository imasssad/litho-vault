import { useState } from "react";
import { View } from "react-native";
import { roleOf, useApp, useAsync, useTransaction } from "@litho-vault/app-core";
import {
  FreezeGuardClient,
  describeFreeze,
  formatDuration,
  formatTimestamp,
  freezeCalls,
  freezeConfigErrors,
  isHumanSigner,
  parseDuration,
  type Call,
  type VaultSnapshot,
} from "@litho-vault/sdk";
import { ProposeSheet } from "./review";
import { Badge, Button, Card, ErrorText, Field, T, Toggle, useTheme } from "./ui";
import { openWalletApp } from "../wallet";

const short = (seconds: bigint) => formatDuration(seconds).replace(/ days?/, "d").replace(/ hours?/, "h").replace(/ minutes?/, "m");

/** Red banner on every vault screen while the vault is frozen (same text as the web app). */
export function FrozenBanner({ snapshot }: { snapshot: VaultSnapshot }) {
  const t = useTheme();
  if (!snapshot.freeze.frozen) return null;
  return (
    <View testID="frozen-banner" style={{ borderWidth: 1, borderColor: t.danger, backgroundColor: t.dangerBg, borderRadius: 15, padding: 15 }}>
      <T bold style={{ color: t.danger }}>{`Emergency freeze until ${formatTimestamp(snapshot.freeze.frozenUntil)}`}</T>
      <T style={{ fontSize: 16.3 }}>Outgoing transfers and contract calls are blocked. Signers can still change the configuration and can lift the freeze early with an approved proposal.</T>
    </View>
  );
}

/** Emergency freeze (LEP100-15 §74): status, vote, settings and early lifting. */
export function FreezeCard({ snapshot }: { snapshot: VaultSnapshot }) {
  const { session, readProvider } = useApp();
  const tx = useTransaction();
  const role = roleOf(snapshot, session?.address);
  const me = session?.address ?? null;
  const isHuman = !!me && snapshot.signers.some((s) => s.address.toLowerCase() === me.toLowerCase() && isHumanSigner(s.type));
  const { config, frozen, votes, required } = snapshot.freeze;
  const humans = snapshot.signers.filter((s) => isHumanSigner(s.type)).length;
  const calls = freezeCalls(snapshot.address, snapshot.freezeGuard);
  const mine = useAsync(async () => {
    if (!me || !isHuman) return null;
    const guard = new FreezeGuardClient(snapshot.freezeGuard, readProvider);
    const [voted, cooldownUntil] = await Promise.all([guard.hasVoted(snapshot.address, me, snapshot.blockTimestamp), guard.cooldownUntil(snapshot.address, me)]);
    return { voted, cooldownUntil };
  }, [snapshot.address, snapshot.blockNumber, me]);
  const [enabled, setEnabled] = useState(config.enabled);
  const [threshold, setThreshold] = useState(String(config.enabled ? config.threshold : Math.min(2, Math.max(1, humans))));
  const [duration, setDuration] = useState(config.enabled ? short(config.duration) : "2d");
  const [cooldown, setCooldown] = useState(config.enabled ? short(config.cooldown) : "3d");
  const [pending, setPending] = useState<{ title: string; calls: Call[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cooling = mine.data && mine.data.cooldownUntil > snapshot.blockTimestamp ? mine.data.cooldownUntil : null;

  return (
    <Card title="Emergency freeze" right={<Badge tone={frozen ? "danger" : config.enabled ? "success" : "muted"}>{frozen ? "Frozen" : config.enabled ? "Ready" : "Off"}</Badge>}>
      <T>{describeFreeze(snapshot.freeze, snapshot.blockTimestamp)}</T>
      <T muted style={{ fontSize: 16.3 }}>
        If a key may be compromised, signers can freeze the vault at once. While frozen nothing leaves the vault; configuration changes still work. A freeze ends by itself (at most 7 days) or earlier through an approved proposal.
      </T>
      {config.enabled && !frozen && isHuman && (
        <Button
          title={mine.data?.voted ? "You voted to freeze" : votes + 1n >= required ? "Freeze the vault now" : `Vote to freeze (${votes} of ${required})`}
          kind="danger"
          disabled={tx.pending !== null || mine.data?.voted === true || cooling !== null}
          onPress={() => {
            void openWalletApp();
            void tx.run("Vote to freeze", (s) => new FreezeGuardClient(snapshot.freezeGuard, readProvider, s).vote(snapshot.address));
          }}
          testID="freeze-vote"
        />
      )}
      {cooling !== null && <T muted>{`You can vote again after ${formatTimestamp(cooling)} (cooldown).`}</T>}
      {frozen && role === "signer" && <Button title="Propose lifting the freeze" onPress={() => setPending({ title: "Lift the emergency freeze", calls: [calls.lift()] })} />}
      {role === "signer" && (
        <>
          <Toggle label="Signers can freeze this vault" value={enabled} onValueChange={setEnabled} />
          {enabled && (
            <>
              <Field label={`Signers needed to freeze (1-${humans})`} value={threshold} onChangeText={setThreshold} keyboardType="numeric" hint="Each vote counts for 24 hours" />
              <Field label="Freeze lasts (1 hour - 7 days)" value={duration} onChangeText={setDuration} hint="e.g. 2d or 12h" />
              <Field label="Cooldown for the voters (0 - 30 days)" value={cooldown} onChangeText={setCooldown} />
            </>
          )}
          <Button
            title="Propose"
            kind="primary"
            onPress={() => {
              setError(null);
              try {
                const next = enabled
                  ? { enabled: true, threshold: Number(threshold), duration: BigInt(parseDuration(duration)), cooldown: BigInt(parseDuration(cooldown)) }
                  : { enabled: false, threshold: 0, duration: 0n, cooldown: 0n };
                const problems = freezeConfigErrors(next, humans);
                if (problems.length) throw new Error(problems.join("; "));
                setPending({ title: enabled ? "Configure the emergency freeze" : "Turn off the emergency freeze", calls: [calls.configure(next)] });
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          />
        </>
      )}
      {tx.pending && <T muted>{tx.pending}... Confirm in your wallet app.</T>}
      <ErrorText error={error ?? tx.error} />
      <ProposeSheet vault={snapshot.address} calls={pending?.calls ?? null} title={pending?.title ?? ""} onClose={() => setPending(null)} />
    </Card>
  );
}
