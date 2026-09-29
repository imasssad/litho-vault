import * as Clipboard from "expo-clipboard";
import * as Linking from "expo-linking";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Share, View } from "react-native";
import { explainReadiness, roleOf, useApp, useProposalReview, useSigner, useTransaction } from "@litho-vault/app-core";
import {
  LithoVault,
  ProposalState,
  SignerType,
  addSignature,
  adminCalls,
  decodeBundle,
  describeAI,
  describeError,
  emptyBundle,
  encodeBundle,
  mergeBundles,
  parseBundle,
  proposalIdFromReceipt,
  verifyBundle,
  type BundleCheck,
  type SignatureBundle,
  type VaultSnapshot,
} from "@litho-vault/sdk";
import { ReviewView, useAcknowledgement } from "../../../../src/components/review";
import { AddressText, Button, Card, ErrorText, Field, Loading, Row, StateBadge, T, TypeBadge, useTheme } from "../../../../src/components/ui";
import { VaultScreen } from "../../../../src/components/vault";
import { openWalletApp } from "../../../../src/wallet";

function Detail({ snapshot, id, approvalsParam }: { snapshot: VaultSnapshot; id: bigint; approvalsParam?: string }) {
  const { session, readProvider, notify } = useApp();
  const t = useTheme();
  const data = useProposalReview(snapshot.address, id);
  const tx = useTransaction();
  const getSigner = useSigner();
  const review = data.data?.review;
  const details = data.data?.details;
  const ack = useAcknowledgement(review);
  const [bundle, setBundle] = useState<SignatureBundle | null>(null);
  // Verification result tied to the bundle it was computed for (never act on a stale result).
  const [checked, setChecked] = useState<{ bundle: SignatureBundle; result: BundleCheck } | null>(null);
  const check = checked && checked.bundle === bundle ? checked.result : null;
  const [pasted, setPasted] = useState("");
  const [bundleError, setBundleError] = useState<string | null>(null);
  const identity = details
    ? { chainId: snapshot.chainId, vault: snapshot.address, proposalId: id, configEpoch: details.proposal.configEpoch, digest: details.digest }
    : null;

  useEffect(() => {
    if (!identity) return;
    setBundle((b) => b ?? emptyBundle(identity));
    if (approvalsParam) {
      try {
        setBundle((b) => mergeBundles(b ?? emptyBundle(identity), decodeBundle(approvalsParam)));
      } catch (e) {
        setBundleError(describeError(e));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity?.digest, approvalsParam]);

  useEffect(() => {
    if (!bundle || !identity) return;
    const signers = new Set(snapshot.signers.map((s) => s.address.toLowerCase()));
    let alive = true;
    void verifyBundle(readProvider, bundle, identity, (a) => signers.has(a.toLowerCase())).then((result) => alive && setChecked({ bundle, result }));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bundle, identity?.digest]);

  if (data.loading && !data.data) return <Loading what="Reading and simulating" />;
  if (!review || !details || !identity) return <ErrorText error={data.error} />;

  const vaultWith = (s: Parameters<LithoVault["withSigner"]>[0]) => new LithoVault(snapshot.address, { provider: readProvider, signer: s });
  const me = session?.address?.toLowerCase();
  const role = roleOf(snapshot, session?.address);
  const readiness = explainReadiness(details, snapshot.blockTimestamp);
  const open = details.state === ProposalState.PENDING || details.state === ProposalState.QUEUED || details.state === ProposalState.READY;
  const mine = details.approvals.find((a) => a.signer.toLowerCase() === me);
  const isProposer = me === details.proposal.proposer.toLowerCase();
  const pendingValid = (check?.valid ?? []).filter((s) => !details.approvals.find((a) => a.signer === s.signer)?.approved);
  const approvedOnChain = details.approvals.filter((a) => a.approved).length;
  const enoughWithSignatures = check !== null && approvedOnChain + pendingValid.length >= Number(details.status.requiredApprovals);
  const run = (label: string, send: Parameters<typeof tx.run>[1]) => {
    void openWalletApp();
    return tx.run(label, send);
  };
  const link = bundle ? Linking.createURL(`/vault/${snapshot.address}/proposal/${id}`, { queryParams: { approvals: encodeBundle(bundle) } }) : "";

  return (
    <>
      <Card title={`Proposal #${id}`} right={<StateBadge state={details.state} />}>
        <T muted>Proposed by</T>
        <AddressText address={details.proposal.proposer} />
        <View style={{ backgroundColor: readiness.ready ? t.successBg : t.warningBg, borderRadius: 8, padding: 8 }}>
          {readiness.ready ? <T bold>Ready to execute</T> : readiness.reasons.map((r) => <T key={r}>{r}</T>)}
        </View>
      </Card>
      <Card title="Review">
        <ReviewView review={review} />
      </Card>
      <Card title="Approvals">
        {details.approvals
          .filter((a) => a.type !== SignerType.RECOVERY)
          .map((a) => (
            <Row key={a.signer}>
              <AddressText address={a.signer} />
              <TypeBadge type={a.type} />
              <T>{a.approved ? "✔" : "—"}</T>
            </Row>
          ))}
      </Card>
      {open && (
        <Card title="Act">
          {ack.box}
          {mine && !mine.approved && role !== "guardian" && (
            <>
              <Button title="Approve" kind="primary" disabled={!ack.allowed || tx.pending !== null} onPress={() => void run("Approve", (s) => vaultWith(s).approve(id))} />
              <Button
                title="Sign off-chain (no gas)"
                disabled={!ack.allowed}
                onPress={async () => {
                  try {
                    void openWalletApp();
                    const sig = await vaultWith(await getSigner()).signApproval(id);
                    setBundle((b) => addSignature(b ?? emptyBundle(identity), sig));
                    notify({ level: "success", message: "Signed. Share the approvals link with the other signers." });
                  } catch (e) {
                    notify({ level: "error", message: describeError(e) });
                  }
                }}
              />
            </>
          )}
          {mine?.approved && <Button title="Revoke my approval" onPress={() => void run("Revoke", (s) => vaultWith(s).revoke(id))} />}
          {details.state === ProposalState.READY && (role === "signer" || role === "agent") && (
            <Button title="Execute" kind="primary" disabled={!ack.allowed || review.blocked || tx.pending !== null} onPress={() => void run("Execute", (s) => vaultWith(s).execute(id))} />
          )}
          {isProposer && <Button title="Cancel" kind="danger" onPress={() => void run("Cancel", (s) => vaultWith(s).cancel(id))} />}
          {!isProposer && role === "signer" && (
            <Button
              title="Propose cancellation"
              kind="danger"
              onPress={async () => {
                void openWalletApp();
                const newId = await tx.run("Propose cancellation", (s) => vaultWith(s).propose([adminCalls(snapshot.address).cancelProposal(id)]), (r) => proposalIdFromReceipt(r));
                if (newId !== undefined) router.push(`/vault/${snapshot.address}/proposal/${newId}`);
              }}
            />
          )}
          {tx.pending && <T muted>{tx.pending}… Confirm in your wallet app.</T>}
          <ErrorText error={tx.error} />
        </Card>
      )}
      {open && (
        <Card title="Off-chain approvals">
          <T muted>Collect gas-free signatures from signers, then anyone can submit them.</T>
          <View style={{ gap: 4, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: t.border }} testID="device-hashes">
            <T bold>Signing with a Ledger or Trezor? Compare these on the device</T>
            <T muted style={{ fontSize: 12 }}>Domain hash</T>
            <T mono selectable>{details.deviceHashes.domainHash}</T>
            <T muted style={{ fontSize: 12 }}>Message hash</T>
            <T mono selectable>{details.deviceHashes.messageHash}</T>
            <T muted style={{ fontSize: 12 }}>If the device shows different values, reject on the device: you are not signing this proposal.</T>
          </View>
          {check?.valid.map((s) => (
            <Row key={s.signer}>
              <T>✔</T>
              <AddressText address={s.signer} />
            </Row>
          ))}
          {check?.invalid.map((s) => (
            <T key={s.signer} style={{ color: t.danger }}>{`✖ ${s.signer.slice(0, 10)}… ${s.reason}`}</T>
          ))}
          <Field label="Paste approvals (file contents or link)" value={pasted} onChangeText={setPasted} multiline mono />
          <Row>
            <Button
              title="Add"
              disabled={!pasted.trim()}
              onPress={() => {
                setBundleError(null);
                try {
                  const text = pasted.trim();
                  const incoming = text.startsWith("{") ? parseBundle(text) : decodeBundle(text.includes("approvals=") ? decodeURIComponent(text.split("approvals=")[1]!.split("&")[0]!) : text);
                  setBundle((b) => mergeBundles(b ?? emptyBundle(identity), incoming));
                  setPasted("");
                } catch (e) {
                  setBundleError(describeError(e));
                }
              }}
            />
            {bundle && bundle.signatures.length > 0 && (
              <>
                <Button title="Share link" onPress={() => void Share.share({ message: link })} />
                <Button title="Copy link" onPress={() => void Clipboard.setStringAsync(link)} />
              </>
            )}
          </Row>
          <ErrorText error={bundleError} />
          {pendingValid.length > 0 && (
            <>
              <Button title={`Submit ${pendingValid.length} approvals`} onPress={() => void run("Submit approvals", (s) => vaultWith(s).approveWithSignatures(id, pendingValid))} />
              <Button title="Execute with approvals" kind="primary" disabled={!ack.allowed || !enoughWithSignatures} onPress={() => void run("Execute with approvals", (s) => vaultWith(s).executeWithSignatures(id, check!.valid))} />
            </>
          )}
        </Card>
      )}
      {(details.assessment || snapshot.aiConfig.mode !== 0) && (
        <Card title="AI assessment">
          <T>{describeAI(snapshot.aiConfig, details.assessment, snapshot.blockTimestamp)}</T>
          <T muted>AI never approves. It can only raise the approvals needed or block, per the vault's settings.</T>
          {details.assessment && <T mono selectable>{`receipt ${details.assessment.receiptHash}`}</T>}
        </Card>
      )}
    </>
  );
}

export default function ProposalScreen() {
  const { address, id, approvals } = useLocalSearchParams<{ address: string; id: string; approvals?: string }>();
  if (!/^\d+$/.test(id ?? "")) return null;
  return <VaultScreen address={address}>{(s) => <Detail snapshot={s} id={BigInt(id!)} approvalsParam={approvals} />}</VaultScreen>;
}
