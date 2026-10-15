# Deployer key ceremony (mainnet)

The deployer key only pays for deploying the five system contracts. It gets **no privileges** in them:
the contracts have no owner, no admin and no upgrade path. The ceremony therefore protects two things:
that the deployed code is exactly the audited tag, and that the key cannot later be used to deploy a
look-alike factory under the same identity. Vault owners' keys are never involved.

## Roles

| Role | Who | Duty |
|---|---|---|
| Operator | 1 engineer | Runs the commands. |
| Witness | at least 1 other person | Checks every value below independently and signs the record. |
| Recorder | may be the witness | Fills in the ceremony record. |

## Before the day

- The audited version is tagged (`v1.0.x`) and the tag is signed.
- The approval record (`deployments/approvals/mainnet-9005.json`, [MAINNET_APPROVAL.md](MAINNET_APPROVAL.md))
  is merged: it names this tag's commit and sources SHA-256, the accepted audit, this deployer address
  and both approvals. The deploy script checks all of it before sending anything.
- A clean machine: freshly installed OS, full-disk encryption, no browser extensions, network only for
  the RPC and npm. Node.js 22 from the official installer, its SHA-256 checked.
- A funded deployer address: fund it with about 0.2 LITHO from the treasury shortly before the ceremony.
  Generate the key on the ceremony machine (or use a hardware wallet with a local signer) — never paste
  a key that has existed anywhere else.
- The Lithosphere Mainnet RPC you trust, and LithoScan open on a separate device to watch transactions.

## Steps

1. `git clone https://github.com/imasssad/litho-vault && cd litho-vault && git checkout v1.0.x && git verify-tag v1.0.x`
   — the witness checks the tag's commit hash against the audit report.
2. `npm ci && npm run compile -w @litho-vault/contracts`
3. `npm run conformance -w @litho-vault/contracts && npm test -w @litho-vault/contracts` — all pass.
4. After step 5, the witness compares `build.sourcesSha256` in the deployment record with the value
   in the audit handoff for that tag; they must be equal.
5. Deploy:
   ```bash
   NETWORK=mainnet CONFIRM_MAINNET=YES DEPLOYER_PRIVATE_KEY=0x… npm run deploy -w @litho-vault/launch
   ```
   The script checks the RPC reports chain 9005 and refuses to overwrite an existing record. It prints
   each address and transaction, then runs every verification check; all must say PASS.
6. On the separate device, the witness opens each transaction on LithoScan and checks the sender is
   the deployer and the created address matches the record.
7. Source verification: `NETWORK=mainnet EXPLORER_API_URL=https://lithoscan.ai/api npm run verify -w @litho-vault/launch`
   (or upload `deployments/sources/mainnet-9005/*.standard-input.json` in LithoScan's UI).
8. Retire the key: send the remaining balance back to the treasury, then wipe the key (and the machine
   if it was temporary). The key is not kept for later use; a future deployment uses a new ceremony.
9. `npm run publish-addresses -w @litho-vault/launch`; commit `deployments/mainnet-9005.json`,
   `deployments/sources/mainnet-9005/`, `packages/sdk/src/generated/deployments.ts` and `docs/ADDRESSES.md`
   in a pull request reviewed by the witness.

## Ceremony record

| Item | Value | Checked by |
|---|---|---|
| Date and place | | |
| Tag and commit | | |
| `build.sourcesSha256` (matches audit handoff) | | |
| Deployer address | | |
| AITransactionGuard address / tx | | |
| RecoveryGuard address / tx | | |
| LithoVaultAccount (implementation) address / tx | | |
| LithoVaultFactory address / tx | | |
| LithoVaultLens address / tx | | |
| All verification checks PASS | yes / no | |
| Explorer source verification | yes / no | |
| Key retired (balance returned, key wiped) | yes / no | |
| Operator signature | | |
| Witness signature | | |
