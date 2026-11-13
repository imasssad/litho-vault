# Reply to LV-SR-2026-11-13-R1

**To:** the reviewer of record for LV-SR-2026-11-13-R1 (unsigned independent source review, 13 Nov 2026)
**From:** Litho Vault engineering
**Date:** 13 November 2026
**Re:** artifact `litho-vault-d7ddfd86966f.tar.gz`, SHA-256 `48a9a0dd844faaa019bccf3e9c23032820ec40c8a16871497ff13533edd1096a`

We accept the disposition. We are not asking for clearance on the reviewed artifact, and we agree
with the central structural point: these contracts are immutable, so none of the code fixes below
protect a single existing vault until a new implementation and factory are deployed and accounts
migrate. That deployment has not happened and is the real gate.

One correction to the record, offered as fact and not as a defence of the artifact you were given.

## 1. The artifact reviewed predates three of the fixes

The review assessed the source as it stood on 2 November, and says so: it quotes
`docs/AUTHA_SOURCE_REVIEW_RESPONSE.md` stating that AV-01, AV-02 and AV-05 were unshipped, and
lists that as the current status. That was accurate for the archive supplied. It is no longer
accurate for the repository.

`LV-03` was implemented, tested and merged on 12 November, in commits `0cbed3a` and `e3b4535` —
the day before this review's date, and well after the artifact was cut. `LV-01` was merged the
same day but has since been **withdrawn as incorrect** (§3), so it is open. `LV-02` was never
actually closed by the fix we claimed for it — see §2, where you were right and we were wrong.

We should have sent a current artifact. For the retest we will supply the head commit, a build
manifest, and a prebuilt artifact set, so none of the verification depends on your network (§5).

## 2. LV-02 — you identified a real gap that our own fix had left open

This is the finding worth the most attention, and we want to be explicit about it rather than
quietly folding it into a changelog.

Our first AV-02 fix made `_tokenBalance` stop returning zero on a failed read, and reverted when a
limited token's balance went from **readable to unreadable** across a batch. Your report states
plainly that this is the wrong direction:

> If a failed *post*-read follows a valid pre-read, the contract overestimates outflow rather than
> hiding it; the relevant bypass is the opposite sequence.

That is correct, and our fix did the opposite of what was needed. Worse, it made the dangerous
direction explicit policy: when the pre-batch read had already failed, it **skipped measurement for
that asset entirely**. We had reasoned our way there to avoid a bricking bug — a token whose
`balanceOf` breaks permanently would otherwise revert every future execution, including the very
proposal needed to drop its limit — and in solving that we reintroduced the original hole in a new
shape.

We reproduced it as a test before changing any code. With an account-wide daily cap of 10 on a
token whose `balanceOf` reverts at snapshot time and succeeds again by the end of the batch, 100
tokens left the vault and nothing was charged.

**What changed (commit `212591e`):**

- `_chargeSpends` now fails closed on an unreadable limited-asset balance on **either** side of the
  batch. There is no sentinel exemption left.
- The bricking case is handled where it actually belongs. A batch consisting only of self-calls
  moves no funds by construction, so the account skips the charge step for it. Dropping a broken
  token's limit *is* a self-call, so governance can always recover, while anything that calls out
  of the vault is never exempt.

**Tests.** `a limited token unreadable before the batch cannot hide an outflow either (LV-02)` is
your PoC inverted into an assertion that it must revert. `a limited token whose balanceOf fails
blocks outgoing batches, but can still be governed away` replaces a test that had asserted the
fail-open behaviour as though it were intended — you were right to read that test as evidence of
the bug rather than evidence against it.

**Exit criterion.** Your stated criterion was "unreadable limited-token balances cause a revert (or
an equally conservative control that cannot undercount funds), with a passing regression suite." We
believe the shipped control meets it, with one deliberate difference we want on the record: a
configuration-only batch is exempt, because an unconditional revert makes a single broken token a
permanent, unrecoverable freeze of the account — strictly worse than the finding. If you consider
that exemption unacceptable we would rather hear it now than at retest; the alternative we can see
is a dedicated recovery entry point, which costs an external function we do not currently have
room for.

## 3. LV-01 — our attempted fix was wrong and has been withdrawn

