# Mainnet approval (chain 9005)

Preparing the launch does not authorise it. The Litho Vault factory and the other system contracts
are deployed to Lithosphere Mainnet only after every gate below is recorded and approved by the
**chain owner** (Lithosphere Foundation, confirmed 2026-10-15) and the **technical approver**
(confirmed by the chain owner on 2026-10-15; named in the approval record).

The deploy script enforces this: on chain 9005 it refuses to send anything unless
`deployments/approvals/mainnet-9005.json` approves this exact build and this deployer, with the
audit accepted and both approvals present (`packages/launch/src/approval.ts`). "This exact build"
means the contract sources hash to the approved `sourcesSha256`, and the checkout is the approved
commit or a later one (the record itself, docs) with no change under `packages/contracts/contracts`. A template is in
[`deployments/approvals/mainnet-9005.template.json`](../deployments/approvals/mainnet-9005.template.json).

## Gates

| # | Gate | Evidence in the record | Status (2026-10-18) |
|---|---|---|---|
| 1 | Audit findings and acceptance | Auditor, final report and its SHA-256, `openFindings` = 0 (each finding fixed in the build or listed as an accepted risk), who accepted and when | Recorded: no external audit; Lithosphere Foundation and AMIR accepted launching on the internal review and the audit package (`76f2025a…cfe4`), listed as an accepted risk |
| 2 | Exact build | Release tag, approved commit and `sourcesSha256`; the script recomputes the hash and checks the contracts are unchanged since that commit | Recorded: commit `fbc5bae` (the audit package's), sources `73b5964c…bdf95b`, tag `v1.0.1` |
| 3 | Funded deployer | Deployer address (must equal the key used) and who funded it | Recorded: `0xf3Db…cE7` (`litho170dnm4…h9uc`), funded by the developer |
| 4 | Deployment plan | The procedure approved: [LAUNCH_RUNBOOK.md](LAUNCH_RUNBOOK.md) §5 and [KEY_CEREMONY.md](KEY_CEREMONY.md), with date | Approved 2026-10-18: the deploy workflow from tag `v1.0.1` |
| 5 | Initial ownership and admin settings | `ownerOrAdmin: "none"` confirmed (below) | Confirmed: none |
| 6 | Approvals | Chain owner and technical approver: name, date, reference (signed message or document) | Approved 2026-10-18 by Lithosphere Foundation and AMIR (project WhatsApp group) |

Separately, the LEP100-15 signing values are with the standard owners for agreement (the decision
document and `packages/contracts/conformance/lep100-15.signing-vectors.json`). Agreeing them before
this deployment avoids a second account version later ([MIGRATION_PLAN.md](MIGRATION_PLAN.md)); the
approval record is where accepting version 1 as it stands is recorded (a note in `initialSettings`).

## Initial ownership and admin settings

There are none to set: no system contract has an owner, an admin, a pause switch or an upgrade path.

| Contract | Privileged roles after deployment |
|---|---|
| LithoVaultFactory | None. Its implementation address is immutable; anyone can create a vault |
| LithoVaultAccount (implementation) | None. Locked at deployment; vaults are EIP-1167 clones of it |
| AITransactionGuard, RecoveryGuard, FreezeGuard | None. Shared; each vault's settings change only through that vault's approved proposals |
| LithoVaultLens | None. Stateless reads |
| Deployer key | None. Pays gas once, then retired ([KEY_CEREMONY.md](KEY_CEREMONY.md) step 8) |

Control of each vault belongs to its own signers from the moment it is created. What the approvers
confirm is that this absence of admin keys is intended.

## Ownership assignments to confirm

Off-chain responsibilities that still need an owner. Proposed owners are suggestions for the chain
owner and technical approver to confirm or change.

| Responsibility | Proposed owner | Status |
|---|---|---|
| Signing decisions (12 LEP100-15 values, shared vectors) | Chain owner + technical approver | Sent for decision |
| Audit firm, scope and acceptance of findings | Chain owner | Open |
| Deployer funding (about 0.2 LITHO) | Chain owner (treasury) | Open |
| Key ceremony operator and witness | Technical approver names both | Open |
| Release tag of the audited commit | Repository maintainer | Open |
| Published addresses (`deployments/`, SDK, `docs/ADDRESSES.md`) | Repository maintainer, reviewed by the witness | After deployment |
| Indexer and alert monitor operation (server, alert channels) | Open | Open |
| Litho Vault app domain and TLS | Open | Open |
| Thanos MultiSig enablement (merge, re-vendor the SDK with the addresses) | Thanos Wallet maintainers | After deployment |
| Incident response contacts ([INCIDENT_RESPONSE.md](INCIDENT_RESPONSE.md)) | Open | Open |
| Mainnet token list (`packages/sdk/src/token-lists/9005.json`) | Chain owner supplies token addresses | Open |
| Native Lithic/LithoVM track | Chain team | Separate phase; does not block this launch |

## Recording the approval

1. Copy `deployments/approvals/mainnet-9005.template.json` to `mainnet-9005.json` and fill it in from
   the evidence above.
2. Open a pull request with it. The chain owner and technical approver approve the pull request (or
   sign the values it records) and their references go in `approvals`.
3. After merge, tag the merge commit (it contains the record; its contracts are those of the
   approved commit) and run the key ceremony from that tag. If any value differs (another build, another
   deployer, an open finding), the deploy script stops before sending anything, and the record must be
   updated and approved again.
