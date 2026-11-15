# Response to the Autha source reviews (2026-11-02, 2026-11-13)

> **A record, dated 13 November 2026, not the current design.** Two things in it were overtaken:
> the `AgentUnaccountedCall` rule described under AV-01 was withdrawn the same day for breaking
> LEP100-15 conformance, and the figures are as measured then (24,562 bytes, 168 contract tests;
> today 24,501 and 184). What ships is in `docs/AGENT_INTEGRATION.md` and the contract source.

Two unsigned, AI-generated source reviews have been submitted against an Autha audit request. The
second (LV-SR-2026-11-13-R1) is handled in the section immediately below; the rest of this document
is the response to the first, which the second review quotes and builds on.

The first ("Thanos Vault / Litho Vault — Security source-code assessment for the requested Autha
audit process", dated November 2, 2026) was submitted against commit `f0f3dd47bcd3`. It is explicit
that it is **not** an Autha Audits certificate, could not install dependencies or run the test
suite, and did not verify deployed bytecode — its 8 findings are static-analysis claims, not
independently reproduced results. Each one was re-verified here by reading the cited source
directly (not by trusting the report) before any fix was written. Neither review is a signed
opinion, and neither should be presented as one.

## Second review: LV-SR-2026-11-13-R1 (13 Nov 2026)

> The reply we send back to the reviewer is `docs/AUTHA_REVIEW_REPLY_2026-11-13.md`. This section
> is the internal version of the same ground; the reply is the sendable one.

A second unsigned review arrived on 13 November, disposition **NOT APPROVED**, against artifact
`litho-vault-d7ddfd86966f.tar.gz`. It assessed the source **as of our 2 November response** — it
quotes that document's own statement that AV-01/AV-02/AV-05 were unshipped, and it could not
install dependencies, compile, or run a single test, so none of its three code findings reflect
what is in the repository now. Its `LV-01`/`LV-02`/`LV-03` are our `AV-01`/`AV-02`/`AV-05`.

| New ID | Our ID | Status now |
|---|---|---|
| LV-01 High (agent token outflow via undecoded calls) | AV-01 | **Fixed and shipped** before this review was written (commits `0cbed3a`, `e3b4535`) |
| LV-02 Medium (failed balance read suppresses measurement) | AV-02 | **Was still open — this review was right and we were wrong.** Now fixed properly (below) |
| LV-03 Medium (freeze settings bypass epoch/delay) | AV-05 | **Fixed and shipped** before this review was written |
| LV-04 Medium (nested EIP-1271 approvals persist) | AV-03 | Open decision — unchanged, still yours |
| LV-05 Medium (freeze is not a blanket quarantine) | AV-04 | Open decision — unchanged, scope already documented in-product |
| LV-06 Low (dependency exceptions expired) | new | **Fixed**, and it found two advisories we had no entry for at all |
| LV-07 Low (staging serves the app over plaintext HTTP) | new | **Fixed** |

### LV-02: the one that was genuinely still open

This is the finding worth reading carefully, because our first AV-02 fix did **not** close it and
we did not notice until this review made the direction explicit: *"If a failed **post**-read
follows a valid pre-read, the contract overestimates outflow rather than hiding it; the relevant
bypass is the opposite sequence."*

That is exactly backwards from what we had built. Our fix reverted when a balance went from
readable to unreadable (the safe direction, where nothing is hidden) and deliberately **skipped
measurement entirely** when the pre-batch read had already failed — which is the direction that
hides funds. We had reasoned ourselves into that exemption to avoid a bricking bug (a token whose
`balanceOf` breaks for good would otherwise revert every future execution, including the proposal
needed to remove its limit), and in doing so re-created the hole in a new shape.

We reproduced it first, as a test, before changing anything: with an account-wide cap of 10, a
token whose `balanceOf` fails at snapshot time and works again by the end of the batch moved 100
out and was charged nothing. The fix separates the two concerns properly:

- `_chargeSpends` now fails closed on an unreadable limited-asset balance on **either** side of the
  batch — no exemption, no sentinel escape hatch.
- The bricking case is handled where it actually belongs: a batch of nothing but self-calls moves
  no funds by construction, so the account skips the whole charge step for it. Dropping a broken
  token's limit is itself a self-call, so governance can always recover, and nothing that calls out
  of the vault is ever exempt.

Tests: `a limited token unreadable before the batch cannot hide an outflow either (LV-02)` (the
reproduction, inverted into an assertion that it must revert) and `a limited token whose balanceOf
fails blocks outgoing batches, but can still be governed away`. The second one replaces a test that
had previously asserted the fail-open behaviour as if it were intended — the review was right to
call that out as evidence of the bug rather than evidence against it.

This cost bytes we did not have (the account had 6 bytes of headroom). We found them by moving the
freeze-guard lookup out of the account and into `SpendOracle`, which already receives the AI guard
address and can read `freezeGuard()` from it: one fewer external-call site in the account's own
bytecode at identical cost. Final size at the time **24,562 bytes, 14 bytes of headroom** — more than before
this fix. 168 contract tests, 88 SDK, 14 launch and 35 indexer tests pass; every workspace
typechecks.

### LV-06 and LV-07

- **LV-06**: confirmed, and worse than the review could see — it could not run `npm audit`, we can.
  The gate was failing on **ten** high advisories, and two of them (`GHSA-rhr8-3pm8-cq29`,
  `GHSA-6qrw-m8cv-hcxf`, both node-forge ≤1.4.0) had no exception entry at all. We retried the
  upgrade rather than just renewing: a root override to node-forge 1.4.3 and decode-uri-component
  0.5.1 is still not applied by npm in this workspace, even after deleting `package-lock.json` and
  resolving from scratch, so the upgrade remains blocked on Expo's own pins and not on a missing
  release. All ten now carry a dated, re-verified entry expiring 2026-12-11. Worth being explicit
  about `GHSA-6qrw-m8cv-hcxf`, since "RSA signature forgery" reads alarmingly: it is not in the
  custody path. Vault approvals are secp256k1/EIP-712 through ethers; node-forge is reached only by
  build-time Expo CLI tooling, and no app, extension, desktop or service code imports it.
- **LV-07**: confirmed and fixed. `deploy/staging/Caddyfile`'s catch-all `http://` block served the
  full app and the indexer over plaintext on the raw server IP. It now answers with a plain-text
  HTTPS-only notice and nothing executable — no app, no API, no wallet surface — keeping
  reachability for a pre-DNS smoke test. Caddy is not installed in our build environment, so this
  one is reviewed but not machine-validated; it wants a `caddy validate` on the staging host.

### Where we disagree with the framing, not the findings

The report treats the 24,569-byte size claim as "documentary evidence only" and every gate as NOT
VERIFIED. That is fair given it could not install dependencies — but all of it is reproducible from
the repository with `npm ci && npm run compile -w @litho-vault/contracts && npm test` and
`npm run size -w @litho-vault/contracts`. The blocker on their side was
`@openzeppelin/contracts@5.0.2` missing from an offline cache, not anything absent from the
archive. For the retest we should ship a build manifest plus a prebuilt artifact set so none of
this depends on their network.

We agree with the release framing: these are immutable contracts, so the fixes above need a **new
account implementation and factory deployment plus a migration**, not just a merge. That work is
not done and is the real remaining gate.

## What we need a decision on

Everything that could be shipped without a product call has been. Three things are waiting:

1. **Redeploy and migrate (the real gate)**: every contract fix above — AV-01/LV-01, AV-02/LV-02,
   AV-05/LV-03 — is in the source, tested and size-compliant, but the deployed clones are
   immutable. Existing vaults are only protected once a **new account implementation and factory
   are deployed and accounts migrate to them**. **We need a go-ahead on that deployment and
   migration**, including whether to pause or narrow agent permissions on existing mainnet vaults
   in the meantime (the 13 Nov review's P0 asks for exactly that, and the LV-01 preconditions —
   an agent with an allowlisted opaque selector — are checkable per vault).
2. **AV-03/AV-04 (freeze and nested-vault semantics)**: both are the vault's deliberate, documented
   design, not bugs the report itself calls a bypass. We've shipped the documentation half of AV-04
   (the UI and incident playbook no longer overclaim what freeze stops). **We need a decision on
   whether either behavior should actually change** — see the recommendation below; our default is
   to leave both as-is. The second review restates these as LV-04/LV-05 and likewise asks for an
   explicit, recorded decision rather than a code change.
3. **"Utilize Lithosphere's multi-VM features"**: the README documents, as of 2026-10-15, that a
   native Lithic/LithoVM deployment isn't possible yet — missing production compiler/runtime
   identities, the enabled native execution interface, the deployment transaction format and the
   verification procedure, all from the chain team. **We need to know if anything has changed on
   the chain side** (a doc, an announcement, contacts) since then; otherwise this stays blocked on
   Lithosphere, not on us.

Also: the dependency audit exceptions in `.github/audit-exceptions.json` had all expired (10 and 11
November), so CI was failing until 13 November, when we re-verified each one, added the two
node-forge advisories that had no entry at all, and set them to expire 2026-12-11 — see LV-06
above for what was retried and why the upgrade is still blocked. Renewing a waiver is a risk
acceptance; **tell us if you would rather we drop the mobile app's Expo tooling from the audited
dependency set instead**, which is the only way to remove these entirely before Expo moves its
pins.

## Findings

| ID | Severity | Claim | Verified | Status |
|---|---|---|---|---|
| AV-01 | High | Agent asset limits miss outflows through selectors `_tokenSpend` doesn't decode (e.g. ERC-1363 `transferAndCall`) when the asset has no account-wide limit | Confirmed | **Shipped** |
| OP-01 | High | The mainnet release gate accepted a nonempty `auditor` string as if it were audit-equivalent | Confirmed | **Shipped** |
| AV-02 | Medium | `_tokenBalance` reads 0 rather than reverting when `balanceOf` fails, hiding a restricted token's real balance change | Confirmed | **Shipped** |
| AV-03 | Medium | A recorded EIP-1271 contract-signer approval isn't revalidated against the parent if the parent later revokes it | Confirmed | Needs a product decision (below) |
| AV-04 | Medium | Freeze doesn't invalidate already-approved EIP-1271 hashes or preexisting ERC-20 allowances | Confirmed; the report itself calls this intentional, documented behavior, not a bypass | Scope documented (**shipped**); whether to change the behavior needs a decision (below) |
| AV-05 | Medium | A direct proposal call to `FreezeGuard.setConfig`/`lift` gets only the ordinary payment delay and no epoch bump, unlike every other admin change | Confirmed | **Shipped** |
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

## Shipped: AV-01, AV-02, AV-05 (previously blocked on contract size)

All three fixes are written, tested against the exact cited code paths (167 contract tests pass,
including a new one added for each fix), and now shipped — including the separate size-reduction
engineering this needed, now done:

- **AV-01**: the exact PoC — an agent with a per-asset cap but no account-wide limit, moving funds
  through `transferAndCall` — reverts at proposal time, before the agent's call is ever recorded
  as approved. **The `AgentUnaccountedCall` rule described here was withdrawn** the same day, for
  breaking LEP100-15 conformance, and replaced first by a precondition on `setAgentAssetLimit` and
  then — after Autha LVT-01 showed that a setter precondition is not an invariant — by the
  accountability rule in `helpers/SpendOracle.sol`, which decides it on every agent proposal. The
  error is now `AgentCallNotAccountable`. See `docs/AGENT_INTEGRATION.md`, "What an agent may call,
  and why", for what ships; this document records the reasoning of 13 November and is not the
  current design.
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

### The contract-size fix: a shared helper contract, not a library

`LithoVaultAccount` compiled to 24,569 of the EIP-170-mandated 24,576-byte limit before any of
these — 7 bytes of headroom — and all three fixes together cost 597 bytes, 590 over. We first
tried extracting the largest shared piece (the ERC-20 spend-decoding logic both AV-01 and
`propose()` use, plus the EIP-712 call-hashing `propose()` also needs) into a Solidity `library`,
which recovered enough space to fit everything with room to spare — but discovered this compiles
to `DELEGATECALL`, *unconditionally*, for any externally-linked library function regardless of
whether it reads or writes state. The account's own test suite
(`packages/contracts/test/10.reentrancy-malicious.test.ts`, "the account bytecode has no
DELEGATECALL, CALLCODE or SELFDESTRUCT") caught this immediately, and we never weakened that test
to force a fix through: it is exactly the invariant that makes this account's clone-of-one-fixed-
implementation design safe. We reverted the library approach in full.

The fix that shipped instead: `SpendOracle`, a new, ordinary, stateless **contract**
(`packages/contracts/contracts/helpers/SpendOracle.sol`) — never a Solidity `library` — deployed
once and wired into `LithoVaultAccount` through a third immutable constructor argument, the same
pattern already used for the AI and recovery guards. The account reaches it with an ordinary
`CALL`, which shares neither storage nor identity with the caller, so the no-DELEGATECALL
invariant holds exactly as before (still checked by the same test, now against the real shipped
code). It also folds the call-count bound, the shared-guard target blocklist and the
`FreezeGuard.setConfig` check into the *same* external call as the spend count, since all three
already have to walk every call in the batch — a second external call per proposal would have
cost more than any one of them saved. This needed updating every place that deploys the account
(it now takes one more constructor argument): the factory/launch deploy and verify tooling, every
Hardhat and Playwright test fixture, and the SDK's own test setup — all updated and passing.

Two things were measured and explicitly ruled out as inferior to the helper-contract approach,
rather than assumed:
- **Lowering the global optimizer `runs` setting.** Tested against the final implementation:
  `runs: 200` (the project's setting) → 590 bytes over; `runs: 100` → 508 over; `runs: 50` → 503
  over; `runs: 20` → 449 over (the best result found); `runs: 1` → 478 over (worse than `runs: 20`
  — size vs. `runs` is not monotonic). Even the best case recovers only ~88 bytes, nowhere near
  the 590 needed, while making every function on every deployed vault measurably more expensive to
  call, forever, for every user. Not used.
- **Deduplicating `propose()`/`execute()`'s nearly-identical signer-authorization check** into one
  shared internal function: at `runs: 200` it made the contract larger, not smaller — the
  optimizer was already inlining that pattern as cheaply as the dedup could. Not used.

The final implementation (`LithoVaultAccount` + `SpendOracle` + all three fixes) compiles to
**24,570 bytes — 6 bytes of headroom** (`npm run size -w @litho-vault/contracts`), confirmed two
ways: the sizing script, and the local Hardhat node accepting the real deployment (no size
override of any kind — that only existed transiently while debugging and was never part of what
shipped). That headroom is thin: a future change to this contract should re-run the size check
early, not as an afterthought.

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
