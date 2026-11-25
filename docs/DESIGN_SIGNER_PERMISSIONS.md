# Design: per-signer permissions for human signers

**Status:** design only. Nothing in this document is implemented. It is written to go into the
first contract round *after* Autha verifies LVT-R4 condition C-1, because C-4 sends any change to
the account back for focused review and mutation testing, and that round must not be mixed into
the C-1 verification now in flight.

**The gap it closes.** An agent signer has per-signer rights today (`canPropose`, `canApprove`,
`canExecute`, plus its envelope). A human signer has none: in `propose`, `execute` and
`_approveAs` the check is `if (!_isHuman(type))`, so every KEY or CONTRACT signer may propose,
approve and execute. "Signer A may only propose; signer B may approve" is not expressible.

**What exists instead, and may be enough.** The AGENT type does not imply automation — it is an
address with a bounded envelope, and nothing cares what holds the key. A person added as an
agent-type signer with `canPropose: true, canApprove: false` is a propose-only participant today.
Two costs: their proposals are confined to the agent's configured targets and selectors, and their
approval would not count as a human one. Good for a restricted operator; not a propose-only board
member. Anyone who can live with those costs should not wait for this feature.

---

## 1. Semantics

One rights bitmap per human signer:

| Bit | Right | Gates |
|---|---|---|
| 0 | `PROPOSE` | `propose` |
| 1 | `APPROVE` | `approve`, and an EIP-712 approval counted by `approveWithSignatures` |
| 2 | `EXECUTE` | `execute` |

**`0` means unrestricted.** This is the load-bearing choice: every signer of every existing vault
reads as `0`, so an upgrade grants nothing and takes nothing away, and no storage migration walks
the signer list. A non-zero value is an explicit mask, and the setter refuses `0` — "no rights at
all" is not a signer, it is a removal.

**Rights do not travel.** `replaceSigner` is documented as keeping the signer's slot and type
(LEP100-15 §33); it must also carry the rights, or rotating a restricted key would silently widen
it to unrestricted. `removeSigner` must clear them, or re-adding the same address later would
inherit a mask nobody set. Both are one line each in `_replaceSigner` / `_removeSigner`.

**What rights are not.** `EXECUTE` is cosmetic in exactly the way the agent's `canExecute` is: once
a proposal has its quorum and its timelock has run, the trigger is permissionless by policy —
anyone holding the published approval signatures can call `executeWithSignatures` (Autha LVT-09).
Restricting a human's `EXECUTE` governs only their calling `execute()` under their own identity.
The document that states this for agents (`AGENT_INTEGRATION.md`) must say it for humans too, or
the app will be selling a control that does not exist. `PROPOSE` and `APPROVE` are the real ones.

## 2. The liveness invariant, and why it is already cheap

The hazard: `threshold` and `minHumanApprovals` are counted against human signers. Restrict enough
humans out of `APPROVE` and the quorum becomes unreachable — including for the very proposal that
would undo it. The vault bricks, with funds in it.

Autha R2-01 taught the shape of the fix: *a precondition on one setter is not an invariant.*
Checking at `setSignerRights` would be exactly that mistake — removing an approver afterwards would
walk straight back into the hole.

This codebase has already solved the structural half. `LithoVaultBase._checkInvariants()` is
`virtual`, is called from `_afterConfigChange()` after **every** signer, threshold and guard change,
and today reads:

```solidity
if (threshold == 0 || threshold > _humanCount) revert InvalidThreshold();
if (minHumanApprovals == 0 || minHumanApprovals > _humanCount || minHumanApprovals > threshold) {
    revert InvalidThreshold();
}
```

So the invariant is a substitution, not a new mechanism:

> **Let `A` = the number of human signers whose rights permit `APPROVE`. Then `threshold ≤ A` and
> `minHumanApprovals ≤ A`, and both are non-zero.**

Replace `_humanCount` with `A` in those two lines and every path that can break it is already
covered. Sketch of why that is sufficient:

