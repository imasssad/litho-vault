# Upgradeable vaults: design note

**Status:** built and shipped in this tree (`contracts/proxy/`, `upgradeTo`, the registry, the
Upgrade screen), not yet deployed to mainnet. This note began as the proposal and is kept as the
design record; where the build diverged, the text has been corrected rather than left standing
(Autha O-03 flagged the stale "proposed, not built" line).
**Decision taken:** Litho Vault adopts a Safe-style upgradeable proxy for vaults created from now on.
**Confirmed by the client**, who accepts the one-time migration for the six existing vaults in exchange
for never migrating again.
**The rule this exists to serve:** an update never changes a vault's address. A new address happens only
when a user decides they want a new vault. See *The product rule this follows* below.

## Why

Today a vault is an EIP-1167 clone created by `Clones.cloneDeterministic`. Its implementation
address lives in the proxy's own runtime bytecode, and that bytecode is immutable. The
implementation in turn holds its guards as `immutable`:

```solidity
AITransactionGuard public immutable aiGuard;
RecoveryGuard    public immutable recoveryGuard;
SpendOracle      public immutable spendOracle;
```

So the immutability is two layers deep, and the consequence is the one the client raised: **every
contract-level fix, even one entirely inside a guard, needs a new implementation, a new factory and
therefore a new vault at a new address.** LVT-01 was a `SpendOracle` fix and LVT-02 a `FreezeGuard`
fix. Neither touched the account's core logic, and both still require every existing vault to
migrate before its signers get the fix.

That does not scale, and it breaks the thing integrators depend on: the vault's address.

Safe does not have this problem because its proxy keeps the singleton address in **storage**, so
the owners can repoint it with an ordinary authorised transaction and the address never changes.
This note proposes the same for Litho Vault.

## What this does NOT do

**Existing vaults cannot be helped.** Every vault created before this ships is an EIP-1167 clone
whose implementation is in immutable bytecode. No transaction from anyone — the signers, the
factory, us — can change it. They migrate (new address, assets move) or they stay on their version
for good. That is a property of code already on chain, not a decision still open.

This matters for timing: **the current factory (v1.2.0) has created no vaults yet.** Every vault
created on it before this change joins the permanently un-upgradeable set. The cheapest moment to
make this change is before the current release is used, not after.

## The change

### 1. The proxy

Vaults become ERC-1967 proxies rather than EIP-1167 clones. The implementation address is read
from the ERC-1967 slot:

```
0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc
  = keccak256("eip1967.proxy.implementation") - 1
```

A standard, audited slot chosen so it cannot collide with the account's own storage. The proxy
itself stays minimal: it delegates everything and has no owner, no admin and no functions of its
own. There is no ProxyAdmin, no beacon, and no address outside the vault that can change it — the
authority to upgrade lives in the account's own logic, exactly as Safe does it.

### 2. Who may upgrade

An upgrade is an ordinary **self-call**, like every other configuration change:

```solidity
function upgradeTo(address newImplementation) external onlySelf
```

That one modifier carries the whole authorisation model already in the contract: a self-call can
only arrive through a proposal on this vault, which means the vault's own threshold approved it,
the AI guard and freeze guard saw it, and the review screen showed it. No key outside the signer
set can reach it, which keeps the property the current design exists to protect — *nobody outside
the vault's own signers can change how that vault behaves* — while dropping the part that is
merely a side effect of EIP-1167: that the signers cannot either.

Additionally:

- **Timelocked, with a floor.** `TimelockGuard.delayFor` gives every self-call the longest of
  `defaultDelay` and `selfCallDelay[selector]`, and the only exemption is `_isProtective`
  (`cancel`, `cancelRecovery`, `revokeAgent`) — `upgradeTo` must NOT be added to it. That alone
  proved not enough (Autha LVT-07): no preset put the upgrade selectors on its delay lists, so
  the upgrade got the short payment delay while a single token-limit change waited days. Two
  things now hold. On chain, any proposal containing `upgradeTo` or `setImplementationRegistry`
  waits at least `maxSelfCallDelay` — the high-water mark of every per-selector delay the vault
  has ever configured, which only rises — so an upgrade can never wait less than the slowest
  settings change, whatever rides in the batch and whatever the preset forgot. In the SDK, every
  preset also sets both selectors' delays explicitly to its longest settings delay, so the floor
  is the stated policy rather than a safety net doing silent work.
- **Epoch bumped.** `upgradeTo` calls `_bumpEpoch()`. Every pending proposal becomes stale and
  must be re-approved, because they were reviewed against different code. This is the existing
  `StaleProposal` mechanism and it is not optional here.
- **Allowlisted implementations only** (see §4).

### 3. Guards move from `immutable` to storage

