import { useState } from "react";
import { callsKey } from "@litho-vault/app-core";
import { groupRepeats, reviewFields, type TransactionReview } from "@litho-vault/sdk";
import { AddressText, Checkbox, Warnings } from "./common";

/** The pre-approval review (Tasklist §6): 14 fields, warnings, and the unknown-call acknowledgement. */
export function ReviewPanel({ review, compact }: { review: TransactionReview; compact?: boolean }) {
  const [showRaw, setShowRaw] = useState(false);
  const fields = reviewFields(review);
  const byKey = Object.fromEntries(fields.map((f) => [f.key, f]));
  return (
    <div className="review" data-testid="review">
      {review.unknownContractCall && (
        <div className="unknown-call-banner" role="alert" data-testid="unknown-call-warning">
          <strong>⚠ Unknown contract call</strong>
          <p>{review.warnings.find((w) => w.code === "unknown-contract-call")?.message}</p>
        </div>
      )}
      <dl className="review-fields">
        <dt>{byKey.actionType!.label}</dt>
        <dd data-testid="review-action">{review.actionType}</dd>
        <dt>{byKey.asset!.label}</dt>
        <dd>{byKey.asset!.value}</dd>
        <dt>{byKey.amount!.label}</dt>
        <dd data-testid="review-amount">{byKey.amount!.value}</dd>
        <dt>{byKey.recipient!.label}</dt>
        <dd>
          {review.recipients.length ? review.recipients.map((r) => <div key={r}><AddressText address={r} full /></div>) : "None"}
        </dd>
        <dt>{byKey.contract!.label}</dt>
        <dd>
          {review.contracts.length
            ? review.contracts.map((c, i) => (
                <div key={`${c.address}-${i}`}>
                  <AddressText address={c.address} full /> {c.known ? null : <span className="badge badge-danger">Unknown</span>}
                </div>
              ))
            : "None"}
        </dd>
        <dt>{byKey.function!.label}</dt>
        <dd className="mono">{groupRepeats(review.functions).join(", ")}</dd>
        <dt>{byKey.decoded!.label}</dt>
        <dd>
          <ol className="decoded-calls">
            {review.decodedCalls.map((d) => (
              <li key={d.index} data-testid="decoded-call">
                <div>{d.summary}</div>
                {d.args.length > 0 && !compact && (
                  <table className="args">
                    <tbody>
                      {d.args.map((a, i) => (
                        <tr key={i}>
                          <td className="muted">{a.name}</td>
                          <td className="muted mono">{a.type}</td>
                          <td className="mono break">{a.display}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </li>
            ))}
          </ol>
        </dd>
        <dt>{byKey.raw!.label}</dt>
        <dd>
          <button type="button" className="btn btn-ghost btn-small" onClick={() => setShowRaw((v) => !v)}>
            {showRaw ? "Hide" : "Show"} raw calldata
          </button>
          {showRaw && (
            <ol className="raw-calls">
              {review.rawCalls.map((c, i) => (
                <li key={i} className="mono break">
                  to {c.target} · value {c.value.toString()} wei · data {c.data}
                </li>
              ))}
            </ol>
          )}
        </dd>
        <dt>{byKey.simulation!.label}</dt>
        <dd className={`sim-${review.simulation.status}`} data-testid="review-simulation">
          {review.simulation.summary}
          {review.simulation.result?.notes.map((n) => (
            <div key={n} className="field-hint">
              {n}
            </div>
          ))}
        </dd>
        <dt>{byKey.required!.label}</dt>
        <dd data-testid="review-required">{byKey.required!.value}</dd>
        <dt>{byKey.current!.label}</dt>
        <dd data-testid="review-current">{byKey.current!.value}</dd>
        <dt>{byKey.timing!.label}</dt>
        <dd>{byKey.timing!.value}</dd>
        <dt>{byKey.warnings!.label}</dt>
        <dd>{review.warnings.length ? <Warnings warnings={review.warnings.filter((w) => w.code !== "unknown-contract-call")} /> : "None"}</dd>
        <dt>{byKey.fee!.label}</dt>
        <dd data-testid="review-fee">{byKey.fee!.value}</dd>
      </dl>
    </div>
  );
}

/**
 * Signers must tick this before approving or signing anything with danger warnings or unknown
 * contract calls. Returns whether the action may proceed. The acknowledgement covers the exact
 * calls it was given for: when the calls change, it has to be given again.
 */
export function useAcknowledgement(review: TransactionReview | null | undefined) {
  const [acknowledgedFor, setAcknowledgedFor] = useState<string | null>(null);
  const subject = callsKey(review?.rawCalls);
  const acknowledged = acknowledgedFor === subject;
  const required = Boolean(review?.requiresAcknowledgement);
  const box = required ? (
    <div className="acknowledge">
      <Checkbox checked={acknowledged} onChange={(checked) => setAcknowledgedFor(checked ? subject : null)} testId="acknowledge">
        I have verified the target contract, function and amounts with the proposer through a separate, trusted channel, and I understand the warnings above.
      </Checkbox>
    </div>
  ) : null;
  return { allowed: !required || acknowledged, box };
}
