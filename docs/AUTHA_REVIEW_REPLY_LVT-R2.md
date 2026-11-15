# LVT-R2 — response to AUTHA-LVT-R1-20261115

**To:** the reviewer of record, Autha · **Re:** disposition `AUTHA-LVT-R1-20261115`, NOT ACCEPTED
(1 High, 1 Medium, 4 Low open in the fixed build) · **From:** Litho Vault engineering

We accept the disposition. Every finding in LVT-R1 is answered below against the acceptance
criterion you set for it in Section 8, with the test that holds it and the file it is in. One
criterion is **not met** — the chain-9005 agent scan — and we say so plainly rather than
submitting around it.

Each answer names a test rather than a commit on purpose: this repository squashes a branch into
one commit on merge, so per-change hashes would not resolve from the bundle you are given.
`source/COMMIT.txt` names the commit this package was built from, the bundle beside it carries it,
and every test named below runs from that tree.

Nothing here asks for a deployment, a migration or a public attestation.

## 1. Intake format

| Required (Section 8) | In this package |
|---|---|
| A Git bundle naming the head commit | `source/litho-vault.bundle` and `source/COMMIT.txt`. Clone the bundle and check `HEAD`; the tree in `source/` is `git archive` of the same commit |
| A sidecar SHA-256 | `<package>.zip.sha256`, beside the archive, not inside it |
| A SHA256SUMS covering every file | `SHA256SUMS` at the package root |
| The build fingerprint | `build/fingerprint.txt`, and the package's own README compares its sources digest against the deployed record and says whether they differ |
| `agent-scan.json` from chain 9005, with the block it read at | **Not supplied.** See §3 |

O-01 is closed by the first four rows. The package also no longer claims the contracts in it are
the deployed ones — they are not, and the README now computes that comparison instead of asserting
it.

## 2. Findings

### LVT-01 (High) — an agent may call a target with anything

*Your criterion: Attacks A and B refused unless an explicit, reviewed opaque opt-in is set;
conformance stays 108/108; documentation corrected; mainnet scan supplied and agents narrowed.*

The R2 fix was wrong about Attack B and you were right to reproduce it: a balance check let a
router through. The allowlist is now a **level**, not a boolean
(`AgentGuard.setAgentTarget(agent, target, uint8 level)`):

| Level | Meaning |
|---|---|
| 0 | The agent may not call the target |
| 1 | The agent may call it, for calls the vault can account for |
| 2 | The agent may call it with any calldata, and the agent's caps do not bound what it moves |

The rule is in `SpendOracle._requireAccountable`, applied to every agent-proposed call: `transfer`
and `transferFrom` pass; `approve` and `increaseAllowance` are refused outright, which is Attack B;
anything else needs either an account-wide limit on the target (so the measured-outflow guard
catches it) or level 2. Level 2 takes a self-call of its own, which bumps `configEpoch` and so
voids every pending proposal.

Both of your attacks, and the two cases that show the opt-in is real, are shipped as regressions in
`packages/contracts/test/15.autha-r2.test.ts`:

- *Attack A: `transferAndCall` moves the whole balance of an uncapped, unmeasured asset*
- *Attack B: a router pulls an uncapped asset through a standing allowance*
- *level 2 is what lets a router through, and it is a decision of its own*
- *an account-wide limit still catches what level 2 stops bounding*

Conformance is **108 passed, 0 failed, 108 vectors** — unchanged. `LithoVaultAccount` is 24,501
bytes (75 bytes of headroom); the logic went into `SpendOracle` because the account's bytecode, not
our preference, is the constraint. Documentation is corrected in `AGENT_INTEGRATION.md`, including a
*What this does not close* section that states the remaining opening in plain words: level 2 on a
target the vault has an allowance to, closed by an account-wide limit.

**The mainnet scan is not supplied.** §3.

### LVT-02 (Medium) — a frozen vault still signed new hashes

*Your criterion: the attack and its variant fail with `AccountFrozen`; withdrawing a hash still
works while frozen; banner, freeze card and playbook match the behaviour.*

`FreezeGuard.blocks()` now refuses a queued `approveHash(bytes32,bool)` with `approving = true`
while a freeze is active, and only that direction. Withdrawing a hash takes authority
away, so it stays available — that is what makes the freeze useful against a signature already
given. Tests: *a queued approveHash cannot execute while frozen* and *withdrawing a hash still
works while frozen, because it only takes authority away*.

The product text now matches: `USER_GUIDE.md` and the freeze card list what a freeze blocks and
what it does not, and `INCIDENT_RESPONSE.md` carries the corrected scope.

### LVT-03 (Low) — lifting a freeze takes only the default delay

*Your criterion: a configurable delay through a wrapper, or the limitation documented; playbook
corrected.*

Documented, not wrapped. A wrapper would add a contract to the trusted set to express
something the owners can already get by setting the default delay, and we would rather not grow
that set for it. `INCIDENT_RESPONSE.md` now says what the lift actually waits for, and the playbook
no longer says it is undelayed.

### LVT-04 (Low) — one unreadable limited token blocks every payment

*Your criterion: the consequence documented; optionally a protective removal.*