The same treatment for the three guards, each settable by a timelocked self-call. This is worth
doing even on its own: the two most recent contract findings were guard-level, so this alone would
have let existing vaults take LVT-01 and LVT-02 without moving.

Guards are read through a small accessor rather than directly, so the account cannot cache a stale
one inside a call.

### 4. Which implementations a vault will accept

An upgrade that may point a vault at arbitrary code is the dangerous part. A compromised signer set
could already drain a vault, so this is not a new worst case — but it is a new *shape* of attack
(silent, persistent, and invisible to someone reading balances), and it deserves more than
"the signers approved it".

Proposed: the account refuses an implementation that is not published by the factory lineage it
trusts.

```solidity
function upgradeTo(address impl) external onlySelf {
    if (!IVaultRegistry(registry).isPublishedImplementation(impl)) revert UnknownImplementation();
    ...
}
```

The registry is append-only and the entries are the implementations this project has published —
the same list the app already keeps in `PUBLISHED_DEPLOYMENT_HISTORY`. It cannot remove an entry,
cannot point an existing vault anywhere, and cannot act on a vault at all; it only answers a
question. A vault's signers still choose whether and when to upgrade.

**This is the one place a party outside the vault gains influence**, and it must be stated plainly
to the auditor rather than buried: whoever controls the registry decides which implementations are
*offerable*. They cannot upgrade anything, cannot block a vault from staying as it is, and cannot
reach funds. The alternative — accept any address — is worse, because it turns one phished signer
quorum into arbitrary code execution over the vault forever.

If Autha prefers no registry at all, the fallback is to accept any implementation and rely solely
on the threshold plus timelock, which is Safe's model. That is a decision for the review, and this
note does not assume it.

### 5. The factory

`create` deploys an ERC-1967 proxy instead of a clone and initialises it the same way. Two
consequences:

- **Predicted addresses change.** `predictAddress` must hash the new proxy's creation code. The
  same inputs produce a different address than they would today, which is correct — it is a
  different contract — but anything that pre-computes a vault address must be rebuilt against the
  new factory. The migration planner already re-reads the factory rather than assuming, so it is
  unaffected.
- **Gas.** An ERC-1967 proxy costs more to deploy than a 45-byte clone, and adds one `SLOAD` per
  call. Both are small; the number goes in the PR, measured, not estimated.

### 6. Recognising a vault

`cloneImplementation()` parses EIP-1167 bytecode to learn a vault's version. It keeps working for
old vaults and must gain a sibling that reads the ERC-1967 slot for new ones, with
`upgradeStatus()` trying both. Until that lands, a new-style vault would report `not-a-clone` and
the Upgrade tab would decline to say anything — which is safe, but wrong.

### 7. Thanos Wallet

Thanos is not a separate concern: `@thanos/multisig` **is** a Litho Vault client. It depends on
`@litho-vault/sdk` and drives the factory itself — `VaultFactory`, `predictAddress`,
`createdFromReceipt`. The proxy change reaches it in four places.

**a. The SDK was vendored as a tarball, under a version number that would not change.** *Fixed.*

```
thanos-wallet/packages/multisig/package.json   (before)
  "@litho-vault/sdk": "file:../../vendor/litho-vault-sdk-1.0.0.tgz"
```

That tarball was a snapshot. It contained `cloneImplementation` but **not** `upgradeStatus`, which
this repo's SDK had — so Thanos was already pinned to an older build, and both were called `1.0.0`.
Nothing in the version string said Thanos was behind, and nothing would have said it when the
proxy landed.

Done: the SDK is now **2.0.0** (`predictAddress` changes meaning against the new factory, the
account constructor gained an argument, ERC-5267 moved off the account) and re-vendored. Thanos had
**two** pinned copies, not one — `packages/multisig` and `apps/mobile` each keep their own
`vendor/` — and both now point at `litho-vault-sdk-2.0.0.tgz`. All 21 names Thanos imports from
the SDK exist in the new build. Its `package-lock` files still name 1.0.0 until `npm install` runs
in that repository.

Inside this repository the bump was not free either: nine workspaces pin the SDK by exact version,
so all nine and `package-lock.json` had to move with it or `npm ci` goes looking for
`@litho-vault/sdk@1.0.0` on the public registry.

**b. What a stale Thanos would and would not break.** Checked rather than assumed, by reading the
vendored build:

- **Addresses stay correct.** `VaultFactory.predictAddress` is a `staticCall` to the factory in
  *both* the old and the new SDK, so a stale Thanos asks the new factory and gets the address that
  factory will actually produce. An earlier draft of this note claimed the opposite and called it
  the one failure that silently loses money. That was wrong.
