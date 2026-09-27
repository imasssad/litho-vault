# Litho Vault + Thanos MultiSig

LEP100-15 multisignature smart accounts for Lithosphere, built as Solidity/EVM contracts for Lithosphere Mainnet (chain ID 9005). This repository is being delivered in three milestones; this is **Milestone 1: secure smart-account contracts**.

| Milestone | Scope | Status |
|---|---|---|
| 1 | Account, factory and guard contracts; security and fuzz test suite; contract CI | Delivered in `packages/contracts` |
| 2 | SDK, Thanos MultiSig app features, transaction review UX, signing | Planned |
| 3 | Conformance runner, indexer, monitoring, full CI/CD, mainnet rehearsal | Planned |

## What the contracts do

A **Litho Vault account** is a smart account controlled by M-of-N signers:

- Propose, approve, revoke, execute and cancel proposals. A proposal is an **atomic batch** of calls: LITHO transfers, LEP100/ERC-20 transfers, NFTs (ERC-721/1155) and arbitrary contract calls. Any failed call reverts the whole batch.
- **Off-chain approvals** (EIP-712): signers sign a typed message in their wallet; anyone can submit the signatures, so signers do not need gas.
- **Signer types:** normal wallets and hardware/HSM/MPC keys (`KEY`), contract signers via EIP-1271 (`CONTRACT`), bounded automated agents (`AGENT`) and recovery guardians (`RECOVERY`). An account can itself be a signer of another account (nested multisigs).
- **Administration by self-call only:** adding, removing or replacing signers, changing the threshold or any guard setting is a proposal that targets the account itself and goes through the same approvals and timelock as a payment.
- **Configuration epoch:** every configuration change voids all pending proposals, so approvals collected under an old signer set or policy can never be used.

Guards (Tasklist §1–2):

| Guard | What it enforces |
|---|---|
| Signature Validator | EIP-712 approval digests bound to chain, account, proposal, calls, validity and epoch; EOA and EIP-1271 verification; the account's own EIP-1271 |
| Timelock Guard | A default delay for every proposal, plus longer per-function delays for configuration changes |
| Policy Guard | Target deny/allow lists and per-transaction limits for LITHO and tokens, applied to every proposal |
| Budget Guard | Daily spending caps per asset, counted on-chain at execution. For limited tokens the account also measures its actual balance change, so swaps, bridge burns and `transferAndCall` transfers count too |
| Agent Guard | Per-agent envelope: validity window, allowed targets and functions, per-asset limits (fail closed), daily transaction cap, human cosigners. Agents can never change settings or raise their own permissions |
| AI Transaction Guard | Optional. Assessments signed by a configured attester, bound to the exact proposal, with expiry. Modes: off, advisory, required review, policy guard (raises the approval requirement by risk, or blocks). AI never approves anything |
| Recovery Guard | Optional. Guardians can replace a lost key after a quorum and a delay; owners can cancel; requests expire and are voided by any configuration change. Guardians cannot move funds |
| Trace events | Every state change emits a typed event for indexers and monitoring |

The Signature, Timelock, Policy, Budget and Agent guards live in the account. The AI Transaction Guard and Recovery Guard are shared contracts (deployed once) that keep separate state per account; each account's settings in them can only be written by that account's own self-calls, and proposals are not allowed to call them directly. `LithoVaultLens` is a stateless read helper (approval status, proposal state) built on the account's own `evaluate` view.

Emergency actions (cancelling a proposal or a recovery request, revoking an agent) skip the timelock, so a response is never slowed down by it.

## Repository layout

```text
packages/contracts/
  contracts/
    LithoVaultAccount.sol        account (proposals, execution, administration)
    LithoVaultFactory.sol        deterministic CREATE2 factory (EIP-1167 clones)
    LithoVaultLens.sol           read-only helper for wallets, SDKs and indexers
    core/                        shared types, storage, events, errors
    modules/                     Signature, Timelock, Policy, Budget and Agent guards
    guards/                      shared AI Transaction and Recovery guards
    test/Mocks.sol               test-only contracts
  test/                          141 tests incl. property-based and stateful fuzzing, gas limits
  scripts/                       deploy, contract-size gate, coverage gate
docs/SECURITY_TEST_MATRIX.md     Milestone 1 test report
.github/workflows/contracts.yml  contract CI
```

## Build and test

Requires Node.js 22.

```bash
npm ci                              # locked install
cd packages/contracts
npm run compile                     # solc 0.8.36 (pinned npm build), EVM target Paris
npm test                            # all tests
npm run coverage                    # coverage report; fails below 95% lines / 90% branches
npm run test:fuzz                   # fuzz tests at 150 runs per property
npm run size                        # fails if a contract exceeds 24,576 bytes
npm run deploy:local                # deploys guards, implementation, factory and lens on a local chain
```

`npm run deploy:lithosphere` deploys to chain 9005 using `DEPLOYER_PRIVATE_KEY` and `LITHO_RPC_URL`, and refuses to run without `CONFIRM_MAINNET=YES`. Mainnet deployment is part of Milestone 3 and comes after the external audit.

## Design decisions

- **EVM target Paris** and **OpenZeppelin 5.0.2**: the bytecode avoids newer opcodes (PUSH0, MCOPY, transient storage) until Lithosphere mainnet support for them is confirmed. OpenZeppelin 5.1+ uses MCOPY.
- **Threshold ≤ human signers:** agents can never approve configuration changes, so a threshold that needed agents would lock the account's settings. Agents can still stand in for humans on payments, within their envelopes and the human minimum.
- **No upgrades, no delegatecall from proposals:** accounts are clones of one fixed implementation. The implementation bytecode contains no DELEGATECALL, CALLCODE or SELFDESTRUCT (checked by a test).
- **Native LithoVM (Lithic):** not in this milestone. The public Lithic compiler emits placeholder bytecode, so the native path waits for a production compiler from KaJ Labs.

See [docs/SECURITY_TEST_MATRIX.md](docs/SECURITY_TEST_MATRIX.md) for the full test report and known limits.
