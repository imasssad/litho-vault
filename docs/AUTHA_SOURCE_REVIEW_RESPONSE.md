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
   today, and each fix alone overflows that — even after narrowing all three to their smallest
   correct form, they cost 597 bytes together (590 over the limit). We tested lowering the global
   optimizer `runs` setting as a possible partial fix and can now rule it out on its own: even at
   the most size-aggressive setting (`runs: 1`), it recovers at most ~88 bytes, nowhere near the
   590 needed, while making every call on every deployed vault permanently more expensive in gas,
   forever, for every user. Fitting these needs a real size-reduction pass on the contract — we
   looked at extracting shared logic into a library, but that compiles to `DELEGATECALL`
   unconditionally (confirmed by the account's own "no DELEGATECALL in its bytecode" test, which
   we would never weaken to force this through); the viable direction is a genuinely separate
   helper *contract* reached by an ordinary `CALL` instead, which is real, separately-scoped
   engineering. **We need confirmation to scope and do that work** — AV-01 is High severity, so
   we'd prioritize it first either way.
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

## Designed, implemented and tested, but not shipped: AV-01, AV-02, AV-05 (contract size)

All three fixes are written, tested against the exact cited code paths (167 contract tests pass,
including a new one added for each fix), and confirmed to close their reported gap:

- **AV-01**: the exact PoC — an agent with a per-asset cap but no account-wide limit, moving funds
  through `transferAndCall` — now reverts at proposal time with a new `AgentUnaccountedCall`
  error, before the agent's call is ever recorded as approved.
- **AV-02**: `_tokenBalance` no longer silently reads 0 when `balanceOf` fails or returns malformed
  data. **While implementing this we found and fixed a second, more serious bug the straightforward
  version of this fix would have introduced**: because the account checks every limited asset's
  balance on *every* execution (not just ones that touch that asset — that is what catches outflows
  routed around the calldata the budget system decodes), a plain "revert if unreadable" makes the
  *first* limited asset that ever becomes unreadable (a token that gets upgraded to something
  broken, or self-destructs) revert every future execution forever, including the one proposal
  that would remove its limit — a permanent, unrecoverable freeze of the whole account, which is
  strictly worse than the bug being fixed. The shipped design instead only reverts when a balance
  that *was* readable at the start of a batch stops being readable by the end of it (the actual
  hidden-decrease case AV-02 is about); an asset that was never readable to begin with is simply
  left unmeasured, so the account stays governable and that limit can always be removed. A new test
  (`a balance that goes from readable to unreadable within one execution is caught, but does not
  brick the account`, `packages/contracts/test/06.policy-budget.test.ts`) exercises both halves of
  this directly.
- **AV-05**: narrowed from our original plan (self-call wrappers for both `setConfig` and `lift`)
  to just `configureFreeze`, a self-call wrapper for `FreezeGuard.setConfig` alone. `lift` ending a
  freeze early never makes another approval stale, so it needed neither the wrapper nor the delay —
  leaving it reachable directly, exactly as today, keeps the fix smaller and its existing tests
  untouched. A direct proposal call to `setConfig` is now refused in `propose()`'s target blocklist.

They still cannot be shipped: `LithoVaultAccount` compiles to **24,569 of the EIP-170-mandated
24,576-byte limit today — 7 bytes of headroom** (`npm run size -w @litho-vault/contracts`). Each
fix **individually** already overflows that: AV-02 alone (with the bricking-safe design above) is
63 bytes over, AV-01 alone 116 bytes over, AV-05 alone 397 bytes over; combined, 590 bytes over —
at the project's standard optimizer setting, and we re-confirmed lowering it further cannot close
this (see below). This was confirmed two ways: the sizing script, and the local Hardhat node
outright refusing to deploy the implementation (the EVM's own EIP-170 rejection, not a Solidity-level
revert) — we temporarily raised Hardhat's local size limit only to confirm the fixes' *logic* is
correct (167/167 tests pass); that override is not part of what's proposed to ship and has been
reverted.

Shipping any of these needs the implementation shrunk first. We tried extracting the largest piece
(the ERC-20 spend-decoding logic both AV-01 and the account's `propose()` path share) into a
Solidity `library` — which did recover enough space to fit all three fixes with room to spare — but
discovered this compiles to `DELEGATECALL`, *unconditionally*, for any externally-linked library
function regardless of whether it reads or writes state. The account's own test suite
(`packages/contracts/test/10.reentrancy-malicious.test.ts`, "the account bytecode has no
DELEGATECALL, CALLCODE or SELFDESTRUCT") caught this immediately, and we will not weaken that test
to force a fix through: it is exactly the invariant that makes this account's clone-of-one-fixed-
implementation design safe. We reverted the library approach in full. The viable direction is a
genuinely separate helper *contract* (not a `library`) called through an ordinary `CALL`, which
does not share storage or identity the way `DELEGATECALL` does — real, separately-scoped
engineering (a new immutable address wired through the constructor, factory, deploy/verify
tooling and every test fixture that deploys the account) that we'd scope and do on confirmation.
The three patches are saved and ready to ship once that headroom exists:
`packages/contracts/contracts/modules/AgentGuard.sol` (AV-01), `.../modules/PolicyGuard.sol` and
`.../modules/BudgetGuard.sol` (AV-02), `LithoVaultAccount.sol` (AV-05, plus the SDK/UI changes for
the new `configureFreeze` self-call — `packages/sdk/src/{calls,decode,freeze,migrate}.ts`,
`apps/mobile/src/components/freeze.tsx`, `packages/ui/src/screens/Freeze.tsx`).

**Tried and ruled out as a quick fix**: lowering the global optimizer `runs` setting. Measured
directly against the final (narrowed, bricking-safe) implementation, not assumed: `runs: 200`
(today's setting) → 590 bytes over; `runs: 100` → 508 over; `runs: 50` → 503 over; `runs: 20` → 449
over (the best result found); `runs: 1` → 478 over (worse than `runs: 20` — size vs. `runs` is not
monotonic). Even the best case recovers only ~88 bytes, nowhere near the 590 needed, while making
every function on every deployed vault measurably more expensive to call, forever, for every user —
not worth that permanent cost for a fix that still wouldn't fit. We also tried deduplicating
`propose()`/`execute()`'s nearly-identical signer-authorization check into one shared internal
function: at `runs: 200` it made the contract larger, not smaller — the optimizer was already
inlining that pattern as cheaply as the dedup could.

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