- **Creating still works.** `createAccount` keeps the same five arguments and `AccountCreated`
  keeps its shape, so a stale Thanos creates proxy vaults correctly without knowing what they are.
- **Signing still works.** The approval domain is built locally from name, version, chain ID and
  the vault address, none of which changed.
- **What it does lose:** its account ABI has no `upgradeTo` and its SDK has no `upgradeStatus`, so
  Thanos cannot see that an upgrade exists, let alone offer one. Its users would simply never be
  told — which is §7d below, and the real reason to re-vendor.

Thanos also never calls `eip712Domain()` and never parses clone bytecode, so the two API changes
that bit hardest inside this repository do not reach it at all.

**c. The guard and implementation addresses in Thanos's config become creation defaults, not
facts.** `MultisigEnv` pins `IMPLEMENTATION`, `AI_GUARD`, `RECOVERY_GUARD`, `FREEZE_GUARD`. Once
guards live in each vault's storage, those env values describe only what a *newly created* vault
starts with. Any screen that reads them to describe an existing vault must read the vault instead.

**d. Thanos gains the upgrade path, or deliberately does not.** Thanos can create vaults, so its
users can own a vault that has an upgrade available. Either it shows the same upgrade proposal the
app does, or it says an upgrade is available and links to the app (`APP_URL` is already in its
config). Either is defensible; showing nothing is not, because the vault's own signers are sitting
in Thanos.

### 8. An upgrade can turn a vault's protections off (found while reviewing this, and mitigated)

This is the sharpest edge in the design and it is not visible in the upgrade proposal, so it is
written out here rather than left for the auditor to find.

A vault's **AI configuration, recovery configuration and freeze configuration live in the guard
contracts**, keyed by vault address — not in the account. The guard addresses are `immutable` in the
implementation. So an upgrade to an implementation wired to *different* guards points the vault at
contracts that have never heard of it, and every one of those settings reads back as its zero
value:

- the AI gate reads `OFF`
- recovery reads unset
- **the emergency freeze reads DISABLED**

Nothing on chain announces it. The proposal the signers approved said only "take a new contract
version". The old guards still hold the real settings, for a vault that no longer consults them.

Proven, not theorised: `packages/contracts/test/17.upgrade-guard-state.test.ts` sets a freeze and an
AI config, upgrades to an implementation with fresh guards, and asserts both come back off. The same
file asserts the contrast — an upgrade that keeps the same guards keeps every setting — and that the
signer set, threshold and balance are never affected either way, because those are the account's own
storage.

**Why it exists.** An earlier draft of this note had `setGuards` as a timelocked self-call and warned
about exactly this. `setGuards` was then dropped and the guards went back to `immutable`, on the
reasoning that swapping the implementation is how a guard fix ships. The warning did not travel with
the change, and the hazard moved to `upgradeTo`.

**Mitigation, in three layers.** None of them is a contract change, because none is needed: the
guard getters are already public.

1. **A release carries its stateful guards forward.** `packages/launch/bin/deploy.ts` now reuses
   `freezeGuard`, `aiGuard` and `recoveryGuard` from the newest record for the chain, verifying the
   code hash matches before adopting one. So an ordinary release — one that changes the account —
   leaves every vault's settings exactly where they are, and upgrading is safe by construction.
   `REDEPLOY_GUARDS=1` opts out for a release that genuinely replaces a guard. The stateless helpers
   (`SpendOracle`, `SignatureOracle`) are deliberately not carried forward: they hold nothing, and
   LVT-01 was a `SpendOracle` fix.
2. **The app refuses to offer it quietly.** `upgradeStatus` reads the guards from the vault and from
   the target implementation and returns a `guardChange`. When they differ, the Upgrade screen shows
   a danger notice naming which guards change, saying the freeze would be disabled, and telling the
   signers to re-apply the settings in the same proposal.
3. **It is disclosed here and in the audit package** rather than described as a solved problem.

**What is still true after all three.** A proposal crafted outside the app can still move a vault to
an implementation with different guards, and the contract will allow it: `upgradeTo` checks the
registry, the freeze and the code, not the guard addresses. Enforcing guard equality on chain was
considered and not done — the account has 80 bytes of EIP-170 headroom and three external calls plus
comparisons do not fit, and a hard equality check would also block the legitimate case of shipping a
guard fix. **This is the first thing we would like the reviewer's opinion on.**

## What is given up

The current README and `MIGRATION_PLAN.md` say, accurately, that nobody holds a key that can change
the code under a vault. After this change the honest sentence is narrower:

> No one **outside a vault's own signers** can change its code, and they can only do so through a
> proposal that meets the vault's threshold, waits out its timelock, and voids every pending
> proposal.

