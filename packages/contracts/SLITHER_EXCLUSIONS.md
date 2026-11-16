# Slither detector exclusions and triaged findings

CI runs `slither . --config-file slither.config.json --fail-medium`, so the job fails on findings
of **medium severity or higher**. This file records every detector excluded in
`slither.config.json`, and every finding that is reported but deliberately left standing, so a
reviewer can disagree with the reasoning rather than discover a silenced detector.

## Excluded with the upgradeable proxy (v2)

### `locked-ether` — `LithoVaultProxy` — **excluded**, medium severity

> Contract locking ether found: `LithoVaultProxy` has payable functions but does not have a
> function to withdraw the ether

Excluded because it is a false positive that applies to **every** proxy, OpenZeppelin's own
`ERC1967Proxy` included, and it cannot be fixed in the contract.

`LithoVaultProxy` has a payable `fallback` that delegates everything — including an
empty-calldata transfer, so that the implementation's `receive()` runs and records a `Deposit`.
Slither cannot see through `delegatecall`, so it cannot see that the implementation moves the
ether, and only through a proposal that met the vault's threshold.

A withdrawal function on the proxy is precisely what must **not** exist. It would be a second path
to the vault's assets, outside the proposal, approval, timelock and guard machinery that every
other outgoing call passes through. Adding one to satisfy a linter would be the actual
vulnerability.

Inline `// slither-disable-next-line locked-ether` was tried first, above the contract and above
the fallback. Slither 0.11.6 does not honour it under this configuration, so the exclusion is at
config level. The comment is left in the source as documentation of intent.

**What this costs:** `locked-ether` no longer runs on any contract in this repository, so a
contract added later that genuinely traps ether would not be caught by this detector. Reviewers
should keep that in mind for any new contract that is payable.

## Reported, intentional, and NOT excluded

### `missing-zero-check` — the implementation registry, three places — low severity

> `LithoVaultAccount.initialize(...).implementationRegistry_`,
> `LithoVaultAccount.setImplementationRegistry(address).registry`,
> `LithoVaultFactory.constructor(address,address).implementationRegistry_`

The detector stays **enabled**. On a clean compile — one `hardhat compile` into an empty
`artifacts/`, which is what CI does — Slither currently reports **no findings at all** once
`locked-ether` is excluded. These three were seen locally against an `artifacts/` directory that
had accumulated several build-info files from successive compiles, where Slither analysed 195 and
then 227 contracts instead of 66. Worth knowing when reproducing a Slither result: clear
`artifacts/` and `cache/` first, or the analysis set is not the one CI sees.

They are recorded here anyway, because the design they point at is deliberate and a future
reviewer or a future Slither version may raise them again. If that happens it is expected output,
not a defect. The detector is left on so that an address parameter which genuinely does need a zero
check is still caught.

`address(0)` is a **meaningful value** here, not an uninitialised one. It means *this vault accepts
any implementation its own signers approve*, which is Safe's model and the alternative offered to
the auditor in `docs/UPGRADEABLE_PROXY_DESIGN.md` §4. Rejecting zero would delete the opt-out and
turn the registry from a rail a vault chooses into a gate it cannot leave — the opposite of the
property that section exists to guarantee.

Splitting the setter into `setImplementationRegistry(address)` (rejecting zero) plus a separate
`clearImplementationRegistry()` would satisfy the detector *and* read better on the review screen,
since clearing the registry is a distinct security decision that deserves its own name. It was not
done because `LithoVaultAccount` has **80 bytes** of EIP-170 headroom and a new external function
does not fit. Worth revisiting if room is ever freed.

Covered by `test/16.upgrade.test.ts`:

- "lets a vault leave the registry entirely, which is Safe's model"
- "refuses an implementation the registry has not published"

## Pre-existing exclusions

`uninitialized-state`, `uninitialized-local`, `reentrancy-benign`, `calls-loop`, `timestamp`,
`low-level-calls`, `solc-version`, `naming-convention`, `assembly`, `pragma`,
`cyclomatic-complexity`.

These predate the proxy work and are unchanged by it. `filter_paths` also excludes
`node_modules`, `contracts/test` and `contracts/tools`, which hold mocks, fixtures and the
simulation helper rather than deployed system contracts.
