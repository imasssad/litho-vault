# Litho Vault

LEP100-15 multisignature smart accounts for Lithosphere (chain ID 9005), and the **Litho Vault** app
that manages them on the web, in a browser extension, on Windows and macOS, and on iOS and Android.

| Milestone | Scope | Status |
|---|---|---|
| 1 | Account, factory and guard contracts; security and fuzz test suite; contract CI | Delivered: `packages/contracts` |
| 2 | SDK; Litho Vault app features and the 14-field transaction review; signing (injected wallets, WalletConnect, Thanos extension, off-chain approvals); web, extension, desktop and mobile apps; browser and SDK tests; builds for every platform | Delivered: `packages/sdk`, `app-core`, `ui`, `walletconnect`, `apps/*` |
| 3 | Executable LEP100-15 conformance suite; indexer and API; monitoring and alerts; full CI/CD with deploy gating; mainnet integration and the 16-step rehearsal; launch pack | Delivered: `conformance/`, `services/*`, `packages/launch`, `.github/workflows`, `docs/` |

Mainnet deployment and funding follow the independent audit ([docs/LAUNCH_RUNBOOK.md](docs/LAUNCH_RUNBOOK.md)).

## Documentation

| Document | For |
|---|---|
| [USER_GUIDE.md](docs/USER_GUIDE.md) | Vault owners and signers |
| [ENGINEERING.md](docs/ENGINEERING.md) | Architecture, SDK, app configuration, indexer API, alerts, CI/CD |
| [LAUNCH_RUNBOOK.md](docs/LAUNCH_RUNBOOK.md) | Testnet, rehearsal, website deploy, version freeze, mainnet, releases, deployment records |
| [DEPLOY.md](docs/DEPLOY.md) | Which workflow deploys the website and which deploys the contracts, and on which chain |
| [MAINNET_APPROVAL.md](docs/MAINNET_APPROVAL.md) | What must be approved before the mainnet deployment, by whom; ownership assignments to confirm |
| [KEY_CEREMONY.md](docs/KEY_CEREMONY.md) | Mainnet deployer key ceremony and record |
| [INCIDENT_RESPONSE.md](docs/INCIDENT_RESPONSE.md) | Incident playbooks and template |
| [MIGRATION_PLAN.md](docs/MIGRATION_PLAN.md) | Moving a vault to a future contract version: planner, steps, verification |
| [AGENT_INTEGRATION.md](docs/AGENT_INTEGRATION.md) | Automated agents (Quantts or any other) on a vault: envelope setup, the headless SDK path, a verified end-to-end test |
| [AUDIT_HANDOFF.md](docs/AUDIT_HANDOFF.md) | Scope, threat model, review priorities and reproduction steps for the external audit; the audit package (`scripts/audit-package.sh`, workflow **audit-package**) |
| [AUTHA_SOURCE_REVIEW_RESPONSE.md](docs/AUTHA_SOURCE_REVIEW_RESPONSE.md) | Response to the 2026-11-02 Autha source review: each finding verified against source, what shipped, and what's blocked on contract size or a product decision |
| [SECURITY_TEST_MATRIX.md](docs/SECURITY_TEST_MATRIX.md) | Contract security tests and Slither triage (Milestone 1) |
| [SECURITY_REVIEW_M2_M3.md](docs/SECURITY_REVIEW_M2_M3.md) | Security review and hardening of the apps and services |
| [CONFORMANCE_REPORT.md](docs/CONFORMANCE_REPORT.md) | All 108 LEP100-15 behaviour vectors and results |
| [LEP100_15_EVM_PROFILE.md](docs/LEP100_15_EVM_PROFILE.md) | The signing and encoding choices this implementation makes where the LEP100-15 draft is still open |
| [LEP100_15_COMPLIANCE.md](docs/LEP100_15_COMPLIANCE.md) | Every section of the LEP100-15 draft and where this implementation meets, matches or differs from it |
| [ADDRESSES.md](docs/ADDRESSES.md) | Published contract addresses and code hashes |
| [rehearsal/](docs/rehearsal) | Rehearsal reports |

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
| AI Transaction Guard | Optional. Assessments signed by a configured attester, bound to the exact proposal, with expiry. Modes: off, advisory, required review, policy guard (raises the approval requirement by risk, or blocks; a raised requirement needs human approvals). AI never approves anything, and unanimous human approval can always change the vault's own settings, so a lost attester cannot lock a vault |
| Recovery Guard | Optional. Guardians can replace a lost key once a quorum approves and a delay (counted from the request) has passed; owners can cancel; requests expire and are voided by any configuration change. Guardians cannot move funds |
| Trace events | Every state change emits a typed event for indexers and monitoring |

The Signature, Timelock, Policy, Budget and Agent guards live in the account. The AI Transaction Guard and Recovery Guard are shared contracts (deployed once) that keep separate state per account; each account's settings in them can only be written by that account's own self-calls, and proposals are not allowed to call them directly. `LithoVaultLens` is a stateless read helper (approval status, proposal state) built on the account's own `evaluate` view.

Emergency actions (cancelling a proposal or a recovery request, revoking an agent) skip the timelock, so a response is never slowed down by it.

## Litho Vault app

