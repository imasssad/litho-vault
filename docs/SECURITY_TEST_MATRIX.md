# Milestone 1 security test report

Contracts: `packages/contracts` (Solidity 0.8.36, EVM target Paris, OpenZeppelin 5.0.2).
Suite: 184 tests in `packages/contracts/test` (141 at the Milestone 1 delivery; since then the conformance self-checks, the revocation, delay and AI-escalation hardening, the emergency freeze and the shared signing vectors), including 8 property-based fuzz tests (one stateful, model-based) and gas-limit tests at maximum sizes.
Coverage (solidity-coverage) of the audited contracts: **100% of lines, 97.0% of branches** (514 of 530). CI fails below 95% lines or 90% branches; the gate's total (96.4% / 95.5%) also counts `tools/BatchSimulator.sol`, which is never deployed and is exercised by the SDK's simulation tests instead.
Static analysis: Slither 0.11.6, triaged below.

Reproduce:

```bash
npm ci
cd packages/contracts
npm test            # all tests
npm run coverage    # coverage + gate
npm run test:fuzz   # fuzz tests at 150 runs per property
npm run size        # EIP-170 contract size gate
```

## Tasklist §8 — Security validation

Test names are quoted from the files below; `NN` is the file prefix in `packages/contracts/test/`.

| # | §8 item | How it is prevented | Tests |
|---|---|---|---|
| 1 | Threshold bypass | Approvals are counted live from the current signer set; the human minimum always applies; AI can only raise the requirement, and a raised requirement needs human approvals | 02 "proposes, auto-approves the proposer, approves, executes once"; 07 "agents alone never satisfy the human minimum"; 09 "AI never adds approvals", "an AI-raised requirement must be met by humans; agent approvals do not count toward it"; 11 "threshold boundary" (fuzz) |
| 2 | Duplicate approvals | One approval per signer per proposal; signature bundles must be strictly sorted | 02 "rejects duplicate approvals and does not double count"; 04 "rejects unsorted or duplicated signer entries"; 08 recovery `AlreadyApproved`; 11 "approval and revocation ordering" (fuzz) |
| 3 | Replay attacks | One execution path; a proposal is marked executed before any call and can never run again; a revoked approval cannot be restored with the signer's earlier signature | 04 "an executed proposal cannot be executed again with the same signatures (replay)", "a revoked approval cannot be restored by replaying the signer's signature"; 02 execute-once; 11 "nonces" (fuzz) |
| 4 | Cross-chain replay | EIP-712 domain binds chain ID and account address | 04 "signatures for one chain are rejected on another"; 04 "signatures for one account are rejected by another with the same proposal ID" |
| 5 | Signer removal | Invariants re-checked after every change; removed signers stop counting immediately | 03 "removes a signer…", "refuses to remove a signer when the threshold or human minimum would break", "cannot remove the last human even with agents present"; 08 "cannot remove guardians below an enabled recovery quorum" |
| 6 | Malicious signer replacement | Replacement keeps slot and type; new signer must be fresh, non-zero, not the account; agent permissions never carry over | 03 "refuses malicious replacements"; 07 "replacing an agent gives the new key no permissions"; 08 "guardians can only replace KEY or CONTRACT signers with a fresh address" |
| 7 | Nonce reuse | Proposal IDs are sequential and unique; the digest includes the ID | 11 "nonces: proposal IDs are unique and strictly increasing" (fuzz); 04 "a signature for one proposal cannot approve a different (mutated) proposal" |
| 8 | Reentrancy | Lock on every state-changing entry point; effects before interactions; admin functions reachable only as self-calls | 10 "blocks executing a DIFFERENT ready proposal from inside an execution (the lock, not AlreadyExecuted)", "blocks re-entering approve, propose, revoke, cancel and the signature paths", "a recovery cannot be applied from inside an execution" |
| 9 | Transaction mutation | EIP-712 digest covers every call, value, calldata byte, validity, metadata and epoch | 04 mutated-proposal test; 11 "digests: the contract's EIP-712 digest equals a wallet's, and any mutation changes it" (fuzz); 09 assessment bound to the call list |
| 10 | Batch failure / revert | Batches are atomic; any failed call reverts everything, including budget use | 02 "reverts the whole batch if any call fails…", "reverts atomically when the account lacks the LITHO"; 06 "a failed batch does not consume budget"; 11 "daily budget" (fuzz) |
| 11 | Policy bypass | Policy is account-wide, not opt-in; limits aggregate per batch; token amounts decoded; malformed token calldata counts as the maximum; actual balance decreases of limited tokens are measured and charged; proposals cannot call the shared guards directly | 06 all tests, incl. "06b · Measured outflows"; 05 "policy changes are timelocked configuration changes that void pending proposals"; 10 "proposals cannot call the shared guards directly (settings bypass)" |
| 12 | Timelock bypass | Delay fixed at creation; changing a delay is itself delayed, and also waits for the delay being changed; signatures cannot skip it | 05 "cannot be bypassed by lowering the delay first", "lowering a function's delay waits for that function's current delay, even if changing delays has none", "cannot be bypassed through the signature path"; 11 "timelock edges" (fuzz) |
| 13 | Recovery abuse | Opt-in; guardian quorum + delay + expiry window; bound to the configuration epoch; owners can cancel; cannot move funds | 08 all tests |
| 14 | Agent permission escalation | Envelope setters are self-call only; agents can never propose or approve self-calls; asset limits fail closed; re-adding does not revive permissions; agent-approved executions cannot move more of a limited token than declared | 07 "cannot increase its own permissions", "cannot approve a human proposal outside its envelope, or any admin change", "removing and re-adding an agent does not revive its old permissions"; 06b "agent-approved executions may not move more of a limited token than their calldata declares" |
| 15 | Malicious calldata | Failed calls are contained; no fallback; re-initialization impossible; no DELEGATECALL/CALLCODE/SELFDESTRUCT in the bytecode | 10 "contains a return-data bomb and garbage self-calls as ordinary failures", "the account bytecode has no DELEGATECALL, CALLCODE or SELFDESTRUCT"; 06 malformed token calldata |
| 16 | Contract signer verification | EIP-1271 via OpenZeppelin SignatureChecker; the account itself implements EIP-1271 for nesting | 04 "supports EIP-1271 contract signers", "nests multisigs: a child account approves in its parent through its own quorum"; 09 "accepts an EIP-1271 attester" |
| 17 | Invalid / stale AI assessments | Attester signature over account, proposal, calls and epoch; expiry; newer-only replacement; open proposals only; a lost or hostile attester cannot lock the vault's settings (unanimous humans can always pass self-calls) | 09 "rejects invalid, forged, mutated, stale and expired assessments", "assessments cannot be recorded for closed or stale proposals", "FAIL_CLOSED: unanimous humans can still change the vault's own settings, but not move funds" |