Documented, with the number that matters: up to the `setAssetLimit` delay, which is 14 days under
the High Security preset. `INCIDENT_RESPONSE.md` gains an LVT-04 playbook entry saying
what to do when it happens. We did not add the protective removal: it is a new path that takes an
asset out of the measured set, and we are not adding one under time pressure in the same round that
closes a High.

### LVT-05 (Low) — the extension bridge trusts page script

*Your criterion: the claim corrected, and the default origin pinned to one Litho Vault operates, or
signing moved out of the page's reach.*

The comment claiming page scripts cannot interfere was false and is gone; the bridge's trust model
is now stated as it is, and the default origin is pinned to one we operate.

### LVT-06 (Low) — an Electron advisory the gate cannot see

*Your criterion: Electron ≥ 44.9.1, and the gate covers it; `decode-uri-component` reachability
recorded.*

Electron is **44.11.3**. The gate was blind to it because Electron is a devDependency that ships in
the desktop build, so `npm audit --omit=dev` never saw it; `scripts/audit-gate.mjs` now runs a
second pass over `SHIPPED_DEV_PACKAGES`.

You were also right about `decode-uri-component`: our record said build-time only, and it is
runtime-reachable in the mobile bundle through `expo-router`'s deep-link path. We had checked the
web, extension and desktop bundles and not the mobile one. The record is corrected, and the
mechanism that let a wrong sentence sit there is addressed below.

### O-04 — the LV-03 refusal had no shipped test

Shipped: *Autha O-04 — a direct `FreezeGuard.setConfig` proposal is refused*. Your
mutant M06 no longer survives our suite.

### O-03, O-05, O-01 — drift, wording, intake

O-03: the figures in `AUDIT_HANDOFF.md`, the README and `AUTHA_SOURCE_REVIEW_RESPONSE.md` are
measured and agree with this package's results — 184 contract tests, 108 conformance vectors,
`LithoVaultAccount` at 24,501 bytes — the withdrawn `AgentUnaccountedCall` rule is no longer
described as shipped, and the expired exceptions are gone. O-05: the "always measured" comment on native LITHO overstated it and
now says what the code does. O-01: see §1.

## 3. What is not met: the chain-9005 scan

Your LVT-01 criterion requires `agent-scan.json` from chain 9005 and agents meeting the
precondition narrowed or revoked. **We have not run it.** Our build environment's network policy
denies `rpc-mainnet.litho.ai`, and we are not going to characterise live custody exposure from an
unexecuted script.

What we did instead was make the scan trustworthy, because preparing this submission we found it
would not have worked:

> The LVT-01 fix removed `agentTargetAllowed` and widened `AgentTargetSet` from a bool to a level.
> `scripts/audit-agent-selectors.mjs` took both from this repository's build artifacts, so pointed
> at chain 9005 — which runs v1.0.1 — the view call throws, and the log filter's topic0 matches
> none of v1.0.1's `AgentTargetSet` logs. The second failure is the dangerous one: it reads as a
> vault with no target allowlist rather than as an error, so the scan would have reported mainnet
> clean for the wrong reason.

The scanner now probes the deployed account for whichever shape it has, from signatures written out
explicitly rather than whatever the checkout compiles, and exits 2 if an account answers neither —
a clean exit has to mean the chain was read. `packages/launch/test/agent-scan.test.ts` drives it
against a local chain carrying each shape and asserts on the report it writes; run against the
previous script it fails with `vault.agentTargetAllowed is not a function`, which is what pointing
it at mainnet would have done.

The report also now carries the shape it read and each target's level, because on the fixed build
only level 2 puts an opaque call within reach — level 1 is refused before the call runs, and
reporting it would be a false alarm.

The command, unchanged:

```
LITHO_RPC_URL=https://rpc-mainnet.litho.ai node scripts/audit-agent-selectors.mjs --json agent-scan.json
```

We will supply the output, with its `headBlock`, as soon as it is run from a host with that route,
and we remain glad to run it under observation. Until then LVT-01's criterion is **partly met**:
the build refuses both attacks, the inventory of live exposure is still outstanding.

## 4. On "many issues"

Three of the corrections in this round were to claims of ours, not to code: the zod reachability
sentence, the `decode-uri-component` record, and the audit package's assertion that its contracts
were the deployed ones. A fourth was the scanner above. The pattern is the same each time — a
statement that was true when written, or true of what we checked, left standing as though it had
been verified.

So the checks now derive what they used to assert:

- `scripts/audit-reachability.mjs` derives each accepted advisory's dependency paths from
  `package-lock.json` and fails when they change, instead of a sentence in a `reason` field. It
  follows satisfied peer edges, which is how `abitype` reaches `zod` — the route our prose missed —
  and it records that `zod` reaches five workspaces, not the one npm's deduplicated tree printed.
- The audit package computes the deployed-versus-current comparison rather than claiming it.
- The agent scanner is driven by a test against both deployed shapes.

## 5. Position on the deployed chain and on migration

Unchanged and not being argued: chain 9005 runs v1.0.1 from `fbc5bae`, which carries LV-01, LV-02
and LV-03 open, plus LVT-01, LVT-02 and LVT-03. None of the fixes above is deployed. We are not
asking for migration approval in this round, and we accept that a migration package needs its own
review — new addresses, the deployment record and the planner.

The operational steps you named stand: run the scan, narrow or revoke any agent that meets the
precondition, and the freeze copy is corrected in this package.
