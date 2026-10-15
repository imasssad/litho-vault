# LEP100-15 draft: requirement-by-requirement status

Litho Vault's Solidity contracts (the EVM deployment track on chain 9005) checked against the
LEP100-15 draft in `KaJLabs/lithic` (`packages/standards/lep100/LEP100-15.md`, commit `b5547d4`,
read 2026-10-15). The draft is not frozen and has no official conformance suite yet, so this is
not a certification. Encoding choices for the 12 values the draft leaves open are in
[LEP100_15_EVM_PROFILE.md](LEP100_15_EVM_PROFILE.md); they and this comparison are with the standard
owners (the chain owner and its technical approver) for agreement, with the shared signing vectors
in `packages/contracts/conformance/lep100-15.signing-vectors.json`.

Status: **Meets**: behaves as specified. **Equivalent**: the same behaviour under another name or
shape. **Differs**: a deliberate difference, explained. **Not yet**: not implemented. **N/A**: does
not apply to an EVM implementation.

## Core (§8–§35)

| § | Requirement | Status | Notes |
|---|---|---|---|
| 8 | `1 ≤ threshold ≤ active signers`, never violated | Meets | `init-*`, `admin-remove-invariant`, `admin-threshold-malicious` |
| 9 | Account state (signers, threshold, nonce, proposals, approvals, policies, agents, AI, recovery) | Equivalent | Same data; storage layout is not normative |
| 10 | `Call { target, value, data, operation }`; delegate call disabled | Differs | No `operation` field: every call is `CALL`; `DELEGATE_CALL` does not exist (`proposal-no-delegate`) |
| 11–12 | Signature bound to standard, version, chain, account, nonce, calls, validity, policy | Differs | EIP-712 domain `LithoVault` v1 (chain, account) + proposal id, calls, `executableAt`, `validUntil`, `metadataHash`, `configEpoch`. The `"LEP100-15"` tag is not in the digest (it is exposed by `standard()`); the configuration epoch takes the place of the policy hash. `domain-*` vectors |
| 13 | Unique nonce per proposal, any execution order, never re-executed | Meets | Proposal id = nonce (`proposal-nonce-monotonic`, `proposal-nonce-collision`, `execute-once`) |
| 14–15 | PENDING / READY / EXECUTED / CANCELLED / EXPIRED | Equivalent | Stored: pending, executed, cancelled. READY and EXPIRED are derived (SDK `ProposalState`, indexer) |
| 16 | Core interface | Equivalent | `propose(calls, validAfter, validUntil, metadataHash) → id` (no `policy_hash` argument; id is a `uint256`), `approve`, `revoke`, `execute`, `cancel`, `proposal`/`proposalCalls`, `evaluate` (approval counts), `isApproved`, `threshold`, `signerCounts`, `signerType` (is signer), `proposalCount` (next nonce) |
| 17 | Off-chain signature execution | Meets | `approveWithSignatures`, `executeWithSignatures`; SDK approval bundles and relay |
| 18–20 | Signature scheme field; signer descriptor with scheme and verifier | Differs | Signers are addresses: secp256k1 keys, or contracts verified by EIP-1271. Other algorithms (Ed25519, P-256, post-quantum) plug in as contract signers |
| 21 | Contract signature validation; EIP-1271 adapter allowed | Meets | `signature-contract`; the account is itself EIP-1271 (nesting) |
| 22 | Approval rules (active signer, existing, unexecuted, unexpired, unique) | Meets | `approve-*` |
| 23 | Revocation before execution; READY → PENDING | Meets | `revoke-*` |
| 24 | Execution conditions; state marked before external calls | Meets | Executed flag set before calls, plus a reentrancy guard |
| 25 | Atomic batches | Meets | `batch-atomic-failure`, `batch-multiple-calls` |
| 29–30 | Administration only by account authorization, through self-calls | Meets | `admin-unilateral`, `admin-add-requires-account`, `agent-cannot-configure` |
| 31–34 | Add, remove, atomic replace, threshold change | Meets | `admin-*`, `rotation-old-signer-loses-access` |
| 35 | Timelocks for high-risk administration | Meets | Default and per-function delays; `timelock-*` |

## Policy, AI, agents (§36–§60)

| § | Requirement | Status | Notes |
|---|---|---|---|
| 36–37 | Limits, allow/deny lists, daily limits, AI requirements, human minimum, timelock | Meets | Function selectors are restricted per agent; destination-specific limits are by allow list |
| 39 | AI output never counts as an approval | Meets | `ai-not-approval` |
| 40 | AI transaction explanation | Not yet | Additional scope #3 |
| 41–42 | Assessment: tx, profile, 0–10,000 score, recommendation, reason, receipt, expiry | Meets | Signed by the vault's chosen attester (`ai-bound-to-tx`, `ai-tampered-score`, `ai-stale`) |
| 43–44 | On-chain AI request and fulfilment | Differs | No on-chain request: the attester's signed assessment is submitted and verified on-chain, which is the external-execution → signed response → deterministic verification path of §92–93 |
| 45 | Provenance receipt hash | Meets | `provenance-receipt`, `provenance-newer-only` |
| 46 | zk-verifiable AI (LEP100-5) | Not yet | Optional; needs a LEP100-5 verifier on chain |
| 47–48 | Modes ADVISORY / REQUIRED_REVIEW / POLICY_GUARD; fail modes | Meets | Plus OFF; `ai-unavailable-*` |
| 49–50 | Intent-to-transaction, intent commitment | Not yet | Optional (MAY) |
| 51–53 | Agent envelope; forbidden capabilities | Meets | Validity window, per-tx and per-day limits, transactions per day, targets, selectors, human co-signers, propose/approve/execute flags, AI receipt requirement; `agent-*` |
| 56 | Anomaly detection | Not yet | Optional; additional scope #4 |
| 57 | Dynamic threshold escalation, never lowering the baseline | Meets | `ai-risk-escalation`, `ai-risk-block` |
| 58 | Minimum human signers | Meets | `policy-human-minimum`, `agent-human-min` |
| 59 | Budget integration (LEP100-3) | Equivalent | Spending budgets per asset and per agent; no AI-service cost budget |
| 60 | Capability declarations (`requires …`) | N/A | Lithic language feature |