## Design flaws found in the Lithic reference, and how this implementation avoids them

| # | Flaw in `LSCLMultiSigAccount.lithic` | Fix | Test |
|---|---|---|---|
| 1 | `execute_with_signatures` never checked executed, cancelled, epoch or expiry (signature replay could drain funds) | Signatures only add approvals; every execution goes through one path that checks all of them | 04 replay and stale-epoch tests |
| 2 | `cancel` could never succeed (it ran inside `execute`'s reentrancy lock) | Self-call cancel does not take the lock; the proposer can also cancel directly | 02 "quorum can cancel any proposal through a self-call (no reentrancy deadlock)" |
| 3 | Policies were optional per proposal; admin changes were never timelocked | Account-wide policy and per-function timelocks for self-calls | 05, 06 |
| 4 | Budgets counted only native LITHO, not tokens | ERC-20/LEP100 `transfer`, `transferFrom`, `approve`, `increaseAllowance` amounts are decoded and counted | 06 "counts LEP100/ERC-20 transfer, approve, increaseAllowance and transferFrom(from account)" |
| 5 | A revoked agent's pending approvals still counted | Revocation bumps the epoch (voids pending proposals); approvals are counted live | 07 "revoking an agent voids every pending proposal it approved" |
| 6 | Recovery approvals from removed guardians still counted; requests never expired | Requests are bound to the epoch, expire after a window, and approvals are counted live | 08 "any configuration change … voids pending requests", "expires after the execution window" |
| 7 | Removing and re-adding a signer duplicated its ID and double counted it | One array of unique signers (swap-and-pop removal); invariants fuzzed | 03 remove tests; 11 governance-sequence fuzz |
| 8 | The threshold counted recovery and agent signers (unreachable or agent-controlled quorums) | Threshold ≤ human signers; guardians never count | 01 "guardians do not count toward the threshold", "threshold that would need an agent" |
| 9 | Anyone could overwrite a proposal's AI assessment | Only the configured attester's signature counts; only a newer assessment can replace an older one | 09 forged/stale assessment tests |
| 10 | The factory's predicted address did not match the deployed one | `predictAddress` and `createAccount` use the same salt derivation | 01 "predicts the CREATE2 address and deploys there" |

The seven guard modules are no longer orphaned: every guard is wired into execution and has its own tests (files 05–09).

## LEP100-15 conformance areas (Tasklist §9)

| Area | Tests |
|---|---|
| Initialization | 01 |
| Proposals | 02 |
| Approvals | 02, 04, 11 |
| Revocation | 02, 11 |
| Execution | 02, 11 |
| Cancellation | 02 (proposer and quorum), 03 (stale proposals) |
| Batching | 02, 06 |
| Signer rotation | 03, 08 |
| Threshold changes | 03, 11 |
| Signature validation | 04 |
| Replay protection | 04, 11 |
| Policies | 06 |
| Recovery | 08 |
| Agent permissions | 07 |
| AI assessments | 09 |
| Provenance | 09 (receipt hash is part of the signed assessment, stored and emitted) |
| Expiry / timelock | 02, 05, 11 |

Milestone 3 turns the 43 descriptive vectors from the vendor repository into an executable conformance runner.

## Hardening pass

Findings from static analysis and an adversarial review of the Milestone 1 code, all fixed with regression tests.

| # | Finding | Severity | Fix | Test |
|---|---|---|---|---|
| H1 | A proposal could call the shared AI or Recovery guard directly and change the account's settings without the self-call timelock, the epoch bump or the guardian check | High | Proposals may not target the shared guards; their settings are only reachable through the account's self-calls | 10 "proposals cannot call the shared guards directly (settings bypass)" |
| H2 | Token limits only saw decoded calldata, so swaps, bridge burns or `transferAndCall` could move a limited token uncounted | High | Balances of limited tokens (max 16) are measured before and after each batch; the larger of declared and measured is charged, using limits captured before the batch; agent-approved batches may not exceed what they declare | 06b "Measured outflows" (7 tests) |
| H3 | `RecoveryGuard.approve(address,uint256)` shared the ERC-20 `approve` selector (Slither `erc20-interface`): wallets and the spend decoder would read a recovery approval as a token approval | Medium | Guard functions renamed (`proposeRecovery`, `approveRecovery`, `executeRecovery`, `setConfig`, `cancelRequest`) | 08 all tests |
| H4 | Emergency responses (cancel a proposal, cancel a recovery, revoke an agent) waited for the default timelock | Medium | Proposals made only of these protective self-calls run without delay; anything else in the batch restores the delay | 05 "emergency actions … skip the timelock" |
| H5 | External calls before state writes in the guard forwarders, the factory and the recovery guard (Slither `reentrancy-benign` / `reentrancy-events`) | Low | Reordered to checks-effects-interactions | Slither re-run |
| H6 | Account bytecode close to the 24,576-byte limit after H1–H2 | — | Status views moved to the stateless `LithoVaultLens` (built on the account's `evaluate` view, same counting as execution); duplicate getters removed | `npm run size`; all status assertions now go through the lens |

Slither triage (remaining results after the fixes):

| Detector | Location | Verdict |
|---|---|---|
| `uninitialized-state` | `_proposalCalls` | False positive: written through `push()` storage references |
| `uninitialized-local` | `previous`, `count` | Intentional zero start values |
| `reentrancy-benign` | `_execute` budget write after calls | By design: the measured outflow can only be known after the calls; runs under the reentrancy lock and any failure reverts the whole batch |
| `calls-loop`, `timestamp`, `low-level-calls` | Batch execution, timelocks | By design; validator timestamp influence (seconds) is irrelevant to delays of hours or days |

Gas at maximum sizes (Hardhat, Paris; Lithosphere's block gas limit to be confirmed in the mainnet rehearsal):

| Operation | Gas |
|---|---|
| Propose a 64-call batch | 7.76M |
| Execute it with 25 off-chain signatures, 50 signers | 2.74M |
| Execute with 16 limited tokens and a native limit, 50 signers | 1.64M |
| Typical 2-of-3: create account / propose / approve / execute | 389k / 284k / 63k / 120k |

## Emergency freeze (LEP100-15 §74, additional scope)

| Property | How it is enforced | Tests |
|---|---|---|
| Opt-in, settings in range | `FreezeGuard.setConfig`: threshold ≥ 1, duration 1 h–7 days, cooldown ≤ 30 days; written only by the account (an approved proposal) | 14 "is off until the owners enable it", "refuses settings outside the allowed ranges", "settings are per account" |
| Defined trigger | Distinct human signers, each vote valid 24 h, counted live; threshold capped at the human count | 14 "starts when the threshold of human signers vote…", "votes expire after 24 hours", "counts votes from the current signers only…" |
| What it blocks | The AI guard's `gate` returns FROZEN when a proposal calls anything but the account or the FreezeGuard | 14 "blocks transfers and any call out of the vault", "a batch that mixes a configuration change with an outgoing call is blocked as a whole" |
| Earlier EIP-1271 signatures | Not paused (no room left in the account's 24 KB); owners withdraw them with `approveHash(hash, false)`, a self-call that runs while frozen | 14 "while frozen the owners can still withdraw a hash the vault signed earlier" |
| Owners keep control | Self-calls and FreezeGuard calls still execute | 14 "still lets the owners rotate keys and change settings while frozen", "can be lifted early by an approved proposal" |
| Maximum period and abuse limit | Ends after `duration`; voters cooled down; owners can lift and remove a signer | 14 "ends by itself after the configured duration", "the signers who started a freeze cannot start another until the cooldown passes", "one compromised key with threshold 1 cannot keep the vault frozen" |
| Conformance | 7 executable vectors, area "emergency freeze" | `conformance/lep100-15.vectors.json` |

## Known limits (documented, by design)

- Token spend decoding covers ERC-20 `transfer`, `transferFrom` (from this account), `approve` and `increaseAllowance`; for tokens with a limit, the actual balance decrease is measured as well. Tokens **without** a limit are not measured, and allowances granted through undecoded functions are not counted; restrict those with the target allowlist, and give agents only specific targets and selectors.
- Daily budgets reset at 00:00 UTC (calendar days, not a rolling 24-hour window), so up to two days' budget can move within a few minutes around midnight.
- Every configuration change voids all pending proposals (they must be re-proposed). This is deliberately strict.
- An agent's daily budget is consumed whenever its approval counts toward an execution, even when humans alone would have been enough.
- Measured outflows are the net balance change of the whole batch, so an inflow of the same token in the same batch (e.g. a withdrawal) offsets an undeclared outflow. Restrict limited tokens' undecoded functions (such as `transferAndCall`) with the target allowlist and agent selectors.
- `executeWithSignatures` is callable by anyone (relayers), so an agent without `canExecute`, or an outsider, can execute a proposal that is already ready; it cannot add approvals or bypass any check.
- A signer can only revoke an approval recorded on-chain. An off-chain signature that was shared but never submitted cannot be withdrawn; approve on-chain and then revoke to make sure it never counts.
- The EVM target is Paris for compatibility. Moving to a newer EVM version needs confirmation of Lithosphere mainnet support.
- These tests are not a substitute for the independent audit in Tasklist §14.