**Status: open. Not fixed.** We are reporting a failure here rather than a remediation.

We had implemented your "Required fix" first option — fail closed when token effects cannot be
determined — as a proposal-time rule: an agent call whose selector the budget decoder does not
recognise was refused with `AgentUnaccountedCall`. It was merged on 12 November and we described
it as shipped.

Running the full LEP100-15 conformance suite while preparing this package showed that rule breaks
**six vectors, three of them vendor-origin** (`agent-target`, `agent-human-min`,
`policy-human-minimum`). The reason is plain in hindsight: the rule refuses *every* selector
outside the four ERC-20 shapes, including ordinary non-token contract calls that move nothing at
all. `agent-target` allowlists an agent for `record(uint256)` on a plain recorder contract and
expects it to work. Under our rule it reverted. An agent could only ever have called four ERC-20
methods, which is not an agent.

We have reverted it (the contract is back to 108/108 conformance) and we are not going to ship a
narrower version under time pressure:

- Scoping the refusal to targets the agent actually holds a per-asset cap on restores conformance
  and still closes your proof of concept, but costs about 190 bytes against 137 of EIP-170
  headroom. It does not fit without another round of size-reduction work.
- It would still not satisfy your exit criterion. You asked for asset movement beyond the agent cap
  to revert "including for unrecognized selectors **and indirect spender paths**". A proposal-time
  selector rule cannot see an indirect path at all: an agent calling `approve` — a selector we
  decode and accept — followed by a third party pulling the allowance later defeats it completely.

So the selector blocklist was both too broad to be correct and too narrow to be sufficient. We
think your second option is the real remediation: measure post-execution deltas for every asset the
agent is capped on, not only those in the account-wide limited set, which is the actual root cause
your LV-01 root-cause paragraph identifies. That is a contract change we would rather scope, build
and have you retest than rush now.

**Consequence for exposure:** LV-01 is live on mainnet and remains live. The mitigations in your
P0 stand as written, and the scan below is how to find which vaults they apply to.

On your P0 item — *which deployed vaults currently meet the precondition* — we have built the check
rather than estimated an answer, because the honest answer requires reading the chain.

`scripts/audit-agent-selectors.mjs` (commit `7eeb514`) enumerates vaults from the factory and, for
each agent signer, reports selectors outside the decodable set. The method matters: the agent
allowlists are mappings keyed by `agentGeneration`, so they cannot be enumerated from state. The
scanner takes candidates from `AgentSelectorSet` / `AgentTargetSet` logs and confirms every one
against the live `agentSelectorAllowed` / `agentTargetAllowed` views, which read through the
current generation.

Building it surfaced a distinction worth stating, because it affects what "revoked" means in any
inventory you or we produce:

- An agent **removed or replaced** as a signer bumps `agentGeneration` (`_clearAgent`), so its old
  allowlist is unreachable. Correctly invisible.
- `revokeAgent()` **does not** bump the generation. It only sets `permission.enabled = false`. The
  target and selector allowlists survive verbatim and return the moment the agent is re-enabled.

The scanner therefore reports three states: not flagged, `latent` (opaque selector held by a
disabled agent), and `AT RISK` (enabled agent that can still propose or approve, holding an opaque
selector on a target with no account-wide limit — your full precondition). It was validated against
a local fixture chain containing one vault of each kind; the accountable-only vault produced no
false positive.

**Status: not yet executed against mainnet.** Our build environment's network policy denies
`rpc-mainnet.litho.ai`, so running it here would have produced nothing, and we are not going to
characterise live custody exposure from an unexecuted script — that is the same mistake as claiming
a size measurement you could not reproduce. The command is:

```
LITHO_RPC_URL=https://rpc-mainnet.litho.ai node scripts/audit-agent-selectors.mjs --json agent-scan.json
```

It exits 1 if any vault meets the full precondition, 0 if none do, and 2 if the scan could not
complete, so a clean exit always means the chain was actually read. We will supply the resulting
`agent-scan.json` as retest evidence. We are glad to run it under observation if you would prefer
the output not come solely from us.

## 4. LV-03, LV-04, LV-05, LV-06, LV-07

