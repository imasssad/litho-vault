import { keccak256, toUtf8Bytes } from "ethers";
import { useEffect, useMemo, useState } from "react";
import { buildCalls, draftId, parseAbi, parseCallBatch, roleOf, useApp, useDraftReview, type DraftCall } from "@litho-vault/app-core";
import { MAX_CALLS, ZERO_HASH, delayForCalls, parseDuration, shortAccount, type Call, type VaultSnapshot } from "@litho-vault/sdk";
import { AddressInput, Button, Card, ErrorText, Field, Loading, Select, TextInput } from "../components/common";
import { usePropose } from "../components/ProposeModal";
import { ReviewPanel, useAcknowledgement } from "../components/ReviewPanel";

const KINDS: { value: Exclude<DraftCall["kind"], "prebuilt">; label: string }[] = [
  { value: "native", label: "Send LITHO" },
  { value: "token", label: "Send LEP100 token" },
  { value: "lithic", label: "Send Lithic token (LAX and other LithoVM tokens)" },
  { value: "nft", label: "Send NFT (ERC-721)" },
  { value: "multi", label: "Send multi-token (ERC-1155)" },
  { value: "contract", label: "Contract call (ABI)" },
  { value: "raw", label: "Raw calldata" },
];

function blank(kind: Exclude<DraftCall["kind"], "prebuilt">): DraftCall {
  const id = draftId();
  switch (kind) {
    case "native":
      return { id, kind, to: "", amount: "" };
    case "token":
    case "lithic":
      return { id, kind, token: "", to: "", amount: "" };
    case "nft":
      return { id, kind, nft: "", to: "", tokenId: "" };
    case "multi":
      return { id, kind, token: "", to: "", tokenId: "", amount: "" };
    case "contract":
      return { id, kind, target: "", abi: "", fn: "", args: [], value: "" };
    case "raw":
      return { id, kind, target: "", data: "0x", value: "" };
  }
}

