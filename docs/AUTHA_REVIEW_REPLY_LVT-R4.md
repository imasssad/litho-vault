# LVT-R4 — response to the accepted-with-conditions disposition

**To:** the reviewer of record, Autha · **Re:** LVT-R4 disposition (2026-11-21), ACCEPTED WITH
CONDITIONS on commit `9daeb335` — zero Critical, High or Medium open; LVT-11 and LVT-12 (Low) new;
conditions C-1 to C-5 before any deployment, vault creation or migration · **From:** Litho Vault
engineering

We accept the disposition and the conditions. This reply answers the C-1 condition: both new Lows
are fixed, with the test that holds each and the file it is in. C-2 to C-5 are answered as status,
not as claims of completion, because each of them is about something that has not happened yet.

As in LVT-R2, each answer names a **test** rather than a commit: this repository squashes a branch
into one commit on merge, so per-change hashes do not resolve from the bundle you are given.
`source/COMMIT.txt` names the commit the package was built from, and every test named below runs
from that tree.

The package this reply travels in names its own identity, so that this document does not go stale
against it: `README.md` at the root of the archive gives the package name, the commit and the build
time, `source/COMMIT.txt` gives the commit on its own, `build/fingerprint.txt` is the authority for
the compiler settings and the sources SHA-256, and the `.sha256` file beside the archive is the
checksum of the archive itself. Where this reply quotes a figure, that file wins.

The contract sources are **byte-identical to the C-1 round described below** — `git diff` over
`packages/contracts/contracts` between that round and the commit this package is built from is
empty — so §1 and §2 answer the conditions on exactly the contracts in the archive.

**Nothing in this package is deployed, and nothing in it is approved.** The approval record in
`docs/approvals-mainnet-9005.json` approves commit `ae94dbf83336`, not this one. Mainnet (chain
9005) still runs the previously deployed contracts. The passing checks below are our own tests;
they are evidence for you to weigh, not a substitute for your review.

## 1. LVT-11 (Low) — the ERC-404 `transferFrom` third-word ambiguity

**Your finding.** On a hybrid token in the ERC-404 pattern — which answers `decimals()` and so
presents as an ERC-20 — the third word of `transferFrom` is an NFT identifier, not an amount. The
LVT-08 rule read that word as an amount, so "decoded and charged" could charge one base unit for a
movement of a whole unit, and no probe the contract or the SDK can afford distinguishes the two
cases.

**What we did: your recommended fix, taken outright.** `transferFrom` is removed from the level-1
agent set **entirely**, at both doors — `modules/AgentGuard.sol` at the approval door and
`helpers/SpendOracle.sol` at the proposal door, which must accept and refuse identical sets. The
selector constant is gone rather than special-cased, and `_storedCallShape` (which existed only to
recover the `from` word) is reduced to `_storedSelector`. There is no longer any
from-is-the-vault refinement to get wrong: `transferFrom` takes the owners' explicit level-2
opt-in like every other non-`transfer` call. At level 2 a decoded `transferFrom` is still
**measured** against the agent's caps by the spends loop — the fix narrows what is reachable
without a human decision, it does not stop accounting for it.

Removing the stored-shape assembly left the account at **24,483 bytes of 24,576 (93 spare)**.

**The test that holds it.** `packages/contracts/test/20.autha-lvt-r3.test.ts` —
*"P4's shape: EVERY transferFrom is refused at level 1, the vault's own included (LVT-11)"*. The
case name is deliberate: the vault's own `from` is refused too, so the test fails on the previous
code, which permitted exactly that.

**Tooling.** The SDK's ERC-165 NFT probe leaves the agent scanner for the same reason it left the
contract — it cannot tell the two token shapes apart affordably. The scanner still reports every
`transferFrom` target as a finding; on a deployed twin-rule build only level ≥ 2 targets are
reachable. Held by `packages/launch/test/agent-scan.test.ts`, *"the LVT-08/LVT-11 shapes:
transferFrom is a finding everywhere, reachable only off the fixed rule"*.

