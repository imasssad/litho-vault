# Response to the Autha source review (2026-11-02)

An unsigned, AI-generated source review ("Thanos Vault / Litho Vault — Security source-code
assessment for the requested Autha audit process", dated November 2, 2026) was submitted against
commit `f0f3dd47bcd3`. It is explicit that it is **not** an Autha Audits certificate, could not
install dependencies or run the test suite, and did not verify deployed bytecode — its 8 findings
are static-analysis claims, not independently reproduced results. Each one was re-verified here by
reading the cited source directly (not by trusting the report) before any fix was written.

## What we need a decision on

Everything that could be shipped without a product call has been. Three things are waiting:

1. **AV-01/AV-02/AV-05 (contract size)**: `LithoVaultAccount` is 7 bytes under the EIP-170 limit
   today, and each fix alone overflows that. Fitting them needs either (a) a real size-reduction
   pass on the contract (trim/consolidate/extract to a library — separate engineering work we'd
   scope and do), or (b) lowering the global optimizer `runs` setting, which makes every call on
   every deployed vault permanently more expensive in gas, forever, for every user. We recommend
   (a); (b) is only worth considering if (a) can't get there alone. **We need to know which to
   pursue** — AV-01 is High severity, so we'd prioritize it first either way.
2. **AV-03/AV-04 (freeze and nested-vault semantics)**: both are the vault's deliberate, documented
   design, not bugs the report itself calls a bypass. We've shipped the documentation half of AV-04
   (the UI and incident playbook no longer overclaim what freeze stops). **We need a decision on
   whether either behavior should actually change** — see the recommendation below; our default is
   to leave both as-is.
3. **"Utilize Lithosphere's multi-VM features"**: the README documents, as of 2026-10-15, that a
   native Lithic/LithoVM deployment isn't possible yet — missing production compiler/runtime
   identities, the enabled native execution interface, the deployment transaction format and the
   verification procedure, all from the chain team. **We need to know if anything has changed on
   the chain side** (a doc, an announcement, contacts) since then; otherwise this stays blocked on
   Lithosphere, not on us.

Also: the dependency audit exceptions in `.github/audit-exceptions.json` expire soon (zod
2026-11-10; the node-forge/decode-uri-component group 2026-11-11) — no fixed, non-breaking release
exists yet for any of them (see each entry's reason), so we'll renew the exceptions again unless
told otherwise. Flagging it here so it isn't a surprise when CI would otherwise start failing.

## Findings

| ID | Severity | Claim | Verified | Status |
|---|---|---|---|---|
| AV-01 | High | Agent asset limits miss outflows through selectors `_tokenSpend` doesn't decode (e.g. ERC-1363 `transferAndCall`) when the asset has no account-wide limit | Confirmed | Fix designed, not yet shipped (contract size) |
| OP-01 | High | The mainnet release gate accepted a nonempty `auditor` string as if it were audit-equivalent | Confirmed | **Shipped** |
| AV-02 | Medium | `_tokenBalance` reads 0 rather than reverting when `balanceOf` fails, hiding a restricted token's real balance change | Confirmed | Fix designed, not yet shipped (contract size) |
| AV-03 | Medium | A recorded EIP-1271 contract-signer approval isn't revalidated against the parent if the parent later revokes it | Confirmed | Needs a product decision (below) |
| AV-04 | Medium | Freeze doesn't invalidate already-approved EIP-1271 hashes or preexisting ERC-20 allowances | Confirmed; the report itself calls this intentional, documented behavior, not a bypass | Scope documented (**shipped**); whether to change the behavior needs a decision (below) |
| AV-05 | Medium | A direct proposal call to `FreezeGuard.setConfig`/`lift` gets only the ordinary payment delay and no epoch bump, unlike every other admin change | Confirmed | Fix designed, not yet shipped (contract size) |
| API-01 | Medium | The indexer's rate limiter fails open (unconditionally allows every request) during a Redis outage | Confirmed | **Shipped** |
| IDX-01 | Low | Reconciliation can lower an overcounted `proposal_count` but never raises an undercounted one | Confirmed | **Shipped** |

## Shipped in this change

- **OP-01**: `audit.external: boolean` is now a required field of the mainnet approval record
  (`packages/launch/src/approval.ts`). When `false`, `audit.acceptedRisks` must name at least one
  entry — an internal or unsigned review can no longer satisfy the gate through a merely nonempty
  `auditor` string; the decision to launch without independent review must be recorded as an
  explicit, named risk, exactly as `deployments/approvals/mainnet-9005.json` already does in
  practice. That record now sets `"external": false`, matching its existing accepted-risk entry.
  Test: `packages/launch/test/launch.test.ts` ("an internal review needs audit.external named
  false...").
- **API-01**: `services/indexer/src/api.ts`'s rate limiter now falls back to a local, per-process
  token bucket (`MemoryState`, already used for single-instance deployments) when the shared Redis
  store is unreachable, instead of unconditionally allowing every request. Cached reads still fail
  open (serving slightly stale data beats an outage taking down the read API), but request quotas
  stay bounded. Test: "still bounds request rates with a local fallback when the shared rate-limit
  store is down" in `services/indexer/test/indexer.test.ts`.
- **IDX-01**: `Indexer.reconcile` (`services/indexer/src/indexer.ts`) now corrects
  `proposal_count` in either direction, and when it was undercounted, re-reads every
  `ProposalCreated` log for that vault since its creation block and replays it through the normal
  per-log handling first, so the actual missing `proposals`/`calls` rows are backfilled, not just
  the number. Test: "reconciles an undercounted proposalCount by backfilling the missing proposal
  and call rows, not just the number".
- **AV-04 (documentation half)**: the app's own copy claimed "nothing leaves the vault" while
  frozen, which isn't true. The persistent frozen banner, the Freeze card's explanation, and the
  "signer key is compromised" incident playbook (which didn't mention freeze at all before this)
  now say plainly that freeze stops the vault's *own* calls and does not revoke an allowance or
  invalidate a signature it already gave. No behavior change — this is the "define freeze scope
  precisely in UI, docs and incident playbooks" half of the remediation; whether to also change the
  underlying behavior is the open decision below.

## Designed but not shipped: AV-01, AV-02, AV-05 (contract size)

All three fixes were written, reviewed against the exact cited code paths, and confirmed to close
their reported gap (AV-01's exact PoC — an agent with a per-asset cap but no account-wide limit,
moving funds through `transferAndCall` — now reverts at proposal/approval time with a new
`AgentUnaccountedCall` error; AV-02's `_tokenBalance` now reverts instead of reading 0; AV-05 adds
`configureFreeze`/`liftFreeze` self-call wrappers so FreezeGuard config can no longer be reached as
a direct, un-epoched, non-admin-delayed proposal target).

They cannot be shipped as-is: `LithoVaultAccount` compiles to **24,569 of the EIP-170-mandated
24,576-byte limit today — 7 bytes of headroom** (`npm run size -w @litho-vault/contracts`). Each
fix **individually** already overflows that: AV-02 alone is 28 bytes over, AV-01 alone 121 bytes
over, AV-05 alone (two new external functions) 693 bytes over; combined, 856 bytes over even at the
most size-aggressive optimizer setting (`runs: 1`). This was confirmed two ways: the sizing script,
and the local Hardhat node outright refusing to deploy the implementation
(`require(false)` on `estimateGas` — the EVM's own EIP-170 rejection, not a Solidity-level revert).

Shipping any of these needs the implementation shrunk first — trimming or consolidating existing
logic, or extracting shared pieces into a library (linked by ordinary `CALL`, not `DELEGATECALL`:
the account's "no DELEGATECALL in its bytecode" invariant is itself an existing test and must keep
passing) — as a real, separate piece of engineering, not something to force through under the fix
itself. The three patches are saved and ready to reapply once that headroom exists:
`packages/contracts/contracts/modules/AgentGuard.sol` (AV-01), `.../modules/PolicyGuard.sol`
(AV-02), `LithoVaultAccount.sol` (AV-05, plus the `FreezeConfig` import and the `propose()`
target-blocklist addition for `aiGuard.freezeGuard()`).

**Tried and ruled out as a quick fix**: deduplicating `propose()`/`execute()`'s nearly-identical
signer-authorization check into one shared internal function. Measured, not assumed: at the
project's standard optimizer setting (`runs: 200`, chosen for gas, not size) it made the contract
5 bytes *larger* — the optimizer was already inlining that pattern as cheaply as the dedup could.
Dropping to the most size-aggressive setting (`runs: 1`) alongside the dedup bought back 12 bytes
of headroom instead of 7 — real, but nowhere near the 121+ bytes AV-01 alone needs, let alone all
three. `runs: 1` also has a real cost: every function on every deployed vault gets measurably more
expensive to call, forever, for every user — that tradeoff is a product decision, not something to
flip unilaterally on money-moving infrastructure (see below).

## Needs a product decision, not a silent behavior change: AV-03, AV-04

Both are the vault's **documented, deliberate** design, not bugs the report itself treats as a
bypass of `execute()`:

- **AV-03**: a child vault's recorded EIP-1271 approval from a parent contract-signer is a vote
  cast once, not a live link to the parent's current state — the same "recorded, not re-queried"
  model `approvedHashes` already uses elsewhere in this contract. Changing that to revalidate the
  parent at execution time is a real semantic change (what does a recorded vote mean?) that other
  integrations may already depend on either way.
- **AV-04**: freeze stops the account's own outgoing calls; it was never meant to retroactively
  revoke a token allowance the account granted before the freeze, or to make the account lie about
  a hash it already signed (`isValidSignature` staying valid is *why* owners can still rotate a
  compromised key or withdraw a hash while frozen — see `FreezeGuard`'s own doc comment).

Recommendation: leave the behavior as-is and make the scope explicit in-product (what "freeze" does
and doesn't stop, surfaced in the UI and `docs/INCIDENT_RESPONSE.md`, not just in a code comment).
Flagging here rather than deciding unilaterally, since reversing either would change behavior other
integrations may rely on.
