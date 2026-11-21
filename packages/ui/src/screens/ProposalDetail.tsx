import { useEffect, useMemo, useRef, useState } from "react";
import {
  explainReadiness,
  roleOf,
  useApp,
  useAsync,
  useProposalReview,
  useSigner,
  useTransaction,
} from "@litho-vault/app-core";
import {
  LithoVault,
  ProposalState,
  SignerType,
  addSignature,
  adminCalls,
  approvalSigners,
  assessmentStatus,
  decodeBundle,
  describeAI,
  describeError,
  emptyBundle,
  encodeBundle,
  formatTimestamp,
  mergeBundles,
  nestedApprovalCall,
  parseBundle,
  proposalIdFromReceipt,
  serializeBundle,
  verifyBundle,
  verifyReceipt,
  type BundleCheck,
  type ProposalDetails,
  type ProvenanceReceipt,
  type SignatureBundle,
  type VaultSnapshot,
} from "@litho-vault/sdk";
import { AddressText, Button, Card, CopyButton, ErrorText, Field, Loading, SignerTypeBadge, StateBadge, TextInput, Warnings } from "../components/common";
import { ReviewPanel, useAcknowledgement } from "../components/ReviewPanel";
import { currentPath, navigate, vaultPath } from "../router";

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ProposalDetail({ snapshot, id }: { snapshot: VaultSnapshot; id: bigint }) {
  const { session, readProvider, config, userData, notify } = useApp();
  const data = useProposalReview(snapshot.address, id);
  const tx = useTransaction();
  const getSigner = useSigner();
  const review = data.data?.review;
  const details = data.data?.details;
  const ack = useAcknowledgement(review);
  const me = session?.address ?? null;
  const role = roleOf(snapshot, me);
  const vaultWith = (signer: Parameters<LithoVault["withSigner"]>[0]) => new LithoVault(snapshot.address, { provider: readProvider, signer });

  // Collected off-chain approvals for this proposal.
  const identity = details
    ? { chainId: snapshot.chainId, vault: snapshot.address, proposalId: id, configEpoch: details.proposal.configEpoch, digest: details.digest }
    : null;
  const [bundle, setBundle] = useState<SignatureBundle | null>(null);
  // The verification result together with the exact bundle it was computed for, so actions never
  // use a result that is older than the signatures on screen.
  const [checked, setChecked] = useState<{ bundle: SignatureBundle; result: BundleCheck } | null>(null);
  const check = checked && checked.bundle === bundle ? checked.result : null;
  const [pasted, setPasted] = useState("");
  const [bundleError, setBundleError] = useState<string | null>(null);

  useEffect(() => {
    if (identity && !bundle) setBundle(emptyBundle(identity));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity?.digest]);

  // Approvals passed in a link (#/v/…/proposals/1?approvals=…).
  useEffect(() => {
    const param = new URLSearchParams(currentPath().split("?")[1] ?? "").get("approvals");
    if (param && identity) {
      try {
        setBundle((b) => mergeBundles(b ?? emptyBundle(identity), decodeBundle(param)));
      } catch (e) {
        setBundleError(describeError(e));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity?.digest]);

  // Approvals shared through the indexer's signature relay, if configured.
  useAsync(async () => {
    if (!config.indexerUrl || !identity) return null;
    const res = await fetch(`${config.indexerUrl.replace(/\/$/, "")}/v1/vaults/${snapshot.address}/proposals/${id}/signatures`);
    if (!res.ok) return null;
    const shared = parseBundle(await res.text());
    setBundle((b) => {
      try {
        return mergeBundles(b ?? emptyBundle(identity), shared);
      } catch {
        return b;
      }
    });
    return null;
  }, [identity?.digest, config.indexerUrl]);

  useEffect(() => {
    if (!bundle || !identity || !details) return;
    let alive = true;
    void verifyBundle(readProvider, bundle, identity, approvalSigners(snapshot.signers)).then((result) => alive && setChecked({ bundle, result }));
    return () => {
      alive = false;
    };
  }, [bundle, identity?.digest, details, readProvider, snapshot.signers]);

  // tx.pending covers sending a transaction, but it clears the moment the receipt arrives, while
  // the proposal is still being re-read. In that gap the buttons would go live again against data
  // that has not caught up — a second tap sends the same transaction a second time. `acted` holds
  // them disabled from the tap until the re-read actually shows the change.
  //
  // Declared above the early returns below: hooks have to run on every render, and this component
  // returns early while the proposal is loading.
  const [acted, setActed] = useState(false);
  // A ref as well as the state: two taps in the same tick both run their handler before React
  // re-renders, so both would read the old `acted` and send the transaction twice. A ref is
  // updated synchronously, so the second tap sees it.
  const acting = useRef(false);
  const approvedByMe = details?.approvals.find((a) => a.signer.toLowerCase() === me?.toLowerCase())?.approved;
  useEffect(() => {
    setActed(false);
    acting.current = false;
  }, [approvedByMe, details?.state, details?.proposal.status]);
  useEffect(() => {
    // The action was refused or failed: let them try again.
    if (tx.error) {
      setActed(false);
      acting.current = false;
    }
  }, [tx.error]);

  if (data.loading && !data.data) return <Loading what="Reading the proposal and simulating it" />;
  if (data.error && !data.data) return <ErrorText error={data.error} />;
  if (!review || !details || !identity) return null;

  const readiness = explainReadiness(details, snapshot.blockTimestamp);
  const open = details.state === ProposalState.PENDING || details.state === ProposalState.QUEUED || details.state === ProposalState.READY;
  const myApproval = details.approvals.find((a) => a.signer.toLowerCase() === me?.toLowerCase());
  const canApprove = open && myApproval && !myApproval.approved && (role === "signer" || role === "agent");
  const busy = tx.pending !== null || acted;
  /** Runs an action and keeps every action on this proposal disabled until the data catches up. */
  const act = (label: string, send: Parameters<typeof tx.run>[1]) => {
    if (acting.current) return;
    acting.current = true;
    setActed(true);
    void tx.run(label, send);
  };
  const isProposer = me?.toLowerCase() === details.proposal.proposer.toLowerCase();
  const pendingValid = (check?.valid ?? []).filter((s) => !details.approvals.find((a) => a.signer === s.signer)?.approved);
  const approvedOnChain = details.approvals.filter((a) => a.approved).length;
  const enoughWithSignatures = check !== null && approvedOnChain + pendingValid.length >= Number(details.status.requiredApprovals);

  const signOffchain = async () => {
    try {
      const signature = await vaultWith(await getSigner()).signApproval(id);
      setBundle((b) => addSignature(b ?? emptyBundle(identity), signature));
      notify({ level: "success", message: "Approval signed off-chain. Share the approvals file or link with the other signers." });
      if (config.indexerUrl) {
        await fetch(`${config.indexerUrl.replace(/\/$/, "")}/v1/signatures`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: serializeBundle(addSignature(emptyBundle(identity), signature)),
        }).catch(() => undefined);
      }
    } catch (e) {
      notify({ level: "error", message: describeError(e) });
    }
  };

  const addPasted = () => {
    setBundleError(null);
    try {
      const text = pasted.trim();
      const incoming = text.startsWith("{") ? parseBundle(text) : decodeBundle(text.includes("approvals=") ? text.split("approvals=")[1]!.split("&")[0]! : text);
      setBundle((b) => mergeBundles(b ?? emptyBundle(identity), incoming));
      setPasted("");
    } catch (e) {
      setBundleError(describeError(e));
    }
  };

  const shareLink = bundle ? `${window.location.href.split("#")[0]}#${vaultPath(snapshot.address, `/proposals/${id}?approvals=${encodeBundle(bundle)}`)}` : "";

  // Parent vaults the user signs for that are contract signers of this vault (nested multisig).
  const parents = userData.vaults.filter((v) =>
    snapshot.signers.some((s) => s.type === SignerType.CONTRACT && s.address.toLowerCase() === v.address.toLowerCase()),
  );

  return (
    <div className="stack">
      <Card
        title={
          <>
            Proposal #{id.toString()} <StateBadge state={details.state} />
          </>
        }
      >
        <p className="muted">
          Proposed by <AddressText address={details.proposal.proposer} /> on {formatTimestamp(details.proposal.createdAt)}
        </p>
        <div className={`readiness ${readiness.ready ? "ready" : ""}`} data-testid="readiness">
          {readiness.ready ? <strong>Ready to execute</strong> : <ul className="plain">{readiness.reasons.map((r) => <li key={r}>{r}</li>)}</ul>}
        </div>
      </Card>

      <Card title="Review">
        <ReviewPanel review={review} />
      </Card>

      <Card title="Approvals">
        <table className="data-table" data-testid="approvals-table">
          <thead>
            <tr>
              <th>Signer</th>
              <th>Type</th>
              <th>Approved</th>
            </tr>
          </thead>
          <tbody>
            {details.approvals
              .filter((a) => a.type !== SignerType.RECOVERY)
              .map((a) => (
                <tr key={a.signer} className={a.signer.toLowerCase() === me?.toLowerCase() ? "me" : ""}>
                  <td>
                    <AddressText address={a.signer} /> {a.signer.toLowerCase() === me?.toLowerCase() && <span className="badge badge-info">You</span>}
                  </td>
                  <td>
                    <SignerTypeBadge type={a.type} />
                  </td>
                  <td data-testid={`approved-${a.signer}`}>
                    {a.approved ? (a.type === SignerType.CONTRACT ? "✔ Yes (recorded)" : "✔ Yes") : "—"}
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
        {details.approvals.some((a) => a.approved && a.type === SignerType.CONTRACT) && (
          <p className="field-hint" data-testid="contract-approval-note">
            A contract signer approved this proposal. That approval was <strong>recorded when it was given</strong> and is not checked again when the proposal
            executes: if the parent vault withdraws the hash it signed, this proposal can still execute on the approvals it already has. To take the approval away,
            cancel this proposal or change the vault's configuration, which voids every pending approval.
          </p>
        )}
      </Card>

      {open && (
        <Card title="Act">
          {ack.box}
          <div className="actions">
            {canApprove && (
              <>
                <Button kind="primary" disabled={!ack.allowed || busy} onClick={() => act("Approve", (s) => vaultWith(s).approve(id))} testId="approve">
                  Approve
                </Button>
                <Button disabled={!ack.allowed || busy} onClick={() => void signOffchain()} testId="sign-offchain">
                  Sign off-chain (no gas)
                </Button>
              </>
            )}
            {myApproval?.approved && (
              <Button onClick={() => act("Revoke approval", (s) => vaultWith(s).revoke(id))} disabled={busy} testId="revoke">
                Revoke my approval
              </Button>
            )}
            {details.state === ProposalState.READY && role !== "watcher" && role !== "guardian" && (
              <Button kind="primary" disabled={!ack.allowed || busy || review.blocked} onClick={() => act("Execute", (s) => vaultWith(s).execute(id))} testId="execute">
                Execute
              </Button>
            )}
            {isProposer && (
              <Button kind="danger" onClick={() => act("Cancel proposal", (s) => vaultWith(s).cancel(id))} disabled={busy} testId="cancel">
                Cancel
              </Button>
            )}
            {!isProposer && role === "signer" && (
              <Button
                kind="danger"
                onClick={async () => {
                  const newId = await tx.run(
                    "Propose cancellation",
                    (s) => vaultWith(s).propose([adminCalls(snapshot.address).cancelProposal(id)]),
                    (r) => proposalIdFromReceipt(r),
                  );
                  if (newId !== undefined) navigate(vaultPath(snapshot.address, `/proposals/${newId}`));
                }}
                disabled={tx.pending !== null}
                testId="propose-cancel"
              >
                Propose cancellation
              </Button>
            )}
          </div>
          {tx.pending && <p className="muted">{tx.pending}…</p>}
          <ErrorText error={tx.error} />
          {parents.length > 0 && (
            <div className="nested">
              <h3>Approve from another vault</h3>
              <p className="field-hint">This vault has other vaults as contract signers. Propose the approval on the signing vault:</p>
              {parents.map((p) => (
                <Button
                  key={p.address}
                  onClick={async () => {
                    const newId = await tx.run(
                      `Propose approval from ${p.name}`,
                      (s) => new LithoVault(p.address, { provider: readProvider, signer: s }).propose([nestedApprovalCall(snapshot.address, id)]),
                      (r) => proposalIdFromReceipt(r),
                    );
                    if (newId !== undefined) navigate(vaultPath(p.address, `/proposals/${newId}`));
                  }}
                >
                  From {p.name}
                </Button>
              ))}
            </div>
          )}
        </Card>
      )}

      {open && (
        <Card title="Off-chain approvals">
          <p className="field-hint">
            Signers can approve without gas by signing the proposal (EIP-712). Collect the signatures here, then anyone can submit them. Signatures only work for this
            proposal, on this vault and chain, under the current configuration.
          </p>
          <details className="device-hashes" data-testid="device-hashes">
            <summary>Signing with a Ledger or Trezor? Compare these on the device</summary>
            <dl className="kv">
              <dt>Domain hash</dt>
              <dd className="mono">{details.deviceHashes.domainHash}</dd>
              <dt>Message hash</dt>
              <dd className="mono">{details.deviceHashes.messageHash}</dd>
            </dl>
            <p className="field-hint">If the device shows different values, reject on the device: you are not signing this proposal.</p>
          </details>
          {check && (
            <ul className="plain" data-testid="collected-signatures">
              {check.valid.map((s) => (
                <li key={s.signer}>
                  ✔ <AddressText address={s.signer} /> {details.approvals.find((a) => a.signer === s.signer)?.approved ? <span className="muted">(already on-chain)</span> : null}
                </li>
              ))}
              {check.invalid.map((s) => (
                <li key={s.signer} className="field-error">
                  ✖ <AddressText address={s.signer} /> — {s.reason}
                </li>
              ))}
            </ul>
          )}
          <Field label="Add approvals (paste a file's contents or a link)">
            <TextInput value={pasted} onChange={setPasted} multiline mono testId="paste-approvals" />
          </Field>
          <div className="actions">
            <Button onClick={addPasted} disabled={!pasted.trim()} testId="add-approvals">
              Add
            </Button>
            <label className="btn btn-secondary">
              Upload file
              <input
                type="file"
                accept="application/json,.json"
                hidden
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file || file.size > 1_000_000) return;
                  try {
                    const incoming = parseBundle(await file.text());
                    setBundle((b) => mergeBundles(b ?? emptyBundle(identity), incoming));
                  } catch (err) {
                    setBundleError(describeError(err));
                  }
                }}
              />
            </label>
            {bundle && bundle.signatures.length > 0 && (
              <>
                <Button onClick={() => download(`approvals-${snapshot.address.slice(0, 8)}-${id}.json`, serializeBundle(bundle))}>Download file</Button>
                <CopyButton text={shareLink} label="Copy link" />
              </>
            )}
          </div>
          <ErrorText error={bundleError} />
          {pendingValid.length > 0 && (
            <div className="actions">
              <Button onClick={() => void tx.run("Submit approvals", (s) => vaultWith(s).approveWithSignatures(id, pendingValid))} disabled={!session?.address || tx.pending !== null} testId="submit-approvals">
                Submit {pendingValid.length} approval{pendingValid.length === 1 ? "" : "s"}
              </Button>
              {/* Honours `blocked` exactly like the plain Execute button above: a review the SDK
                  refuses is refused on every path out of this screen, or the refusal is theater
                  (Autha LVT-11 found this button ignoring it). */}
              <Button kind="primary" onClick={() => void tx.run("Execute with approvals", (s) => vaultWith(s).executeWithSignatures(id, check!.valid))} disabled={!session?.address || !ack.allowed || tx.pending !== null || !enoughWithSignatures || review.blocked} testId="execute-with-signatures">
                Execute with approvals
              </Button>
              {check === null && <span className="muted">Checking signatures…</span>}
              {check !== null && !enoughWithSignatures && (
                <span className="muted">
                  {approvedOnChain + pendingValid.length} of {String(details.status.requiredApprovals)} approvals collected
                </span>
              )}
            </div>
          )}
        </Card>
      )}

      <AIPanel snapshot={snapshot} details={details} />
    </div>
  );
}

function AIPanel({ snapshot, details }: { snapshot: VaultSnapshot; details: ProposalDetails }) {
  const { config } = useApp();
  const [text, setText] = useState("");
  const [result, setResult] = useState<{ valid: boolean; problems: string[] } | null>(null);
  const status = assessmentStatus(snapshot.aiConfig, details.assessment, snapshot.blockTimestamp);
  const receipt = useAsync<ProvenanceReceipt | null>(async () => {
    if (!config.indexerUrl || !details.assessment) return null;
    const res = await fetch(`${config.indexerUrl.replace(/\/$/, "")}/v1/ai/receipts/${details.assessment.receiptHash}`);
    return res.ok ? ((await res.json()) as ProvenanceReceipt) : null;
  }, [details.assessment?.receiptHash, config.indexerUrl]);

  const verify = (r: ProvenanceReceipt) =>
    setResult(
      details.assessment
        ? verifyReceipt(r, details.assessment, {
            chainId: snapshot.chainId,
            account: snapshot.address,
            proposalId: details.proposal.id,
            callsHash: details.proposal.callsHash,
            configEpoch: details.proposal.configEpoch,
            attester: snapshot.aiConfig.attester,
          })
        : { valid: false, problems: ["No assessment recorded on-chain"] },
    );

  const summary = useMemo(() => describeAI(snapshot.aiConfig, details.assessment, snapshot.blockTimestamp), [snapshot, details]);
  if (status === "off" && !details.assessment) return null;
  return (
    <Card title="AI assessment and provenance">
      <p data-testid="ai-status">{summary}</p>
      <p className="field-hint">AI never approves anything. It can only raise the number of approvals needed, or block, depending on the vault's settings.</p>
      {details.assessment && (
        <dl className="kv">
          <dt>Issued</dt>
          <dd>{formatTimestamp(details.assessment.issuedAt)}</dd>
          <dt>Expires</dt>
          <dd>{formatTimestamp(details.assessment.expiresAt)}</dd>
          <dt>Receipt hash</dt>
          <dd className="mono break">{details.assessment.receiptHash}</dd>
        </dl>
      )}
      {receipt.data && (
        <div>
          <p>
            Model: {receipt.data.model.provider} / {receipt.data.model.name} {receipt.data.model.version}
          </p>
          <ul className="plain">{receipt.data.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
          <Button onClick={() => verify(receipt.data!)}>Verify receipt</Button>
        </div>
      )}
      {details.assessment && (
        <>
          <Field label="Verify a provenance receipt (paste JSON)">
            <TextInput value={text} onChange={setText} multiline mono />
          </Field>
          <Button
            onClick={() => {
              try {
                verify(JSON.parse(text) as ProvenanceReceipt);
              } catch {
                setResult({ valid: false, problems: ["Not valid JSON"] });
              }
            }}
            disabled={!text.trim()}
          >
            Verify
          </Button>
        </>
      )}
      {result &&
        (result.valid ? (
          <p className="success-text">✔ The receipt matches the on-chain assessment and the vault's attester.</p>
        ) : (
          <Warnings warnings={result.problems.map((p) => ({ level: "danger" as const, code: "receipt", message: p }))} />
        ))}
    </Card>
  );
}
