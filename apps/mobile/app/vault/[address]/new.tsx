import { keccak256, toUtf8Bytes } from "ethers";
import { useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { buildCalls, draftId, useApp, useDraftReview, type DraftCall } from "@litho-vault/app-core";
import { MAX_CALLS, ZERO_HASH, delayForCalls, parseDuration, type Call, type VaultSnapshot } from "@litho-vault/sdk";
import { ReviewView, useAcknowledgement, usePropose } from "../../../src/components/review";
import { AddressField, Button, Card, Choice, ErrorText, Field, Loading, T } from "../../../src/components/ui";
import { VaultScreen } from "../../../src/components/vault";

type Kind = Exclude<DraftCall["kind"], "prebuilt" | "contract">;
const KINDS: { value: Kind; label: string }[] = [
  { value: "native", label: "LITHO" },
  { value: "token", label: "Token" },
  { value: "nft", label: "NFT" },
  { value: "multi", label: "Multi-token" },
  { value: "raw", label: "Raw call" },
];

/** The tokens this build knows, one tap to fill the token field. */
function KnownTokens({ value, onPick }: { value: string; onPick: (address: string) => void }) {
  const { config } = useApp();
  if (config.knownTokens.length === 0) return null;
  const current = config.knownTokens.find((t) => t.address.toLowerCase() === value.trim().toLowerCase())?.address ?? "";
  return <Choice options={config.knownTokens.map((t) => ({ value: t.address, label: t.symbol }))} value={current} onChange={onPick} />;
}

function blank(kind: Kind): DraftCall {
  const id = draftId();
  if (kind === "native") return { id, kind, to: "", amount: "" };
  if (kind === "token") return { id, kind, token: "", to: "", amount: "" };
  if (kind === "nft") return { id, kind, nft: "", to: "", tokenId: "" };
  if (kind === "multi") return { id, kind, token: "", to: "", tokenId: "", amount: "" };
  return { id, kind: "raw", target: "", data: "0x", value: "" };
}

function Editor({ d, set }: { d: DraftCall; set: (p: Partial<DraftCall>) => void }) {
  switch (d.kind) {
    case "native":
      return (
        <>
          <AddressField label="Recipient" value={d.to} onChangeText={(to) => set({ to })} />
          <Field label="Amount (LITHO)" value={d.amount} onChangeText={(amount) => set({ amount })} keyboardType="decimal-pad" />
        </>
      );
    case "token":
      return (
        <>
          <AddressField label="Token contract" value={d.token} onChangeText={(token) => set({ token })} />
          <KnownTokens value={d.token} onPick={(token) => set({ token })} />
          <AddressField label="Recipient" value={d.to} onChangeText={(to) => set({ to })} />
          <Field label="Amount" value={d.amount} onChangeText={(amount) => set({ amount })} keyboardType="decimal-pad" />
        </>
      );
    case "nft":
      return (
        <>
          <AddressField label="NFT contract" value={d.nft} onChangeText={(nft) => set({ nft })} />
          <AddressField label="Recipient" value={d.to} onChangeText={(to) => set({ to })} />
          <Field label="Token ID" value={d.tokenId} onChangeText={(tokenId) => set({ tokenId })} keyboardType="numeric" />
        </>
      );
    case "multi":
      return (
        <>
          <AddressField label="Token contract" value={d.token} onChangeText={(token) => set({ token })} />
          <AddressField label="Recipient" value={d.to} onChangeText={(to) => set({ to })} />
          <Field label="Token ID" value={d.tokenId} onChangeText={(tokenId) => set({ tokenId })} keyboardType="numeric" />
          <Field label="Amount" value={d.amount} onChangeText={(amount) => set({ amount })} keyboardType="numeric" />
        </>
      );
    case "raw":
      return (
        <>
          <AddressField label="Target" value={d.target} onChangeText={(target) => set({ target })} />
          <Field label="Calldata (hex)" value={d.data} onChangeText={(data) => set({ data })} multiline mono />
          <Field label="LITHO to send (optional)" value={d.value} onChangeText={(value) => set({ value })} keyboardType="decimal-pad" />
        </>
      );
    default:
      return null;
  }
}

function Builder({ snapshot }: { snapshot: VaultSnapshot }) {
  const { registry } = useApp();
  const [drafts, setDrafts] = useState<DraftCall[]>(() => [blank("native")]);
  const [kind, setKind] = useState<Kind>("native");
  const [note, setNote] = useState("");
  const [expiry, setExpiry] = useState("");
  const [calls, setCalls] = useState<Call[] | null>(null);
  const [buildError, setBuildError] = useState<string | null>(null);
  const review = useDraftReview(snapshot.address, calls);
  const ack = useAcknowledgement(review.data);
  const { propose, pending, error } = usePropose(snapshot.address);
  const key = useMemo(() => JSON.stringify(drafts), [drafts]);
  useEffect(() => {
    let alive = true;
    buildCalls(drafts, { vault: snapshot.address, registry }).then(
      (c) => alive && (setCalls(c), setBuildError(null)),
      (e) => alive && (setCalls(null), setBuildError((e as Error).message)),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, registry]);
  let expirySeconds: bigint | null = null;
  let expiryError: string | null = null;
  if (expiry.trim()) {
    try {
      expirySeconds = BigInt(parseDuration(expiry));
    } catch (e) {
      expiryError = (e as Error).message;
    }
  }
  return (
    <>
      <Card title={`Batch (${drafts.length}/${MAX_CALLS})`}>
        <T muted>All calls run together or not at all.</T>
        {drafts.map((d, i) => (
          <View key={d.id} style={{ gap: 5.3, borderTopWidth: i ? 1 : 0, borderColor: "#8884", paddingTop: i ? 8 : 0 }}>
            <T bold>{`#${i + 1} ${KINDS.find((k) => k.value === d.kind)?.label ?? d.kind}`}</T>
            <Editor d={d} set={(p) => setDrafts((list) => list.map((x) => (x.id === d.id ? ({ ...x, ...p } as DraftCall) : x)))} />
            {drafts.length > 1 && <Button title="Remove" onPress={() => setDrafts((list) => list.filter((x) => x.id !== d.id))} />}
          </View>
        ))}
        <Choice options={KINDS} value={kind} onChange={setKind} />
        <Button title="Add to batch" disabled={drafts.length >= MAX_CALLS} onPress={() => setDrafts((l) => [...l, blank(kind)])} />
        <Field label="Note for signers (optional)" value={note} onChangeText={setNote} />
        <Field label="Expires after (optional, e.g. 7d)" value={expiry} onChangeText={setExpiry} />
        <ErrorText error={expiryError} />
        <ErrorText error={buildError} />
      </Card>
      {calls && (
        <Card title="Review before proposing">
          {review.loading && !review.data && <Loading what="Decoding and simulating" />}
          <ErrorText error={review.error} />
          {review.data && <ReviewView review={review.data} />}
          {ack.box}
          <Button
            title={pending ?? "Propose"}
            kind="primary"
            disabled={!review.data || !review.current || !ack.allowed || pending !== null || expiryError !== null}
            onPress={() =>
              void propose(calls, "Propose transaction", {
                metadataHash: note.trim() ? keccak256(toUtf8Bytes(note.trim())) : ZERO_HASH,
                // Counted from when the timelock ends, which self-calls can make longer than the default.
                validUntil: expirySeconds !== null ? snapshot.blockTimestamp + expirySeconds + delayForCalls(snapshot, calls) : 0n,
              })
            }
          />
          <ErrorText error={error} />
        </Card>
      )}
    </>
  );
}

export default function NewTransaction() {
  const { address } = useLocalSearchParams<{ address: string }>();
  return <VaultScreen address={address}>{(s) => <Builder snapshot={s} />}</VaultScreen>;
}