1. Execution needs `humans ≥ minHumanApprovals` and `humans + agents ≥ threshold`
   (`LithoVaultAccount.sol:422`), where `humans` counts approvals from human signers.
2. Only signers with `APPROVE` can contribute to `humans` — that is the approve door.
3. So the largest reachable `humans` is `A`, and a quorum is reachable iff `minHumanApprovals ≤ A`
   and `threshold ≤ A` (agents can only add to `threshold`, never substitute for
   `minHumanApprovals`, and an agent's own approval never counts toward it).
4. Every transition that changes `A`, `threshold` or `minHumanApprovals` is a self-call ending in
   `_afterConfigChange()` → `_checkInvariants()`, which refuses the transition if (3) fails.
5. `A` cannot fall by any other means: rights change only through `setSignerRights`, and the human
   set changes only through `addSigner` / `removeSigner` / `replaceSigner` — all self-calls on that
   same path. Guardian and agent changes do not touch `A`.

Therefore no reachable state has an unreachable quorum. The one hole to avoid in implementation is
computing `A` from a cached counter that some path forgets to update; see §3.

**Two further interactions to settle in the same round, not after it:**

- **FreezeGuard** counts "human signers" from `getSigners()` for its vote threshold, and caps the
  threshold at that count. A human restricted out of `APPROVE` can still *vote to freeze* — and
  should: freezing is an emergency brake, not an approval. This needs stating in the freeze
  documentation and a test, otherwise a reader will assume rights narrow freeze rights too.
- **The AI guard's unanimous-human override** (`_canOverride`) asks whether every human signer has
  approved. With restricted signers, "every human" must mean "every human who may approve", or a
  propose-only signer makes unanimity unreachable and a self-call can never override a missing
  assessment — which is precisely the lock-out the guard's own comment promises cannot happen.
  This is a change in `AITransactionGuard`, so it enlarges the review surface; it is not optional.

## 3. Where the code lives, and the byte budget

The account is at **24,483 bytes of 24,576 (93 spare)**. I prototyped the straightforward version
— a `mapping(address => uint8)`, three door checks, an `onlySelf` setter, and `A` computed by
walking `_signers` — and measured it:

| Variant | Size | Against the 24,576 cap |
|---|---|---|
| Baseline (today) | 24,483 | 93 spare |
| Rights in the account, public getter | **25,132** | **556 over** |
| Same, mapping `internal` (getter dropped) | **25,058** | **482 over** |

So it does not fit, and dropping the public getter buys only 74 bytes. Any plan that assumes "it
is only a few bit tests" is wrong by about half a kilobyte. The implementation round must therefore
choose where the space comes from, and the options are not equal:

1. **Rights in a shared helper contract** (the `SpendOracle` / `SignatureOracle` pattern): state
   keyed `(account, signer)` in a contract deployed once per release, with the account calling it
   at the three doors and from `_checkInvariants`. Removes the account's storage change entirely —
   which matters more than the bytes; see §4 — but each door becomes an external call, and the
   account gains an immutable plus deployment wiring (factory, launch scripts, verify, deployment
   record). Needs measuring before it is chosen: the door checks were not the expensive part, so
   this may not fit either.
2. **Ride the calls the account already makes.** `propose` already calls
   `spendOracle.collectSpends(...)`, and the signature-approval path already calls the signature
   oracle; those doors can carry the check as an extra argument for ~15 bytes instead of ~70. Only
   the direct `approve()` and `execute()` doors need new inline code. This is the cheapest shape I
   can see that keeps the semantics honest, and it is where I would start measuring.
3. **Pack rights into the slot the doors already read** (`signerType` is a `uint8` enum in a
   32-byte slot). Cheapest at the doors, and I am against it: there are 17 read sites, each would
   need masking, and a single missed mask does not fail loudly — it misreads a signer's *type*.
   That is a severe bug class to introduce in the contract whose authorization model is the
   product.
4. **Free the space by moving an existing feature out of the account.** Legitimate, and the honest
   companion to options 1–2 if they come up short. It has to be chosen deliberately, with its own
   measurement, not discovered at the end of the round.

Whatever is chosen, `A` should be **computed, not cached**. A counter is cheaper in gas and more
expensive in risk: it must be adjusted in `_addSigner`, `_removeSigner`, `_replaceSigner` and
`setSignerRights`, and a path that forgets it produces a wrong invariant silently — the same family
of bug as R2-01. `_signers` is capped at `MAX_SIGNERS = 50` and config changes are rare, so a loop
is the right trade.

## 4. Storage layout under the proxy

Vaults are now ERC-1967 proxies, and `docs/UPGRADEABLE_PROXY_DESIGN.md` commits to an append-only
layout with a test that fails on reordering. This is not theoretical: my prototype declared the
mapping next to `signerType`, in the middle of the layout, and
`packages/contracts/test/19.storage-layout.test.ts` caught it —

```
variable #4: expected threshold at slot 3 offset 0 (t_uint256):
  expected { label: '_signerRights', slot: '3', … } to deeply equal { label: 'threshold', slot: '3', … }
```

— which is what a live upgrade reading signers and balances through shifted slots would have been.
So: if the rights live in the account, they are declared **after every existing variable**, the
baseline is regenerated in the same commit, and that diff is the reviewable record that only an
append happened. If they live in a helper (option 1), the account's layout does not change at all
and this risk disappears. That is the strongest argument for the helper, independent of bytes.

## 5. Surfaces beyond the contract

- **SDK**: `signerRights` in the snapshot, a `callBuilders`/`adminCalls` entry for the setter,
  decoding and a summary for the self-call, and a review danger when a proposal would leave
  `A < threshold` — refused client-side before it reaches a signer, as `erc721-agent-target` is.
- **App**: rights on the Signers screen next to the type badge; the Approve and Execute buttons
  disabled with the reason when the connected signer lacks the right (cosmetic, like every app
  gate — the contract is the control); and the proposal-creation path hidden for a signer without
  `PROPOSE`.
- **Lens**: if the account's mapping is `internal` to save the getter, `LithoVaultLens` serves the
  reads. It has 23 KB spare.
- **Docs**: `AGENT_INTEGRATION.md` (the `EXECUTE`-is-not-a-control note, for humans as well),
  `SECURITY_TEST_MATRIX.md`, and the freeze documentation per §2.

## 6. What the C-4 round has to show Autha

Autha's C-4 asks for focused review *and* mutation testing, so the tests have to be the kind that
mutants fail:

1. Each door, per right: a signer without `PROPOSE` is refused at `propose`; without `APPROVE` at
   both `approve` and `approveWithSignatures`; without `EXECUTE` at `execute`. Each paired with the
   same signer succeeding once granted.
2. `0` is unrestricted: a vault whose signers were never configured behaves exactly as today
   (this is the upgrade-compatibility test, and it should run against a proxy upgraded in place).
3. The invariant on every path: restricting the last approver, removing an approver, replacing one,
   raising `threshold`, raising `minHumanApprovals` — each refused when it would make the quorum
   unreachable, and each accepted when it would not. The mutant to kill is "checked only in
   `setSignerRights`".
4. Rights travel and are cleared: `replaceSigner` preserves the mask; `removeSigner` clears it, and
   re-adding the address starts unrestricted.
5. The two interactions in §2: a propose-only human can still cast a freeze vote; a propose-only
   human does not block the AI guard's unanimous-human override.
6. The lock-out attempt, end to end: a quorum tries to restrict every approver in one batch and the
   batch reverts.
7. Byte budget and layout as release gates: `npm run size` under the cap, and test 19 green against
   a baseline regenerated in that commit.

## 7. What this does not close

A human signer who may approve can still approve anything — rights are about *which step of the
flow* a signer may take, not about what a proposal may contain. Bounding content for humans is the
asset-limit, target-allowlist and timelock machinery, and for agents the envelope. Anyone reading
"propose only" as "limited to small payments" is reading something this feature does not say, and
the app's wording should not let them.