## Modules, events, recovery, freeze (§61–§77)

| § | Requirement | Status | Notes |
|---|---|---|---|
| 61–68 | LSCL module split | Equivalent | Account, factory, `SignatureValidator`, `PolicyGuard` (includes budgets), `AgentGuard`, `AITransactionGuard`, `TimelockGuard`, `RecoveryGuard`, `FreezeGuard`; trace = events + indexer |
| 69 | Equivalent events for important state changes | Differs | All present except `ThresholdReached` (the indexer derives readiness) and the AI request/timeout events (no on-chain request, §43). `ApprovalAdded`/`ApprovalRevoked` carry no running count |
| 70 | Error identifiers | Equivalent | Custom errors mapped to `LEP15_*` names in the conformance runner |
| 71–73 | Opt-in recovery: guardians, threshold, delay, owner cancel, signer replacement only | Meets | `recovery-*` |
| 74 | Emergency freeze: who, what, how lifted, maximum period, no backdoor | Meets | `freeze-*`; documented in the user guide |
| 75–77 | Cryptographic migration without changing the account; mixed algorithms | Equivalent | `replaceSigner` to a contract signer that verifies the new algorithm; the account address is unchanged |

## Interoperability and process (§78–§117)

| § | Requirement | Status | Notes |
|---|---|---|---|
| 82–84 | Thanos MultiSig flow and proposal screen | Equivalent | The review shows action, asset, amount, recipient, contract, function, decoded and raw calldata, simulation, required and current approvals, timing and expiry, policy warnings and fee; the network is in the app's network badge; the AI assessment (with receipt check) is on the proposal page. The execution transaction is in the history. Thanos MultiSig in Thanos Wallet follows the §82 creation flow and shows the §83 fields in order (Thanos-Wallet PR #52, not merged yet) |
| 85 | Canonical JSON proposal exchange; digest derived from data, not a supplied hash | Equivalent | Approval bundles and prepared-batch files carry the data; the digest is always recomputed from chain data. The draft's exact JSON shape is not yet offered as an export |
| 86 | AI assessment JSON | Equivalent | SDK receipt and assessment objects; not in the draft's exact shape |
| 89 | Generic logic must not hard-code chain 9005 | Meets | Chain ID comes from the EIP-712 domain at runtime |
| 92–93 | Deterministic consensus; AI only through signed or proven results | Meets | |
| 94 | Replay, cross-chain, duplicates, malleability, reentrancy, delegate, signer removal, compromise, metadata, blind signing | Meets | Contract tests and the apps' decoding and unknown-call warnings |
| 95 | AI security (untrusted content, expiry, binding, self-escalation, outage) | Meets | For what is implemented; explanation and anomaly detection are not yet |
| 97 | Minimum conformance tests | Meets | Every item in §97 has at least one of the 108 vectors ([CONFORMANCE_REPORT.md](CONFORMANCE_REPORT.md)). No official suite exists yet |
| 99–100 | Fuzzing and formal invariants | Meets | Stateful invariant fuzzing in the contract tests |
| 105 | Wallet capabilities (discover, read, propose, decode, simulate, approve, revoke, execute, cancel, policies, AI, provenance, agents) | Meets | |
| 106 | Explorer shows proposals semantically | Not yet | Additional scope #5 (needs LithoScan access) |
| 107 | Indexer fields | Meets | `services/indexer` |
| 112 | `standard()` = `"LEP100-15"`, `standardVersion()` = 1 | Meets | |
| 114 | Minimise trusted code; avoid unnecessary upgradeability | Meets | Immutable clones; no admin, owner or upgrade key |
| 116 | Deployment procedure | Meets | `docs/LAUNCH_RUNBOOK.md`, `docs/KEY_CEREMONY.md`, rehearsal script |

## What would change for a frozen standard

The differences above (no `operation` field, digest layout, `policy_hash` argument, bytes32 ids,
`ThresholdReached`, approval counts in events, signer descriptors with a scheme field) all sit in
the account contract, which is within a few bytes of the EVM contract-size limit and is not
upgradeable by design. If the frozen standard requires them, they go into a new account version
deployed with a new factory, and existing vaults move with the migration tooling
([MIGRATION_PLAN.md](MIGRATION_PLAN.md)).