function DraftEditor({ draft, onChange }: { draft: DraftCall; onChange: (d: DraftCall) => void }) {
  const { userAbis } = useApp();
  const set = (patch: Partial<DraftCall>) => onChange({ ...draft, ...patch } as DraftCall);
  switch (draft.kind) {
    case "native":
      return (
        <div className="grid-2">
          <Field label="Recipient">
            <AddressInput value={draft.to} onChange={(to) => set({ to })} testId="draft-to" />
          </Field>
          <Field label="Amount (LITHO)">
            <TextInput value={draft.amount} onChange={(amount) => set({ amount })} placeholder="1.5" testId="draft-amount" />
          </Field>
        </div>
      );
    case "token":
      return (
        <div className="grid-3">
          <Field label="Token contract">
            <AddressInput value={draft.token} onChange={(token) => set({ token })} testId="draft-token" picks="tokens" />
          </Field>
          <Field label="Recipient">
            <AddressInput value={draft.to} onChange={(to) => set({ to })} testId="draft-to" />
          </Field>
          <Field label="Amount (token units)">
            <TextInput value={draft.amount} onChange={(amount) => set({ amount })} placeholder="100" testId="draft-amount" />
          </Field>
        </div>
      );
    case "lithic":
      return (
        <div className="stack-tight">
          <div className="grid-3">
            <Field label="Lithic token contract">
              <AddressInput value={draft.token} onChange={(token) => set({ token })} testId="draft-lithic-token" />
            </Field>
            <Field label="Recipient">
              <AddressInput value={draft.to} onChange={(to) => set({ to })} testId="draft-to" />
            </Field>
            <Field label="Amount (token units)">
              <TextInput value={draft.amount} onChange={(amount) => set({ amount })} placeholder="25" testId="draft-amount" />
            </Field>
          </div>
          {/* Said here, before the batch is built, because it is a property of Lithic itself and
              no setting on this vault changes it. The review panel repeats it per call. */}
          <p className="field-hint">
            A Lithic token lives in the LithoVM runtime, so this call goes to the gateway rather than to the token.
            This vault's asset limits and any agent's spending caps <strong>cannot</strong> measure it: the transfer is bounded by
            the signer quorum, the timelock and the emergency freeze, and by nothing else.
          </p>
        </div>
      );
    case "nft":
      return (
        <div className="grid-3">
          <Field label="NFT contract">
            <AddressInput value={draft.nft} onChange={(nft) => set({ nft })} />
          </Field>
          <Field label="Recipient">
            <AddressInput value={draft.to} onChange={(to) => set({ to })} />
          </Field>
          <Field label="Token ID">
            <TextInput value={draft.tokenId} onChange={(tokenId) => set({ tokenId })} />
          </Field>
        </div>
      );
    case "multi":
      return (
        <div className="grid-2">
          <Field label="Token contract">
            <AddressInput value={draft.token} onChange={(token) => set({ token })} />
          </Field>
          <Field label="Recipient">
            <AddressInput value={draft.to} onChange={(to) => set({ to })} />
          </Field>
          <Field label="Token ID">
            <TextInput value={draft.tokenId} onChange={(tokenId) => set({ tokenId })} />
          </Field>
          <Field label="Amount">
            <TextInput value={draft.amount} onChange={(amount) => set({ amount })} />
          </Field>
        </div>
      );
    case "contract": {
      const fns: { sig: string; inputs: { name: string; type: string }[] }[] = [];
      try {
        parseAbi(draft.abi).forEachFunction((fn) => {
          if (!fn.constant) fns.push({ sig: fn.format("sighash"), inputs: fn.inputs.map((i) => ({ name: i.name, type: i.type })) });
        });
      } catch {
        // not a valid ABI yet
      }
      const fn = fns.find((f) => f.sig === draft.fn);
      const saved = (target: string) => userAbis.get(target.trim().toLowerCase())?.formatJson() ?? "";
      return (
        <div className="stack-tight">
          <Field label="Contract">
            <AddressInput value={draft.target} onChange={(target) => set({ target, abi: draft.abi || saved(target) })} />
          </Field>
          <Field label="ABI" hint="JSON ABI or lines like: function deposit(uint256 amount). ABIs saved in Settings are filled in automatically.">
            <TextInput value={draft.abi} onChange={(abi) => set({ abi, fn: "", args: [] })} multiline mono />
          </Field>
          {fns.length > 0 && (
            <Field label="Function">
              <Select value={draft.fn} options={[{ value: "", label: "Choose…" }, ...fns.map((f) => ({ value: f.sig, label: f.sig }))]} onChange={(v) => set({ fn: v, args: [] })} />
            </Field>
          )}
          {fn?.inputs.map((input, i) => (
            <Field key={i} label={`${input.name || `arg${i}`} (${input.type})`} hint={input.type.endsWith("]") || input.type.startsWith("tuple") ? "JSON" : undefined}>
              <TextInput
                value={draft.args[i] ?? ""}
                onChange={(v) => {
                  const args = [...draft.args];
                  args[i] = v;
                  set({ args });
                }}
                mono
              />
            </Field>
          ))}
          <Field label="LITHO to send with the call (optional)">
            <TextInput value={draft.value} onChange={(value) => set({ value })} placeholder="0" />
          </Field>
        </div>
      );
    }
    case "raw":
      return (
        <div className="stack-tight">
          <Field label="Target">
            <AddressInput value={draft.target} onChange={(target) => set({ target })} testId="draft-target" />
          </Field>
          <Field label="Calldata (hex)">
            <TextInput value={draft.data} onChange={(data) => set({ data })} mono multiline testId="draft-data" />
          </Field>
          <Field label="LITHO to send (optional)">
            <TextInput value={draft.value} onChange={(value) => set({ value })} placeholder="0" />
          </Field>
        </div>
      );
    case "prebuilt":
      return <p>{draft.summary}</p>;
  }
}