**What this does not close.** A level-2 `transferFrom` on a hybrid token is still charged by
amount, because that is the only reading available; the control there is that a human chose the
target at level 2. We state this rather than imply the ambiguity is gone.

## 2. LVT-12 (Low) — a same-batch registry swap fooling the upgrade review

**Your finding.** The upgrade review compared a proposal's registry claims against whatever
registry *the same batch installed*, so an attacker's own registry could vouch for an attacker's
implementation and the report would read "published, guards kept" — and your LVT-H11 harness
showed a mimic implementation echoing the vault's own guard getters.

**What we did.** The reference registry is now the **chain's release registry**
(`PUBLISHED_DEPLOYMENTS[chainId].registry`), and failing that the registry **the vault had before
the batch** — never one the proposal itself installs. A same-batch install of any other registry
raises the danger `upgrade-foreign-registry`, and nothing else is reported for that entry: no
"published" answer, no guard comparison. A registry a proposal installs says whatever its deployer
wanted it to say, so it is treated as absence of evidence, not as evidence. `decode` flags
`registry-foreign` on known chains, and `PendingUpgradeCheck` gained an explicit
`foreignRegistry` field so a caller cannot read a silent `published: null` as reassurance.

Files: `packages/sdk/src/migrate.ts` (reference registry and the flag),
`packages/sdk/src/review.ts` (the danger), `packages/sdk/src/decode.ts` (`registry-foreign`).

**The tests that hold it.** `packages/sdk/test/upgrade-review.test.ts` —
*"a same-batch swap to a self-made registry is danger, never 'published' (Autha LVT-12)"*, which
asserts the warning is present **at level `danger`**; paired with its control,
*"installing the registry the vault already enforces still reviews normally (LVT-12 control)"*,
which asserts the warning is **absent** there. The pair is what makes the fix falsifiable rather
than a blanket refusal of all registry changes.

**One tooling defect found and fixed in the same round.** The address publisher that generates
`deployments.ts` did not emit the `registry` field it now needs, so a regeneration silently deleted
it. The generator was corrected (`packages/launch/src/publish.ts`), and regeneration is now
byte-identical — which matters for C-2: without it the reproducible build would have drifted on
the very file this fix depends on.

## 3. Conditions

| | Condition | Status |
|---|---|---|
| **C-1** | LVT-11 and LVT-12 fixed before deploy | **Answered by this package** — §1 and §2 |
| **C-2** | Reproducible-build record at the release commit | **Not yet due.** No release commit exists; nothing is deployed. `build/fingerprint.txt` in this package is the record for this commit (50 sources, `7a8c9168…ef8293c`, solc 0.8.36, EVM Paris, optimizer 200, viaIR) and is the format we will produce at the release commit |
| **C-3** | Agent scan plus a separately reviewed migration plan before migration | **Not yet due.** `agent-scan.json` is in this package at head block 14,946,527. `docs/MIGRATION_PLAN.md` now records two holds: no batch moves without your C-3 review, and the **LAX admin vault is never migrated as part of a batch** — it comes to you on its own first, at its owner's instruction |
| **C-4** | Focused review plus mutation testing of any later account change | **Accepted as governing.** Two such changes are already queued and deliberately **not** in this package — see §5 |
| **C-5** | The v1.2.0 factory creates no vaults | **NO LONGER HELD — lifted 2026-12-09 by the owner, before you verified a release carrying the C-1 fixes.** It held until then: the chain-9005 scan at head 14,946,527 found seven vaults, all seven created by the v1.0.1 factory and none by v1.2.0's. The clients enforced it, since the factory has no owner and no pause; that entry has been removed from `packages/sdk/src/holds.ts`, so the web, desktop, extension and mobile apps now create vaults on the v1.2.0 factory. **This is a departure from the condition as written, taken knowingly.** See §3.1 |

### 3.1 C-5 lifted before verification

On 2026-12-09 the owner instructed that new vault creation be enabled on all clients, without
waiting for a release that Autha has verified. The hold entry has been removed from
`packages/sdk/src/holds.ts` and the four clients create vaults on the chain-9005 v1.2.0 factory
`0xE9A9532a5d2504bA2C431ED7fEE3d29dcfe706a7` from that date.