- **LV-03** — fixed before this review (`0cbed3a`, `e3b4535`). `FreezeGuard.setConfig` is reachable
  only through a `configureFreeze` self-call that bumps the configuration epoch and takes the
  administrative delay; a direct proposal call to it is refused in `propose()`. We scoped this
  more narrowly than your "Required fix": we did **not** add a `liftFreeze` wrapper. Ending a
  freeze early cannot make another approval stale, so it needs neither the epoch bump nor the
  delay, and wrapping it would have added cost for no security gain. We flag the deviation rather
  than leave you to find it.
- **LV-04 / LV-05** — open product decisions, as both reviews have said. We have shipped the
  documentation half of LV-05 (the frozen banner, the Freeze card and the incident playbook no
  longer claim freeze quarantines funds or revokes signatures). The behavioural questions are with
  the product owners and we are not deciding them in engineering.
- **LV-06** — confirmed, and worse than the archive could show you: you could not run `npm audit`,
  we can. The gate had been failing since 11 November on **ten** high advisories, two of which
  (`GHSA-rhr8-3pm8-cq29`, `GHSA-6qrw-m8cv-hcxf`) had no exception entry at all. We retried the
  upgrade rather than extending the waivers blind: a root override to node-forge 1.4.3 and
  decode-uri-component 0.5.1 is still not applied by npm in this workspace even after deleting
  `package-lock.json` and resolving from scratch, so it remains blocked on Expo's own pins rather
  than on a missing release. All ten now carry dated, individually re-verified entries expiring
  2026-12-11. On `GHSA-6qrw-m8cv-hcxf` specifically, since "RSA signature forgery" invites the
  wrong conclusion: it is not in the custody path. Vault approvals are secp256k1/EIP-712 via
  ethers; node-forge is reached only by build-time Expo CLI tooling and no application or service
  code imports it.
- **LV-07** — confirmed and fixed. The catch-all `http://` block in `deploy/staging/Caddyfile`
  served the whole app and the indexer in plaintext on the server IP. It now returns an HTTPS-only
  notice and nothing executable — no app, no API, no wallet surface — while keeping reachability
  for a pre-DNS smoke test. Caveat: caddy is not installed in our build environment, so this change
  is reviewed but not machine-validated, and wants a `caddy validate` on the staging host before
  you treat it as closed.

## 5. Your retest gates

| Gate | What we can supply now | Outstanding |
|---|---|---|
| Agent caps | **Nothing — LV-01 is open again (§3)** | The measurement-based fix, then retest; mainnet scan output |
| Limited asset accounting | Fix + both-direction tests (§2) | Your view on the self-call exemption |
| Freeze governance | Fix + freeze suite | Confirmation that no `liftFreeze` wrapper is acceptable (§4) |
| Contract tests & static analysis | 169 contract, 88 SDK, 14 launch, 35 indexer tests; 108/108 LEP100-15 conformance vectors; Slither 0.11.6 clean | Browser suite not run in our build box |
| Source, compiler and EIP-170 | Deterministic build, `24,562` bytes runtime, 14 bytes headroom | Independent reproduction |
| Mainnet parity | — | Blocked on redeployment; current mainnet code is the unfixed version |
| Dependencies | `npm audit` run, ten advisories dated and justified | Expo pin movement |
| External attestation | — | Not ours to supply |

Build settings are unchanged from the deployment record and match what you asked for: Solidity
0.8.36, viaIR, Paris, optimizer runs 200. Everything in the first column is reproducible from the
repository with `npm ci && npm run compile -w @litho-vault/contracts && npm test` and
`npm run size -w @litho-vault/contracts`. The blocker on your side was
`@openzeppelin/contracts@5.0.2` missing from an offline cache, not anything absent from the
archive — we will ship the dependency set with the retest package.

## 6. What we are asking for

1. Confirmation that the self-call exemption in §2 is an acceptable form of "fails closed", or a
   statement that it is not, before we build the alternative.
2. Agreement that measuring post-execution deltas for the agent's own capped assets (§3) is the
   remediation you want for LV-01, before we spend the size-reduction work it needs.
3. Confirmation on the omitted `liftFreeze` wrapper in §4.
4. A retest scope and the artifact form you want (head commit, build manifest, prebuilt
   dependencies, PoC closure evidence, the agent scan output).

We are not treating this reply, or either source review, as an audit sign-off, and will not present
it as one.
