import { router, useLocalSearchParams } from "expo-router";
import { View } from "react-native";
import { AI_MODE_LABEL, describeFreeze, formatDuration } from "@litho-vault/sdk";
import { Button, Card, T } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";

/**
 * The sections that do not earn a tab of their own.
 *
 * The vault has eight sections and a phone has room for five destinations, so
 * three of them plus History live here. They are the ones a signer visits to
 * CHANGE how the vault behaves rather than to move money — which is also why
 * putting them one tap further away is not a loss: a settings screen reached
 * by accident is worse than one reached deliberately.
 */
export default function More() {
  const { address } = useLocalSearchParams<{ address: string }>();
  return (
    <VaultScreen address={address}>
      {(s) => (
        <>
          <Card title="Sections">
            <View style={{ gap: 7.5 }}>
              <Button title="Policies" onPress={() => router.replace(`/vault/${address}/policies`)} />
              <Button title="Recovery" onPress={() => router.replace(`/vault/${address}/recovery`)} />
              <Button title="Agents & AI" onPress={() => router.replace(`/vault/${address}/agents`)} />
              <Button title="History" onPress={() => router.replace(`/vault/${address}/history`)} />
            </View>
          </Card>
          {/* A summary of what those screens control, so "More" is worth
              opening on its own rather than being a menu of four words. */}
          <Card title="At a glance">
            <T muted>{`Timelock: ${s.defaultDelay > 0n ? `${formatDuration(s.defaultDelay)} default delay` : "no delay"}`}</T>
            <T muted>{`Allow list: ${s.targetAllowlistEnabled ? "on" : "off"}`}</T>
            <T muted>{`AI guard: ${AI_MODE_LABEL[s.aiConfig.mode]}`}</T>
            <T muted>{`Recovery: ${s.recoveryConfig.enabled ? "on" : "off"}`}</T>
            <T muted>{describeFreeze(s.freeze, s.blockTimestamp)}</T>
          </Card>
        </>
      )}
    </VaultScreen>
  );
}