That is Safe's property, not a weaker one than Safe's — but it is weaker than today's, and every
document that states the stronger claim has to change in the same release. The claim appears in
`README.md`, `MIGRATION_PLAN.md`, `AUDIT_HANDOFF.md` and the user guide.

## What Autha will probe, and the answer

| Question | Answer |
|---|---|
| Can anyone upgrade a vault without its signers? | No. `onlySelf` means a proposal at threshold; there is no admin, owner or backdoor. |
| Can a malicious implementation be installed? | Only by the vault's own threshold, after a timelock that is at least the vault's longest-ever settings delay. The registry check holds while the vault is pinned to one, but the signers can leave the registry — including in the same batch as the upgrade (`[setImplementationRegistry(0), upgradeTo(...)]`, Autha's LVT-H8) — so "only published code" is NOT an absolute guarantee: it is an opt-in rail. What stands between a quorum and arbitrary code is the delay floor, the freeze check, and the review, which flags an upgrade whose effective registry is none, whose target is unpublished, or whose guards or signature oracle differ. |
| What happens to proposals approved under the old code? | Voided. `upgradeTo` bumps `configEpoch`; they must be re-approved. |
| Storage collision between versions? | ERC-1967 slot is derived to avoid it; the storage layout gets an append-only discipline and a layout test that fails on reordering. |
| Can an upgrade bypass the freeze? | No — it is a self-call and goes through the same guards. A frozen vault refuses it, like any other proposal. |
| Does this weaken the immutability claim? | Yes, and the documents are corrected in the same release rather than left standing. |

## Testing

Beyond the usual suite, this needs tests that fail loudly if the model is wrong:

- an upgrade with one approval short of threshold **reverts**
- an upgrade executed before its delay **reverts**
- an upgrade to an unpublished implementation **reverts**
- a proposal approved before an upgrade **cannot execute after it** (stale epoch)
- a frozen vault **refuses** an upgrade
- storage survives an upgrade: signers, threshold, limits, agents and pending proposals read the
  same before and after
- a storage-layout test that fails when a field is reordered or inserted
  (`test/19.storage-layout.test.ts` against the committed `test/storage-layout.baseline.json`;
  Autha LVT-R2 found this promised but not built)
- an upgrade-carrying batch waits at least the vault's longest-ever settings delay, including
  `[setImplementationRegistry(0), upgradeTo(...)]` (`test/18.autha-lvt-r2.test.ts`)
- the full LEP100-15 conformance suite passes on a vault that has been upgraded, not only on a
  freshly created one

## Which chain this has to be cleared on

**Chain 9005 (Lithosphere Mainnet), and only 9005.**

The SDK publishes deployments for one chain: `PUBLISHED_DEPLOYMENTS` has a single key, `9005`, and
the only records on disk are `deployments/mainnet-9005.json` (v1.0.1) and
`deployments/mainnet-9005-v1.2.0.json`. There is no vault factory on any other chain, so there is
nothing to clear anywhere else.

Thanos itself supports nine networks (700777, 900523, 9005, 1, 56, 1000000, 1000001, 900, 901),
but its MultiSig defaults to 9005 and has no factory on the others. So the other eight are
unaffected: this is a 9005-only change, on one factory, with six existing vaults and a current
factory that has created none.

## The product rule this follows

An update must never move a vault's address. Addresses are kept deliberately — published for
deposits, whitelisted by counterparties, referenced by integrators — and changing one on every
contract fix is not a cost users should absorb for our release schedule.

So the two things are separated for good:

| | What it is | Who starts it | Address |
|---|---|---|---|
| **Upgrade** | take a new contract version | the vault's own signers, when they choose | **unchanged** |
| **New vault** | start a fresh account | the user, because they want one | new by definition |

A user who wants a new address can always create a vault and move to it — that stays available as
a choice. What goes away is being *made* to. The app should never tell a signer their vault is out
of date and offer only a migration; after this change the upgrade is a proposal they approve, and
the address on their invoices stays the address on their invoices.

The six existing vaults are the exception, and the only one: for them the forced-migration path is
all there is, because their proxies cannot be changed. That is a closed set that never grows.

## Sequencing

This must **not** land while `AUTHA-LVT-R1-20261115` is open: it changes the contracts under
review. The order that wastes least:

1. This note reviewed by the client and by Autha — approach agreed before code.
   The SDK version bump and the Thanos re-vendor can land independently and early: a stale Thanos
   stays correct, it just cannot offer an upgrade (§7b).
2. Autha's disposition on LVT-R2 returns.
3. Build, with the tests above, as the next contract release.
4. Audit that release, including this change.
5. Deploy. From then on, vaults keep one address for life.

Existing vaults are unaffected throughout and keep the Upgrade tab as their only route.
