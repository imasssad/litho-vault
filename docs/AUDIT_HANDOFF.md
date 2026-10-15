# Independent audit handoff

Everything an external auditor needs to review the Litho Vault system before mainnet funding
(Tasklist §14). Send this file with the version tag to be audited.

## Scope

**Primary: smart contracts** (`packages/contracts/contracts`, about 2,000 lines of Solidity 0.8.36,
EVM target Paris, OpenZeppelin 5.0.2)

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
| `guards/FreezeGuard.sol` | Shared: emergency freeze (LEP100-15 §74): signer votes (24 h), duration ≤ 7 days, voter cooldown; consulted by the AI guard's `gate` on every execution (the account adds only the `AccountFrozen` error; 7 bytes below the 24,576-byte limit) |

Out of scope: `contracts/test/Mocks.sol` (test only), `contracts/tools/BatchSimulator.sol` (never
deployed; its code is placed at a vault address in `eth_call` state overrides for simulation).

**Secondary (recommended): signing path in the apps**, where a bug could make a user approve
something other than what they see:

| Path | What to look at |
|---|---|
| `packages/sdk/src/typed-data.ts`, `signatures.ts` | Typed data built from on-chain calls; refusal when calls do not match `callsHash`; bundle validation |
| `packages/sdk/src/decode.ts`, `review.ts`, `simulate.ts`, `inspect.ts` | The 14-field review, the unknown-call warning, simulation |
| `packages/sdk/src/browser.ts`, `wallet.ts`, `packages/walletconnect/src` | Wallet discovery (EIP-6963), chain checks, WalletConnect chain lock |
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
npm test -w @litho-vault/contracts                  # 143 tests: unit, security, property and stateful fuzzing, gas limits
npm run coverage -w @litho-vault/contracts          # fails below 95% lines / 90% branches
npm run conformance -w @litho-vault/contracts       # 101 LEP100-15 vectors
FUZZ_RUNS=500 npm run test:fuzz -w @litho-vault/contracts
npm run fingerprint -w @litho-vault/launch          # compiler, settings, sources SHA-256, code hashes
npm test -w @litho-vault/launch                     # deployment verification, domain separation, rehearsal
```

Record the output of `npm run fingerprint` in the audit report. The mainnet deployment record must show
the same `build.sourcesSha256` (the key ceremony checks this).

Static analysis: Slither 0.11.6 runs in CI with `--fail-medium`; triaged detectors and reasons are in
`packages/contracts/slither.config.json` and [SECURITY_TEST_MATRIX.md](SECURITY_TEST_MATRIX.md).

## Reports and prior findings

- [SECURITY_TEST_MATRIX.md](SECURITY_TEST_MATRIX.md): contract test matrix, Slither triage, fixed issues, known limits.
- [CONFORMANCE_REPORT.md](CONFORMANCE_REPORT.md): all 101 vectors with expected and actual results.
- [SECURITY_REVIEW_M2_M3.md](SECURITY_REVIEW_M2_M3.md): internal review of the apps and services.
- `docs/rehearsal/local-31337.md`: the 16-step rehearsal on a local chain (regenerated on every CI run).

## Known limits and design decisions to review

- EVM target Paris and OpenZeppelin 5.0.2 (no PUSH0/MCOPY/transient storage) until Lithosphere confirms support.
- No upgrade or pause mechanism, by design; incident response is per vault (see [INCIDENT_RESPONSE.md](INCIDENT_RESPONSE.md)).
- The threshold may not exceed the number of human signers; agents cannot approve configuration changes.
- Budget accounting uses `block.timestamp` days (UTC).
- Native Lithic/LithoVM is out of scope: this is the EVM deployment track on chain 9005. No
  production Lithic compiler or native deployment path exists yet (README, "Deployment track").

## Contacts

| Role | Name | Contact |
|---|---|---|
| Technical lead | | |
| Contracts engineer | | |
