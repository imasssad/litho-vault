import { useState } from "react";
import { useApp, useDraftReview, useTransaction } from "@litho-vault/app-core";
import { LithoVault, proposalIdFromReceipt, type Call } from "@litho-vault/sdk";
import { navigate } from "../router";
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
    if (id !== undefined) navigate(`/v/${vaultAddress}/proposals/${id}`);
    return id;
  };
  return { ...tx, propose };
}

/** Shows the full review of a batch before proposing it (used by every settings screen). */
export function ProposeModal({ vault, calls, title, onClose }: { vault: string; calls: Call[]; title: string; onClose: () => void }) {
  const review = useDraftReview(vault, calls);
  const { propose, pending, error } = usePropose(vault);
  const ack = useAcknowledgement(review.data);
  const [sent, setSent] = useState(false);
  return (
    <Modal title={title} onClose={onClose}>
      {review.loading && !review.data && <Loading what="Checking and simulating" />}
      <ErrorText error={review.error} />
      {review.data && <ReviewPanel review={review.data} />}
      {ack.box}
      <div className="actions">
        <Button
          kind="primary"
          testId="confirm-propose"
          disabled={!review.data || !review.current || !ack.allowed || pending !== null || sent}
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
