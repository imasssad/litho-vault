# Independent audit handoff

Everything an external auditor needs to review the Litho Vault system (Tasklist §14). Send the audit
package (below) for the commit or tag to be audited; this file is its starting document.

## The audit package

One zip per commit or tag, built by `scripts/audit-package.sh` or the **audit-package** workflow
(Actions → audit-package → Run workflow; it also runs on every `v*` tag). It contains:

| Folder | Contents |
|---|---|
| `source/` | The repository at that commit (`git archive`) |
| `build/` | Compiler log, build fingerprint (compiler, settings, SHA-256 of the sources, runtime code hashes), contract sizes, ABIs |
| `results/` | Full output of the contract tests, coverage (with the HTML report), the LEP100-15 behaviour suite, fuzzing at 500 runs per property, Slither (text and JSON), the SDK and deployment-tooling tests, the wallet-session, WalletConnect, indexer, monitor and app tests, the typecheck, the browser tests, and the changes since the deployed build |
| `docs/` | This file, the issue log since the previous package, the security test matrix, the LEP100-15 profile and requirement-by-requirement status, the M2/M3 review, migration plan, incident response, key ceremony, launch runbook, Mainnet approval, published addresses, the Mainnet deployment record and its approval, user guide |
| `SHA256SUMS` | Checksums of every file |

`README.md` in the zip summarises the commit, toolchain and every result. The sources SHA-256 in it
must match the mainnet deployment record (the key ceremony checks this).

## Status at handoff

- **Litho Vault v1.0.1 is deployed on Lithosphere Mainnet (chain 9005)** since 2026-10-18, block
  12525735: factory `0x9842b6449764Fe12b277aA5E46f57a4E0Ee541c4`, account implementation
  `0x0d3A04E3956D2d912E45AD701faFD4F735737E02`, all addresses and code hashes in
  [ADDRESSES.md](ADDRESSES.md). Bytecode, immutables and wiring were verified against the build;
  sources SHA-256 `73b5964c…bdf95b`.
- It launched **without an external audit**: the chain owner (Lithosphere Foundation) and the
  technical approver accepted launching on the internal review and the previous audit package
  (`fbc5bae`), recorded as an accepted risk in the approval record
  ([MAINNET_APPROVAL.md](MAINNET_APPROVAL.md), `approvals-mainnet-9005.json`). This audit reviews the
  deployed system.
- **The contract sources in this package are NOT the deployed ones.** They were, until the fixes for
  the Autha source review landed (AV-01, AV-02, AV-05, LV-01, LV-02) and then the Autha retest
  rounds LVT-R1 through LVT-R4 (R2-01 to R2-03, LVT-01, LVT-02, LVT-07, LVT-08 and LVT-11 all
  changed production contracts; `helpers/SpendOracle.sol`, a measured-outflow helper, and the
  upgrade-path contracts `LithoVaultProxy.sol` and `VaultImplementationRegistry.sol` were added
  along the way). This package compiles 50 sources with SHA-256 `7a8c9168…ef8293c`. The deployed
  v1.2.0 build was compiled from 46 sources with `3555fe34…f16e07`, and the v1.0.1 build holding
  funds from 44 with `73b5964c…bdf95b`. `build/fingerprint.txt` is the authority for these
  figures; this sentence is a summary of it. The system contracts have no upgrade path on
  v1.0.1 and v1.2.0, so these fixes reach a vault only through a new account implementation and
  factory ([MIGRATION_PLAN.md](MIGRATION_PLAN.md)).
- **v1.2.0 has since been deployed to chain 9005** (2026-11-16, block 14610803, factory
  `0xE9A9532a5d2504bA2C431ED7fEE3d29dcfe706a7`) and verified against the chain: code hashes,
  immutables, wiring, `LEP100-15 v1`, implementation locked. **It holds nothing.** The chain-9005
  agent scan at head block 14,946,527 (2026-11-20) found seven vaults, all seven created by the
  v1.0.1 factory and none by v1.2.0's. The seven that exist still run the
  v1.0.1 implementation and still carry LV-01 to LV-03 and LVT-01 to LVT-03, because moving an
  existing vault needs its signers to act. Autha LVT-R4 condition C-5 said the v1.2.0 factory was
  to create no vaults until a release carrying this round's fixes had been verified; **that hold
  was lifted by the owner on 2026-12-09, before such verification, and the clients now create
  vaults on the v1.2.0 factory** (see AUTHA_REVIEW_REPLY_LVT-R4.md §3.1). The scan figures above
  are therefore a snapshot up to that date, not a standing property. **Both deployed builds are therefore in
  scope**: v1.0.1, which is what holds funds today, and the fixed one in `source/`, which is
  what a migration would move them to. `results/changes-since-fbc5bae5c680.txt` is the full diff; the fixes
  themselves are in [AUTHA_SOURCE_REVIEW_RESPONSE.md](AUTHA_SOURCE_REVIEW_RESPONSE.md) and
  [AUTHA_REVIEW_REPLY_2026-11-13.md](AUTHA_REVIEW_REPLY_2026-11-13.md), with the known limit each one
  does not close.
