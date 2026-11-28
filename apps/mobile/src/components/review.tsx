import Ionicons from "@expo/vector-icons/Ionicons";
import { router } from "expo-router";
import { useState } from "react";
import { Modal, View } from "react-native";
import { callsKey, useApp, useDraftReview, useTransaction } from "@litho-vault/app-core";
import { LithoVault, proposalIdFromReceipt, reviewFields, type Call, type TransactionReview } from "@litho-vault/sdk";
import { openWalletApp } from "../wallet";
import { Button, Card, ErrorText, Loading, Screen, T, Toggle, Warnings, useTheme } from "./ui";

/** The 14 review fields (same order and wording as web, extension and desktop). */
export function ReviewView({ review }: { review: TransactionReview }) {
  const t = useTheme();
  const fields = reviewFields(review);
  return (
    <View style={{ gap: 10.1 }} testID="review">
      {review.unknownContractCall && (
        <View style={{ borderWidth: 2, borderColor: t.danger, backgroundColor: t.dangerBg, borderRadius: 12.5, padding: 12.5 }} testID="unknown-call-warning">
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Ionicons name="warning" size={18} color={t.danger} />
            <T bold style={{ color: t.danger }}>
              Unknown contract call
            </T>
          </View>
          <T style={{ color: t.danger }}>{review.warnings.find((w) => w.code === "unknown-contract-call")?.message ?? ""}</T>
        </View>
      )}
      {fields
        .filter((f) => f.key !== "warnings")
        .map((f) => (
          <View key={f.key}>
            <T muted style={{ fontSize: 15 }}>
              {f.label}
            </T>
            <T selectable mono={f.key === "raw" || f.key === "function"}>
              {f.value}
            </T>
          </View>
        ))}
      <T muted style={{ fontSize: 15 }}>
        Policy warnings
      </T>
      {review.warnings.length ? <Warnings warnings={review.warnings.filter((w) => w.code !== "unknown-contract-call")} /> : <T>None</T>}
    </View>
  );
}

/** The acknowledgement covers the exact calls it was given for: when they change, it is asked again. */
export function useAcknowledgement(review: TransactionReview | null | undefined) {
  const [ackFor, setAckFor] = useState<string | null>(null);
  const subject = callsKey(review?.rawCalls);
  const ack = ackFor === subject;
  const required = Boolean(review?.requiresAcknowledgement);
  const box = required ? (
    <Toggle
      label="I have verified the target, function and amounts with the proposer through a separate, trusted channel, and I understand the warnings."
      value={ack}
      onValueChange={(v) => setAckFor(v ? subject : null)}
      testID="acknowledge"
    />
  ) : null;
  return { allowed: !required || ack, box };
}

/** Proposes a batch and opens it. */
export function usePropose(vault: string) {
  const { readProvider } = useApp();
  const tx = useTransaction();
  const propose = async (calls: Call[], label: string, options: { validUntil?: bigint; metadataHash?: string } = {}) => {
    void openWalletApp();
    const id = await tx.run(label, (s) => new LithoVault(vault, { provider: readProvider, signer: s }).propose(calls, options), (r) => proposalIdFromReceipt(r));
    if (id !== undefined) router.push(`/vault/${vault}/proposal/${id}`);
    return id;
  };
  return { ...tx, propose };
}

/** Full-screen review before proposing a configuration change. */
export function ProposeSheet({ vault, calls, title, onClose }: { vault: string; calls: Call[] | null; title: string; onClose: () => void }) {
  const review = useDraftReview(vault, calls);
  const ack = useAcknowledgement(review.data);
  const { propose, pending, error } = usePropose(vault);
  return (
    <Modal visible={calls !== null} animationType="slide" onRequestClose={onClose}>
      <Screen>
        <Card title={title}>
          {review.loading && !review.data && <Loading what="Checking and simulating" />}
          <ErrorText error={review.error} />
          {review.data && <ReviewView review={review.data} />}
          {ack.box}
          <Button
            title={pending ?? "Propose"}
            kind="primary"
            disabled={!review.data || !review.current || !ack.allowed || pending !== null}
            onPress={async () => {
              const id = await propose(calls ?? [], title);
              if (id !== undefined) onClose();
            }}
            testID="confirm-propose"
          />
          <Button title="Cancel" onPress={onClose} />
          <ErrorText error={error} />
        </Card>
      </Screen>
    </Modal>
  );
}