export function NewTransaction({ snapshot }: { snapshot: VaultSnapshot }) {
  const { registry, session } = useApp();
  // Building and reviewing a batch is useful read-only (a watcher can prepare one for a real
  // signer to paste into "Load a prepared batch"); only sending it to the chain needs a signer —
  // otherwise it reverts on-chain as NotAuthorized, shown as a raw, confusing toast.
  const role = roleOf(snapshot, session?.address);
  const canPropose = role === "signer" || role === "agent";
  const [drafts, setDrafts] = useState<DraftCall[]>(() => [blank("native")]);
  const [addKind, setAddKind] = useState<Exclude<DraftCall["kind"], "prebuilt">>("native");
  const [note, setNote] = useState("");
  const [batchText, setBatchText] = useState("");
  const [batchError, setBatchError] = useState<string | null>(null);
  const [expiry, setExpiry] = useState("");
  const [calls, setCalls] = useState<Call[] | null>(null);
  const [buildError, setBuildError] = useState<string | null>(null);
  const review = useDraftReview(snapshot.address, calls);
  const ack = useAcknowledgement(review.data);
  const { propose, pending, error } = usePropose(snapshot.address);

  // Prepared calls carry bigint values, which JSON.stringify cannot serialize on its own.
  const key = useMemo(() => JSON.stringify(drafts, (_, v) => (typeof v === "bigint" ? v.toString() : v)), [drafts]);
  useEffect(() => {
    let alive = true;
    buildCalls(drafts, { vault: snapshot.address, registry }).then(
      (c) => {
        if (!alive) return;
        setCalls(c);
        setBuildError(null);
      },
      (e) => {
        if (!alive) return;
        setCalls(null);
        setBuildError((e as Error).message);
      },
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, snapshot.address, registry]);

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
    <div className="stack">
      <Card title="Build a transaction" actions={<span className="muted">{drafts.length} / {MAX_CALLS} calls, executed together or not at all</span>}>
        {drafts.map((d, i) => (
          <div key={d.id} className="draft" data-testid="draft">
            <header className="draft-header">
              <strong>
                #{i + 1} {KINDS.find((k) => k.value === d.kind)?.label ?? "Prepared call"}
              </strong>
              <Button kind="ghost" onClick={() => setDrafts((list) => list.filter((x) => x.id !== d.id))} disabled={drafts.length === 1}>
                Remove
              </Button>
            </header>
            <DraftEditor draft={d} onChange={(nd) => setDrafts((list) => list.map((x) => (x.id === d.id ? nd : x)))} />
          </div>
        ))}
        <details className="batch-import">
          <summary>Load a prepared batch (JSON)</summary>
          <p className="field-hint">For a batch written by a tool, such as a migration step. It replaces the calls above and is reviewed like any other.</p>
          <textarea className="input mono" rows={4} value={batchText} onChange={(e) => setBatchText(e.target.value)} data-testid="batch-json" />
          <Button
            onClick={() => {
              try {
                const loaded = parseCallBatch(batchText, snapshot.address);
                setDrafts(loaded.drafts);
                if (loaded.title && !note) setNote(loaded.title);
                setBatchError(null);
                setBatchText("");
              } catch (e) {
                setBatchError((e as Error).message);
              }
            }}
            disabled={!batchText.trim()}
            testId="batch-load"
          >
            Load batch
          </Button>
          <ErrorText error={batchError} />
        </details>
        <div className="actions">
          <Select value={addKind} options={KINDS} onChange={setAddKind} testId="add-kind" />
          <Button onClick={() => setDrafts((list) => [...list, blank(addKind)])} disabled={drafts.length >= MAX_CALLS} testId="add-call">
            Add to batch
          </Button>
        </div>
        <div className="grid-2">
          <Field label="Note for signers (optional)" hint="Its hash is stored with the proposal; the text stays off-chain.">
            <TextInput value={note} onChange={setNote} />
          </Field>
          <Field label="Expires after (optional)" hint="e.g. 7d; after this the proposal can no longer run" error={expiryError}>
            <TextInput value={expiry} onChange={setExpiry} placeholder="7d" />
          </Field>
        </div>
        <ErrorText error={buildError} />
      </Card>
      {calls && (
        <Card title="Review before proposing">
          {review.loading && !review.data && <Loading what="Decoding and simulating" />}
          <ErrorText error={review.error} />
          {review.data && <ReviewPanel review={review.data} />}
          {ack.box}
          {!canPropose && (
            <p className="muted" data-testid="propose-watch-only">
              {session?.address
                ? `Connect signer wallet to manage this vault — ${shortAccount(session.address)} is ${role === "guardian" ? "a recovery guardian" : "not a signer"} of it.`
                : "Connect signer wallet to manage this vault."}
            </p>
          )}
          <div className="actions">
            <Button
              kind="primary"
              testId="propose"
              disabled={!canPropose || !review.data || !review.current || !ack.allowed || pending !== null || expiryError !== null}
              onClick={() =>
                void propose(calls, "Propose transaction", {
                  metadataHash: note.trim() ? keccak256(toUtf8Bytes(note.trim())) : ZERO_HASH,
                  // Counted from when the timelock ends, which self-calls can make longer than the default.
                  validUntil: expirySeconds !== null ? snapshot.blockTimestamp + expirySeconds + delayForCalls(snapshot, calls) : 0n,
                })
              }
            >
              {pending ?? "Propose"}
            </Button>
          </div>
          <ErrorText error={error} />
        </Card>
      )}
    </div>
  );
}
