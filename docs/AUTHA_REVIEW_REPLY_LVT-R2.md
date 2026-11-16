# LVT-R2 — response to AUTHA-LVT-R1-20261115

**To:** the reviewer of record, Autha · **Re:** disposition `AUTHA-LVT-R1-20261115`, NOT ACCEPTED
(1 High, 1 Medium, 4 Low open in the fixed build) · **From:** Litho Vault engineering

We accept the disposition. Every finding in LVT-R1 is answered below against the acceptance
criterion you set for it in Section 8, with the test that holds it and the file it is in.

Two things have changed since this reply was first drafted, and both change an answer we gave you.
The chain-9005 agent scan, the one criterion we had marked not met, **has now been run**: §3 gives
its result and the block it read at. And v1.2.0 is now deployed on chain 9005 and verified against
it, which §5 sets out — along with what that does not mean for the vaults already there.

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
| `agent-scan.json` from chain 9005, with the block it read at | **Supplied.** `agent-scan.json` at the package root; it carries the head block it read at, and is the authority for it. See §3 |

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

**The mainnet scan is supplied**: chain 9005, six vaults across both factories, no agent holding
an opaque selector, so no agent met the precondition and none needed narrowing. §3.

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

## 3. The chain-9005 scan

Your LVT-01 criterion requires `agent-scan.json` from chain 9005 and agents meeting the
precondition narrowed or revoked.

The scan has been run. **No vault on chain 9005 has an agent holding an opaque (undecodable)
selector.** The precondition is met nowhere, so no agent needed narrowing or revoking.

It ran as `.github/workflows/agent-scan.yml`, read-only, against `rpc-mainnet.litho.ai` — no key
is given to that workflow and it signs nothing. The scan is also scheduled, so the block it reads
at advances; rather than restate a number here that a later run would contradict, the figures below
are read from the `agent-scan.json` supplied with this package, which is the authority for them.

| | |
|---|---|
| Head block read at | the `headBlock` in the supplied `agent-scan.json` |
| Factories scanned | 2 |
| Distinct vaults found | 6 |
| Agents holding an opaque selector | 0 |
| Vaults meeting the full precondition | 0 |
| Exit code | 0 |

| Factory | Record | From block | Vaults |
|---|---|---|---|
| `0x9842b6449764Fe12b277aA5E46f57a4E0Ee541c4` (v1.0.1) | `deployments/mainnet-9005.json` | 12,525,735 | 6 |
| `0xE9A9532a5d2504bA2C431ED7fEE3d29dcfe706a7` (v1.2.0) | `deployments/mainnet-9005-v1.2.0.json` | 14,610,803 | 0 |

One thing in that table is worth stating rather than leaving to be noticed. **Every live vault was
created by the superseded factory; the current one has created none.** A scan that read only the
newest deployment record — the obvious thing to do, and what ours did until we fixed it — would
have walked a factory with no vaults, found nothing, and reported the chain clean. That pass would
have been indistinguishable from this one and worth nothing. The scanner now reads every record the
chain carries, each factory from its own deploy block, and the report names the factories it walked
so its coverage can be checked rather than taken on trust.

### Why this scan is worth more than the script that preceded it

We did not get this answer on the first attempt, and the failures are instructive about the tool
rather than about the chain.

First, the scanner would have read mainnet with the wrong ABI:

> The LVT-01 fix removed `agentTargetAllowed` and widened `AgentTargetSet` from a bool to a level.
> `scripts/audit-agent-selectors.mjs` took both from this repository's build artifacts, so pointed
> at chain 9005 — which runs v1.0.1 — the view call throws, and the log filter's topic0 matches
> none of v1.0.1's `AgentTargetSet` logs. The second failure is the dangerous one: it reads as a
> vault with no target allowlist rather than as an error, so the scan would have reported mainnet
> clean for the wrong reason.

It now probes the deployed account for whichever shape it has, from signatures written out
explicitly rather than whatever the checkout compiles, and exits 2 if an account answers neither.
`packages/launch/test/agent-scan.test.ts` drives it against a local chain carrying each shape; run
against the previous script it fails with `vault.agentTargetAllowed is not a function`, which is
what pointing it at mainnet would have done.

Second, the first real run against chain 9005 **stopped without a report**:

```
chain 9005  head 14618440  factory 0x9842b644...  (mainnet-9005.json)
scan did not complete: eth_getLogs failed for 12525735-12575734: could not coalesce error
```

It reached the node and then asked for 50,000 blocks of logs, which that node refuses. It exited 2
and reported nothing, rather than reporting a chain it had not read — the behaviour we would want,
but not an answer. The span was a guess; a node's cap is not advertised. A refused range is now
halved and retried until it fits, so the scan finds the limit itself. Narrowing stops at a single
block: if one block still fails, that is a real error and the scan stops, because quietly skipping
a range would under-report, which is the failure the whole script exists to avoid.
`packages/launch/test/log-range.test.ts` holds that arithmetic to the property that matters — the
range is covered exactly once, with no gap and no overlap — and requires a node that refuses
everything to make it throw rather than return empty.

The report carries the shape it read and each target's level, because on the fixed build only
level 2 puts an opaque call within reach — level 1 is refused before the call runs, and reporting
it would be a false alarm.

The command, unchanged:

```
LITHO_RPC_URL=https://rpc-mainnet.litho.ai node scripts/audit-agent-selectors.mjs --json agent-scan.json
```

The scan is also scheduled weekly from the same workflow. The precondition is a property of how
vaults are configured, not of the build, so a clean scan today says nothing about next month, and
we would rather this answer kept itself current than go stale the day after we sent it to you.

LVT-01's criterion is now **met**: the build refuses both attacks, and the inventory of live
exposure exists and is empty.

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

This has changed since R1, and we would rather flag the change than let it read as though it had
always been so.

**v1.2.0 is deployed on chain 9005 and verified against the chain.** Every contract's code hash on
chain matches the deployment record, the wiring between them resolves, the implementation is locked
(`initialize()` reverts) and it reports `LEP100-15 v1`:

| Contract | Address |
|---|---|
| Factory | `0xE9A9532a5d2504bA2C431ED7fEE3d29dcfe706a7` (block 14,610,803) |
| Implementation | `0x4CDF57695Da9f9355368dD36919B3912D4a2E251` |
| SpendOracle | `0x39Ba02a7551258FB74fFaF1ba31dfba2223a719E` |
| FreezeGuard | `0x6a1bFb2d576DE588A0C3C7E98bA32CbeAd28463D` |
| AITransactionGuard | `0x6aa4C969ccb909a74feFEe511c7a6446B1022E7a` |
| RecoveryGuard | `0x9098fE4f7FddbA558Fd96F748d4E97D7CB5866C3` |
| Lens | `0xa616445B54F185cb99ea50Da60a7b117b45063F0` |

What that does **not** mean is that the fixes are in force for the custody that exists. All six
vaults the scan found were created by the v1.0.1 factory and still run the v1.0.1 implementation.
They carry LV-01, LV-02 and LV-03, and LVT-01, LVT-02 and LVT-03, exactly as they did in R1.
Vaults created from now on are created from v1.2.0; the v1.0.1 factory is retained in the published
history so the existing vaults stay recognised by the apps.

Moving an existing vault to the fixed implementation needs its signers to act. We are not asking
for migration approval in this round, and we accept that a migration package needs its own review —
new addresses, the deployment record and the planner.

The operational steps you named are discharged: the scan has been run, it found no agent meeting
the precondition so there was nothing to narrow or revoke, and the freeze copy is corrected in this
package.