Stated plainly, because the record should not be ambiguous about it:

- **Autha did not agree to this and was not asked.** C-5 is departed from, not satisfied. Nothing
  here should be read as the condition having been met or waived by the reviewer.
- **What changed is new custody only.** The contracts were already deployed and verified; the
  seven existing vaults still run v1.0.1 and are unaffected either way.
- **The risk accepted** is that vaults created from this date sit on a factory whose C-1 round
  (LVT-11 and LVT-12 fixes, answered in §1 and §2 of this document) the reviewer has not verified
  in a released build.
- **Nothing on chain enforced the hold.** The factory has no owner and no pause, by design, so the
  hold was only ever a client-side undertaking. Removing it is immediately effective for every
  user on an updated client, and vaults created in the meantime cannot be un-created.

C-1 to C-4 are unaffected by this and stand as stated above.

## 4. Observations from R4

- **O-11** — `LV-SR-2026-11-15-R2` is re-attributed as **our own internal self-review**, not an
  Autha review, in the three documents that misfiled it. It was our error and the correction is in
  the documents a reader meets first, not a footnote.
- **O-19** — the agent screen's execute checkbox now reads **"May call execute() directly"**, with
  the LVT-09 policy stated beside it: once a proposal has its quorum and its timelock has run, the
  trigger is permissionless by policy, so restricting a signer's execute right governs only that
  signer calling `execute()` under their own identity. The old label sold a control that does not
  exist.
- **O-01** — the packaging observation. Our side produces exactly one artifact, the zip named
  above, with its SHA-256 beside it; the `SHA256SUMS` manifest inside covers every file. If what
  reached you previously was loose files rather than the archive, that was a handling failure on
  our side of the hand-off and not a difference in what we built.
- The app's **"Execute with approvals"** path now honours `review.blocked`, so a client-side
  refusal cannot be walked past by taking the signatures route.

## 5. What is deliberately NOT in this package

Work has landed since the C-1 fixes, and `source/` is the whole repository at the build commit, so
some of it **is in the archive**. We would rather tell you what is in there and is not part of this
submission than ship a selectively pruned tree you could not reproduce from a real commit:

- **Native LithoVM ("Lithic") support** in the SDK, app and indexer: gateway call encoding and
  decoding, balances, a send path, token-list verification and gateway-log ingestion. It changes
  **no contract** — see the byte-identical statement above — and is off-chain only. It is **not part
  of the C-1 submission** and we are not asking you to review it here; it will come to you as its
  own submission. We flag it because it is in `source/`, not because it bears on these conditions.
  The one part of it that will be a contract change — bounding Lithic spends, per the note at the
  end of this section — is a C-4 round and is not written yet.
- **Per-signer permissions for human signers** — specified in `docs/DESIGN_SIGNER_PERMISSIONS.md`
  and **not implemented**. It is an account change, so it is a C-4 round, with the mutation tests
  C-4 asks for. Measured honestly: the straightforward implementation does not fit under EIP-170
  (25,058–25,132 bytes against the 24,576 cap), so the round has to choose where the space comes
  from before it writes the feature.

**One property of the deployed contracts that we found while building the off-chain Lithic support,
and that you should have even though no code for it is in this package.** A vault can hold and move
native LithoVM tokens today, because such a transfer is an ordinary EVM call to the gateway at
`0x…f000`. But **no asset limit and no agent cap can bound those balances**: the gateway rejects
`STATICCALL` and burns the gas, so neither the contract nor an oracle can read such a balance
inside a transaction, and the balance-delta measurement the limits rely on is unavailable in
principle rather than unimplemented. Lithic holdings are therefore bounded only by quorum, timelock
and freeze. Bounding them is the SpendOracle change referred to above as a C-4 round; we are not
treating it as closed, and we would rather you hear it from us now than find it.

## 6. Position

We are not asking for sign-off in this reply. We are asking you to verify C-1 on this package. We
will not deploy, create a vault or migrate one until you have — and when a release commit exists,
C-2's record comes to you in the same format as `build/fingerprint.txt` here.