One code base for every platform: shared React screens (web, extension, desktop) and a React Native app
(iOS, Android), all on the same SDK and app core.

- **All 17 Tasklist §4 features:** create a multisig, import or watch a vault, add signers, choose the
  threshold, create proposals, batch transactions, approve, revoke, execute, cancel, replace a signer,
  change the threshold, configure policies and recovery, view history, signer status, and approvals and
  execution readiness. Plus security presets, agents and the AI guard, and provenance receipts.
- **Transaction review (§6):** 14 fields — action type, asset, amount, recipient, contract, function,
  decoded and raw calldata, simulation, required and current approvals, expiry/timelock, policy
  warnings, fee. Calls to unknown contracts or functions always show a strong warning first and need
  an explicit acknowledgement.
- **Signing (§7):** sign-in with any browser wallet (EIP-6963 with spoofing detection; the Thanos
  extension bridge; WalletConnect to the Thanos Wallet app; Lithosphere offered to the wallet at
  connect time and signing blocked off-chain), and gas-free
  EIP-712 approvals shared as
  files, links or through the indexer relay.

## Repository layout

```text
packages/contracts/    Solidity contracts, 224 tests, LEP100-15 behaviour suite (108 vectors)
packages/sdk/          TypeScript SDK: vaults, factory, EIP-712, review, simulation, fees, presets, wallets
packages/app-core/     configuration, storage, wallet session, React context shared by the apps
packages/ui/           React screens (web, extension, desktop)
packages/walletconnect/ chain-locked WalletConnect provider
packages/launch/       deploy, verify, publish addresses, 16-step rehearsal
apps/web/              web app (Vite; Docker + nginx with security headers)
apps/extension/        Chrome extension with the hardened Thanos signing bridge
apps/desktop/          Electron app (Windows, macOS, Linux)
apps/mobile/           Expo app (iOS, Android)
services/indexer/      indexer and REST API
services/monitor/      alert rules; email, Telegram, Slack, webhook
deploy/production/     Docker Compose stack behind lithovault.ai (mainnet, chain 9005)
deployments/           deployment records (one per network)
docs/                  documentation and reports
.github/workflows/     ci, platform-builds, deploy (gated on ci), nightly
```

## Build and test

Requires Node.js 22.

```bash
npm ci                                        # locked install
npm run compile -w @litho-vault/contracts     # solc 0.8.36 (pinned npm build), EVM target Paris
npm run typecheck                             # every workspace
npm test -w @litho-vault/contracts            # contract tests; `npm run coverage` enforces 95% lines / 90% branches
npm run conformance -w @litho-vault/contracts # LEP100-15 vectors
npm run test:sdk                              # SDK against a local chain
npm test -w @litho-vault/indexer              # likewise app-core, walletconnect, extension, desktop, monitor, launch
npm run test:e2e -w @litho-vault/web          # browser tests (also extension, desktop)
npm run rehearse -w @litho-vault/launch       # the 16-step launch rehearsal on a local chain
```

Deployment to a testnet or mainnet goes through `packages/launch` (see the runbook); mainnet requires
`CONFIRM_MAINNET=YES`, a version tag and the key ceremony.

## Design decisions

- **EVM target Paris** and **OpenZeppelin 5.0.2**: the bytecode avoids newer opcodes (PUSH0, MCOPY, transient storage) until Lithosphere mainnet support for them is confirmed. OpenZeppelin 5.1+ uses MCOPY.
- **Threshold ≤ human signers:** agents can never approve configuration changes, so a threshold that needed agents would lock the account's settings. Agents can still stand in for humans on payments, within their envelopes and the human minimum.
- **No upgrades, no delegatecall from proposals:** accounts are clones of one fixed implementation. The implementation bytecode contains no DELEGATECALL, CALLCODE or SELFDESTRUCT (checked by a test).
- **Deployment track:** these Solidity contracts are an **EVM deployment** on Lithosphere Mainnet
  (chain 9005 exposes an EVM execution path). They are not a native Lithic/LithoVM deployment and are
  not labelled as one.
- **Native Lithic/LithoVM:** not possible yet (checked 2026-10-15). `lithc` 0.2.0 is a preview: its
  EVM target is stateless, and its native LithoVM v9 target lacks synchronous calls and collection
  storage, which LEP100-15 vaults need; `lithdev` cannot execute deployments; the public 9005 RPC does
  not offer the native discovery methods. The native port needs, from the chain team: the production
  compiler and runtime identities, the enabled native execution interface, the deployment transaction
  format, and the source and artifact verification procedure. The 108 behaviour vectors are data,
  so the same tests can then run against the native runtime.
- **Standard status:** LEP100-15 is a draft that does not yet fix its signing bytes (hash inputs,
  encodings, nonce rules). Until it does, this is an EVM implementation of the draft that passes its
  own 108-case suite, not a certified LEP100-15 conformance claim. The choices it makes are listed in
  [LEP100_15_EVM_PROFILE.md](docs/LEP100_15_EVM_PROFILE.md).

See [docs/SECURITY_TEST_MATRIX.md](docs/SECURITY_TEST_MATRIX.md) and [docs/SECURITY_REVIEW_M2_M3.md](docs/SECURITY_REVIEW_M2_M3.md) for the security reports and known limits.