- **Autha's LVT-R4 disposition (2026-11-21) accepted the build at commit `9daeb335` with
  conditions**: zero Critical, High or Medium findings open; two new Lows (LVT-11, the ERC-404
  `transferFrom` third-word ambiguity; LVT-12, a same-batch registry swap fooling the upgrade
  review) and conditions C-1 to C-5 before any deployment, vault creation or migration. This
  package carries the C-1 round: LVT-11 is fixed by removing `transferFrom` from the level-1
  agent set entirely (Autha's recommended fix), LVT-12 by reviewing upgrades against the chain's
  release registry or the vault's own pre-batch registry, never one the same batch installs.
  Both fixes are answered per finding, with the test that holds each, in
  [AUTHA_REVIEW_REPLY_LVT-R4.md](AUTHA_REVIEW_REPLY_LVT-R4.md) — which is also where the status of
  each condition is stated, and where the work deliberately kept OUT of this package is listed.
  C-2 (reproducible-build record at the release commit), C-3 (agent scan and a separately
  reviewed migration plan before migration) and C-4 (focused review of any later account change)
  govern what follows. **C-5 no longer holds**: it was lifted by the owner on 2026-12-09 before a
  release Autha had verified existed, which is a departure from the condition as written rather
  than its satisfaction — AUTHA_REVIEW_REPLY_LVT-R4.md §3.1 records what was accepted and by whom.
  [ISSUE_LOG.md](ISSUE_LOG.md), each with a regression test that fails on the previous code.
- The system contracts have no owner, admin, pause or upgrade path. A contract finding is fixed in a
  new account version and factory; existing vaults move with the migration tooling
  ([MIGRATION_PLAN.md](MIGRATION_PLAN.md)). App, SDK and service findings ship directly.
- LEP100-15 is a draft (KaJ Labs, `KaJLabs/lithic`), with 12 encoding values still open and no
  official conformance suite. This is an **EVM implementation of the draft**, not a certified or
  native Lithic/LithoVM implementation. The choices for the open values are in
  [LEP100_15_EVM_PROFILE.md](LEP100_15_EVM_PROFILE.md); every requirement's status is in
  [LEP100_15_COMPLIANCE.md](LEP100_15_COMPLIANCE.md).

## Scope

**Primary: smart contracts** (`packages/contracts/contracts`, 2,060 lines of Solidity 0.8.36 in scope,
EVM target Paris, optimizer 200 runs with viaIR, OpenZeppelin 5.0.2)

| File | Role |
|---|---|
| `LithoVaultAccount.sol` | The account: proposals, approvals (on-chain and EIP-712), execution, administration by self-call |
| `LithoVaultFactory.sol` | CREATE2 factory of EIP-1167 clones; address prediction |
| `LithoVaultLens.sol` | Stateless read helper |
| `core/LithoVaultBase.sol`, `core/LithoVaultTypes.sol` | Storage layout, types, events, errors |
| `modules/SignatureValidator.sol` | EIP-712 digests, ECDSA (low-s) and EIP-1271 checks, the account's own EIP-1271 |
| `modules/TimelockGuard.sol` | Default and per-function delays; protective actions exempt |
| `modules/PolicyGuard.sol` | Target allow/deny lists, per-transaction limits |
| `modules/BudgetGuard.sol` | Daily limits counted at execution, with balance-delta measurement for limited tokens |
| `modules/AgentGuard.sol` | Agent envelopes: validity, targets, selectors, asset limits, daily caps, human cosigners |
| `guards/AITransactionGuard.sol` | Shared: attester-signed assessments, modes, risk-based escalation |
| `guards/RecoveryGuard.sol` | Shared: guardian recovery with quorum, delay, expiry and owner cancel |
| `guards/FreezeGuard.sol` | Shared: emergency freeze (LEP100-15 §74): signer votes (24 h), duration ≤ 7 days, voter cooldown; consulted by the AI guard's `gate` on every execution (the account adds only the `AccountFrozen` error; `npm run size -w @litho-vault/contracts` prints the current headroom under the 24,576-byte limit) |

Out of scope: `contracts/test/Mocks.sol` (test only), `contracts/tools/BatchSimulator.sol` (never
deployed; its code is placed at a vault address in `eth_call` state overrides for simulation).

**Secondary (recommended): signing path in the apps**, where a bug could make a user approve
something other than what they see:

| Path | What to look at |
|---|---|
| `packages/sdk/src/typed-data.ts`, `signatures.ts` | Typed data built from on-chain calls; refusal when calls do not match `callsHash`; bundle validation |
| `packages/sdk/src/decode.ts`, `review.ts`, `simulate.ts`, `inspect.ts` | The 14-field review, the unknown-call warning, simulation |
| `packages/sdk/src/address.ts`, `calls.ts` | `litho1…` addresses (bech32, BIP-173), shown for people's accounts as Thanos Wallet does: decoding must give exactly the account typed, with any checksum, case or prefix error refused. Everything encoded and signed is the 20-byte address |
| `packages/sdk/src/ecosystem.ts`, `token-lists/` | Only contract-verified token-list entries are offered; testnet addresses never apply to chain 9005 |
| `packages/sdk/src/browser.ts`, `wallet.ts`, `packages/walletconnect/src` | Wallet discovery (EIP-6963), chain checks, WalletConnect chain lock, the phone deep links to the Thanos Wallet app |
| `packages/app-core/src/session.ts`, `hooks.ts` | The wallet session: the account shown follows `eth_accounts`, an announced account that differs blocks signing, `signerFor` checks before every signature, each transaction uses the live session, and the sending account (`from`, read from the chain) is compared with the account shown ([ISSUE_LOG.md](ISSUE_LOG.md) #1–#4) |
| `packages/sdk/src/errors.ts` | Wallet errors shown as the wallet's own message, revert data decoded |
| `services/indexer/src` (API) | Public read API and signature submission; CORS allows `https://thanos.fi` and `null` by default ([ISSUE_LOG.md](ISSUE_LOG.md) #10) |
| `apps/extension/src/thanos-bridge.ts` | Extension signing bridge (exact-origin tab matching) |
| `apps/desktop/electron` | Electron security settings |

## Threat model (summary)

- Up to threshold − 1 signers are malicious or compromised; agents are untrusted beyond their envelope;
  guardians are trusted only for recovery after the delay; the AI attester is trusted only to the
  extent the vault's AI mode gives it (it can escalate or block, never approve).
- Anyone can call any function, submit signatures, relay transactions and deploy contracts that the
  vault interacts with (malicious tokens, reentrant targets, EIP-1271 signers that lie).
- The RPC used by the apps may be unreliable; the contract is the source of truth.

## Invariants the tests assert

1. No call executes without `threshold` distinct approvals from current signers (with at least
   `minHumanApprovals` humans) under the current configuration epoch.
2. Any configuration change increments the epoch and voids every pending proposal and recovery request.
3. Configuration can only change through the account's own self-calls (proposals).
4. Execution is atomic; reentrancy into any state-changing function reverts.
5. Timelocks cannot be bypassed except by the protective actions (cancel, cancel recovery, revoke agent).
6. Policy and budget limits hold across batches, days and split transactions; limited-token outflows are
   measured by balance delta.
7. Agents never exceed their envelope and never change configuration.
8. Signatures are bound to chain, vault, proposal, calls, validity window and epoch; no replay.
9. The implementation is locked; clones cannot be re-initialized; no DELEGATECALL/SELFDESTRUCT in the bytecode.

## Build and reproduce

```bash
git checkout <tag>
npm ci                                              # Node.js 22; lockfile-only, registry sources
npm run compile -w @litho-vault/contracts           # solc 0.8.36 from the npm package, no download
npm test -w @litho-vault/contracts                  # 224 tests: unit, security, property and stateful fuzzing, gas limits
npm run coverage -w @litho-vault/contracts          # fails below 95% lines / 90% branches
npm run conformance -w @litho-vault/contracts       # 108 LEP100-15 behaviour vectors
FUZZ_RUNS=500 npm run test:fuzz -w @litho-vault/contracts
npm run fingerprint -w @litho-vault/launch          # compiler, settings, sources SHA-256, code hashes
npm test -w @litho-vault/launch                     # deployment verification, domain separation, rehearsal
npm test -w @litho-vault/sdk                        # signing path, decoding, litho1 addresses
npm test -w @litho-vault/app-core                   # wallet session, account checks
npm test -w @litho-vault/walletconnect              # WalletConnect provider, chain lock
npm test -w @litho-vault/indexer                    # indexer API, CORS, signature submission
npm run typecheck                                   # every workspace
npm run test:e2e -w @litho-vault/web                # browser tests: wallet flows against a local chain
scripts/audit-package.sh                            # all of the above, packaged with checksums
```

Record the output of `npm run fingerprint` in the audit report. The mainnet deployment record must show
the same `build.sourcesSha256` (the key ceremony checks this).

Static analysis: Slither 0.11.6 runs in CI with `--fail-medium`; triaged detectors and reasons are in
`packages/contracts/slither.config.json` and [SECURITY_TEST_MATRIX.md](SECURITY_TEST_MATRIX.md).

## Reports and prior findings

- [ISSUE_LOG.md](ISSUE_LOG.md): issues found and fixed since the previous package (wallet session, review screen, connection paths, indexer API, deployment tooling), with root causes and tests.
- [SECURITY_TEST_MATRIX.md](SECURITY_TEST_MATRIX.md): contract test matrix, Slither triage, fixed issues, known limits.
- [CONFORMANCE_REPORT.md](CONFORMANCE_REPORT.md): all 108 vectors with expected and actual results.
- [LEP100_15_EVM_PROFILE.md](LEP100_15_EVM_PROFILE.md), [LEP100_15_COMPLIANCE.md](LEP100_15_COMPLIANCE.md): how this implementation reads the draft standard.
- [MIGRATION_PLAN.md](MIGRATION_PLAN.md): moving vaults to a new account version (accounts are immutable).
- [SECURITY_REVIEW_M2_M3.md](SECURITY_REVIEW_M2_M3.md): internal review of the apps and services.
- `docs/rehearsal/local-31337.md`: the 16-step rehearsal on a local chain (regenerated on every CI run).

## Known limits and design decisions to review

- EVM target Paris and OpenZeppelin 5.0.2 (no PUSH0/MCOPY/transient storage) until Lithosphere confirms support.
- No upgrade or pause mechanism, by design; incident response is per vault (see [INCIDENT_RESPONSE.md](INCIDENT_RESPONSE.md)).
- The threshold may not exceed the number of human signers; agents cannot approve configuration changes.
- Budget accounting uses `block.timestamp` days (UTC).
- Native Lithic/LithoVM is out of scope: this is the EVM deployment track on chain 9005. Lithic's
  compiler (`lithc` 0.2.0) is a preview and its native target cannot yet express this account
  (README, "Deployment track").
- The account is 75 bytes below the EIP-170 limit, so fixes inside it may need code moved out (`helpers/SpendOracle.sol` is where that code goes; the agent accountability rule and the
  spend decoder both live there for this reason)
  (as `LithoVaultLens` was). A finding that needs a new account version is shipped as a new
  factory; existing vaults move with the migration tooling.

## Areas we would most like reviewed

1. Measured outflows of limited tokens (`BudgetGuard`, `_execute`): balance deltas, inflows in the
   same batch, tokens that lie about balances.
2. The protective-action timelock exemption (cancel, cancel recovery, revoke agent): can anything
   else be smuggled into a batch that skips the delay?
3. Signature bundles (`approveWithSignatures`, `executeWithSignatures`): sorting, EIP-1271 signers
   that change their answer, signer removal between signing and execution.
4. The shared guards (AI, recovery, freeze) serving every account: cross-account influence, the
   freeze `gate` on every execution, recovery epoch binding.
5. Factory salt derivation (commits to creator, salt and initial configuration): front-running and
   address prediction.
6. The apps' signing path above: whether a user can be shown one thing and sign another.
7. The wallet session (`app-core/session.ts`, `hooks.ts`): a wallet that reports one account and
   signs with another is detected after sending (ISSUE_LOG.md, residual risk under #3); whether any
   flow can still sign from an account other than the one shown before that check.
8. The indexer API's CORS allowance for `Origin: null` and its signature-submission endpoint.

## Contacts

| Role | Name | Contact |
|---|---|---|
| Technical lead | | |
| Contracts engineer | | |
