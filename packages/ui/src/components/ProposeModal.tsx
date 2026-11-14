import { useState } from "react";
import { roleOf, useApp, useDraftReview, useTransaction } from "@litho-vault/app-core";
import { LithoVault, proposalIdFromReceipt, shortAccount, type Call, type VaultSnapshot } from "@litho-vault/sdk";
import { navigate, vaultPath } from "../router";
import { Button, ErrorText, Loading, Modal } from "./common";
import { ReviewPanel, useAcknowledgement } from "./ReviewPanel";

export interface ProposeOptions {
  validAfter?: bigint;
  validUntil?: bigint;
  metadataHash?: string;
}

/** Proposes a batch and opens the new proposal. */
export function usePropose(vaultAddress: string) {
  const { readProvider } = useApp();
  const tx = useTransaction();
  const propose = async (calls: Call[], label: string, options: ProposeOptions = {}) => {
    const id = await tx.run(
      label,
      (signer) => new LithoVault(vaultAddress, { provider: readProvider, signer }).propose(calls, options),
      (receipt) => proposalIdFromReceipt(receipt),
    );
    if (id !== undefined) navigate(vaultPath(vaultAddress, `/proposals/${id}`));
    return id;
  };
  return { ...tx, propose };
}

/**
 * Shows the full review of a batch before proposing it (used by every settings screen). Those
 * screens already show their own trigger only to a signer; `snapshot` lets the modal re-check
 * that live, so an account switched away after opening — but before confirming — is caught here
 * too, instead of reaching the chain as a raw NotAuthorized revert.
 */
export function ProposeModal({ vault, snapshot, calls, title, onClose }: { vault: string; snapshot: VaultSnapshot; calls: Call[]; title: string; onClose: () => void }) {
  const { session } = useApp();
  const review = useDraftReview(vault, calls);
  const { propose, pending, error } = usePropose(vault);
  const ack = useAcknowledgement(review.data);
  const [sent, setSent] = useState(false);
  const role = roleOf(snapshot, session?.address);
  const canPropose = role === "signer" || role === "agent";
  return (
    <Modal title={title} onClose={onClose}>
      {review.loading && !review.data && <Loading what="Checking and simulating" />}
      <ErrorText error={review.error} />
      {review.data && <ReviewPanel review={review.data} />}
      {ack.box}
      {!canPropose && (
        <p className="muted" data-testid="propose-watch-only">
          {session?.address ? `${shortAccount(session.address)} is no longer a signer of this vault.` : "Connect a wallet that is a signer of this vault."}
        </p>
      )}
      <div className="actions">
        <Button
          kind="primary"
          testId="confirm-propose"
          disabled={!canPropose || !review.data || !review.current || !ack.allowed || pending !== null || sent}
          onClick={async () => {
            setSent(true);
            const id = await propose(calls, title);
            if (id === undefined) setSent(false);
            else onClose();
          }}
        >
          {pending ?? "Propose"}
        </Button>
        <Button kind="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
      <ErrorText error={error} />
    </Modal>
  );
}
