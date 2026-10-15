# LEP100-15 conformance report (evm profile)

108 passed, 0 failed, 0 not applicable, 108 vectors.

## initialization

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `init-valid-2of3` | vendor | PASS | ✅ pass | 2-of-3 initializes |
| `init-zero-threshold` | vendor | LEP15_INVALID_THRESHOLD | ✅ pass | zero threshold rejected |
| `init-threshold-over-count` | vendor | LEP15_INVALID_THRESHOLD | ✅ pass | threshold > active signers rejected |
| `init-duplicate-signer` | vendor | LEP15_DUPLICATE_SIGNER | ✅ pass | duplicate signer id rejected |
| `init-agent-only-threshold` | added | LEP15_INVALID_THRESHOLD | ✅ pass | the threshold cannot require agents or guardians |
| `init-human-minimum-above-threshold` | added | LEP15_INVALID_THRESHOLD | ✅ pass | the human minimum cannot exceed the threshold |
| `init-deterministic-address` | added | PASS | ✅ pass | the factory's predicted address is the created address |

## proposal

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `proposal-active-signer` | vendor | PASS | ✅ pass | eligible signer can propose |
| `proposal-recovery-signer` | vendor | LEP15_NOT_SIGNER | ✅ pass | recovery-only signer cannot spend |
| `proposal-nonce-monotonic` | vendor | PASS | ✅ pass | next_nonce increments once per accepted proposal |
| `proposal-unauthorized` | added | LEP15_NOT_SIGNER | ✅ pass | an unauthorized address cannot propose |
| `proposal-hash-deterministic` | added | PASS | ✅ pass | the on-chain digest equals the wallet's EIP-712 digest; validity and metadata are signed |
| `proposal-nonce-collision` | added | PASS | ✅ pass | identical proposals get distinct IDs and digests |

## batch

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `proposal-batch-empty` | vendor | LEP15_CALL_FAILED | ✅ pass | empty batch rejected |
| `proposal-static-value` | vendor | LEP15_CALL_FAILED | ✅ pass | STATIC_CALL with LITHO rejected (EVM profile: every call is a CALL; LITHO sent to a function that cannot accept it fails the whole batch) |
| `proposal-no-delegate` | vendor | PASS | ✅ pass | delegate execution unavailable (the account bytecode has no DELEGATECALL, CALLCODE or SELFDESTRUCT) |
| `proposal-too-many-calls` | added | LEP15_CALL_FAILED | ✅ pass | batches are capped at 64 calls |

## approval

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `approve-unique` | vendor | PASS | ✅ pass | one signer counts once |
| `approve-duplicate` | vendor | LEP15_DUPLICATE_APPROVAL | ✅ pass | duplicate approval rejected |
| `approve-nonsigner` | vendor | LEP15_NOT_SIGNER | ✅ pass | non-signer cannot approve |
| `approve-threshold-detected` | added | PASS | ✅ pass | readiness flips exactly at the threshold |

## revocation

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `revoke-before-execution` | vendor | PASS | ✅ pass | approval can be revoked before execution |
| `revoke-ready-becomes-pending` | added | PASS | ✅ pass | revoking below the threshold makes a READY proposal non-ready |
| `revoke-without-approval` | added | LEP15_NOT_APPROVED | ✅ pass | revoking without an approval is rejected |

## execution

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `execute-under-threshold` | vendor | LEP15_NOT_READY | ✅ pass | under threshold cannot execute |
| `execute-once` | vendor | PASS | ✅ pass | consumed transaction cannot replay |
| `execute-expired` | vendor | LEP15_EXPIRED | ✅ pass | expired proposal cannot execute |
| `execute-cancelled` | vendor | LEP15_CANCELLED | ✅ pass | cancelled proposal cannot execute |
| `batch-atomic-failure` | vendor | LEP15_CALL_FAILED | ✅ pass | any failing core call reverts full batch |
| `execute-at-threshold` | added | PASS | ✅ pass | a threshold-approved proposal executes and runs its calls |
| `execute-nonsigner` | added | LEP15_NOT_SIGNER | ✅ pass | an outsider cannot execute directly |

## replay

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `domain-chain` | vendor | PASS | ✅ pass | chain id mutation changes digest |
| `domain-account` | vendor | PASS | ✅ pass | account mutation changes digest |
| `domain-call` | vendor | PASS | ✅ pass | call mutation changes digest |
| `domain-policy` | vendor | PASS | ✅ pass | policy mutation changes digest (every policy change starts a new configuration epoch, which is signed) |
| `signature-wrong-account` | added | LEP15_INVALID_SIGNATURE | ✅ pass | a signature for another account is rejected |
| `signature-replay` | added | LEP15_ALREADY_EXECUTED | ✅ pass | the same signatures cannot execute twice |
| `signature-other-proposal` | added | LEP15_INVALID_SIGNATURE | ✅ pass | a signature for one proposal cannot approve another |
| `signature-stale-epoch` | added | LEP15_STALE_CONFIGURATION | ✅ pass | signatures collected before a configuration change cannot be used |

## signatures

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `signature-wrong-chain` | vendor | LEP15_INVALID_SIGNATURE | ✅ pass | wrong-chain signature rejected |
| `signature-duplicate-id` | vendor | LEP15_DUPLICATE_APPROVAL | ✅ pass | duplicate off-chain signer rejected |
| `signature-contract` | vendor | PASS | ✅ pass | contract signer validator can satisfy one signer slot |
| `signature-valid` | added | PASS | ✅ pass | off-chain signatures approve and execute |
| `signature-invalid` | added | LEP15_INVALID_SIGNATURE | ✅ pass | a signature by someone else is rejected |

## administration

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `admin-unilateral` | vendor | LEP15_POLICY_VIOLATION | ✅ pass | admin entrypoints require self-call |
| `admin-remove-invariant` | vendor | LEP15_INVALID_THRESHOLD | ✅ pass | signer removal preserves threshold invariant |
| `admin-replace-atomic` | vendor | PASS | ✅ pass | atomic signer replacement retains signer count |
| `config-epoch-stale` | vendor | PASS | ✅ pass | configuration mutation invalidates old pending approvals |
| `admin-add-requires-account` | added | LEP15_POLICY_VIOLATION | ✅ pass | signer addition requires account authorization |

## policy

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `policy-max-value` | vendor | LEP15_POLICY_VIOLATION | ✅ pass | max value per transaction enforced |
| `policy-human-minimum` | vendor | LEP15_POLICY_VIOLATION | ✅ pass | minimum human signer count enforced (EVM profile reports LEP15_NOT_READY: agent approvals never replace the human minimum) |
| `policy-timelock` | vendor | LEP15_TIMELOCK_ACTIVE | ✅ pass | policy timelock enforced |

## ai

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `ai-not-approval` | vendor | PASS | ✅ pass | recorded AI assessment does not increment approvals |
| `ai-stale` | vendor | LEP15_AI_ASSESSMENT_EXPIRED | ✅ pass | expired assessment cannot satisfy required policy |
| `ai-risk-escalation` | vendor | PASS | ✅ pass | AI may increase required threshold but never lower baseline |

## agent

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `agent-target` | vendor | LEP15_AGENT_NOT_AUTHORIZED | ✅ pass | agent target allowlist enforced |
| `agent-value` | vendor | LEP15_AGENT_LIMIT_EXCEEDED | ✅ pass | agent transaction value cap enforced |
| `agent-human-min` | vendor | LEP15_AGENT_NOT_AUTHORIZED | ✅ pass | agent human cosigner minimum enforced (EVM profile: the agent's approval is recorded but does not count until enough humans approve) |
| `agent-self-escalation` | vendor | LEP15_POLICY_VIOLATION | ✅ pass | agent cannot mutate own policy without multisig self-call |

## recovery

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `recovery-disabled` | vendor | LEP15_POLICY_VIOLATION | ✅ pass | recovery is opt-in |
| `recovery-delay` | vendor | LEP15_TIMELOCK_ACTIVE | ✅ pass | guardian quorum cannot bypass recovery delay |
| `recovery-spend` | vendor | LEP15_NOT_SIGNER | ✅ pass | recovery signer cannot ordinary-propose/approve spend |
| `recovery-full-flow` | added | PASS | ✅ pass | a guardian quorum replaces a lost key after the delay |
| `recovery-owner-cancel` | added | LEP15_CANCELLED | ✅ pass | owners can cancel a recovery request immediately |
| `recovery-expiry` | added | LEP15_EXPIRED | ✅ pass | recovery requests expire |
| `recovery-voided-by-config-change` | added | LEP15_STALE_CONFIGURATION | ✅ pass | any configuration change voids open recovery requests |
| `recovery-guardian-cannot-execute` | added | LEP15_NOT_SIGNER | ✅ pass | guardians cannot execute proposals |

## batching

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `batch-multiple-calls` | added | PASS | ✅ pass | several calls execute in one transaction |

## cancellation

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `cancel-by-proposer` | added | PASS | ✅ pass | the proposer can cancel a pending proposal |
| `cancel-by-quorum` | added | PASS | ✅ pass | any pending proposal can be cancelled by an approved self-call |
| `cancel-by-other-signer` | added | LEP15_NOT_SIGNER | ✅ pass | another signer cannot cancel directly |
| `cancel-skips-timelock` | added | PASS | ✅ pass | an emergency cancellation is not delayed by the timelock |

## signer rotation

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `admin-add-signer` | added | PASS | ✅ pass | signers are added through a governed self-call |
| `admin-replace-malicious` | added | LEP15_DUPLICATE_SIGNER | ✅ pass | replacement cannot duplicate a signer or install the account itself |
| `rotation-old-signer-loses-access` | added | LEP15_NOT_SIGNER | ✅ pass | a replaced signer can no longer approve; the new one can |

## threshold changes

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `admin-threshold-update` | added | PASS | ✅ pass | the threshold can be changed by quorum |
| `admin-threshold-malicious` | added | LEP15_INVALID_THRESHOLD | ✅ pass | impossible thresholds are rejected |

## expiry/timelock

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `timelock-cannot-be-lowered-first` | added | LEP15_TIMELOCK_ACTIVE | ✅ pass | lowering the delay is itself delayed |
| `timelock-signature-path` | added | LEP15_TIMELOCK_ACTIVE | ✅ pass | signatures cannot skip the timelock |
| `timelock-per-function` | added | PASS | ✅ pass | configuration changes can have longer delays than payments |
| `expiry-before-timelock-rejected` | added | LEP15_EXPIRED | ✅ pass | a validity window that ends before the timelock is rejected |

## policies

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `policy-deny-target` | added | LEP15_POLICY_VIOLATION | ✅ pass | denied contracts cannot be called |
| `policy-allowlist` | added | LEP15_POLICY_VIOLATION | ✅ pass | with the allow list on, only listed contracts can be called |
| `policy-bypass-split-batch` | added | LEP15_POLICY_VIOLATION | ✅ pass | splitting a payment inside one batch does not avoid the per-transaction limit |
| `policy-daily-budget` | added | LEP15_POLICY_VIOLATION | ✅ pass | daily budgets are enforced across proposals |
| `policy-token-limit` | added | LEP15_POLICY_VIOLATION | ✅ pass | LEP100 token amounts are limited, not only LITHO |
| `policy-bypass-undeclared-outflow` | added | LEP15_POLICY_VIOLATION | ✅ pass | token outflows the calldata does not declare are measured and charged |
| `policy-bypass-guard-call` | added | LEP15_CALL_FAILED | ✅ pass | proposals cannot change guard settings by calling the shared guards directly |

## agent permissions

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `agent-selector` | added | LEP15_AGENT_NOT_AUTHORIZED | ✅ pass | agents may only call allowed functions |
| `agent-expiration` | added | LEP15_NOT_SIGNER | ✅ pass | an expired agent can no longer act |
| `agent-epoch-limit` | added | LEP15_NOT_READY | ✅ pass | an agent's daily transaction cap is enforced |
| `agent-revoke-removes-approvals` | added | PASS | ✅ pass | revoking an agent removes its pending approvals and skips the timelock |
| `agent-cannot-configure` | added | LEP15_AGENT_NOT_AUTHORIZED | ✅ pass | agents cannot propose configuration changes |

## ai assessments

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `ai-bound-to-tx` | added | LEP15_AI_RECEIPT_INVALID | ✅ pass | an assessment signed for other calls is rejected |
| `ai-invalid-attester` | added | LEP15_AI_RECEIPT_INVALID | ✅ pass | only the configured attester can sign assessments |
| `ai-tampered-score` | added | LEP15_AI_RECEIPT_INVALID | ✅ pass | a signed assessment cannot be altered |
| `ai-risk-block` | added | LEP15_AI_RISK_EXCEEDED | ✅ pass | risk above the maximum blocks execution |
| `ai-unavailable-fail-closed` | added | LEP15_AI_REQUIRED | ✅ pass | without an assessment, fail-closed blocks even unanimous humans |
| `ai-unavailable-human-override` | added | PASS | ✅ pass | with human override, unanimous humans can proceed without AI |

## provenance

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `provenance-receipt` | added | PASS | ✅ pass | the on-chain assessment commits to its provenance receipt; a tampered receipt does not match |
| `provenance-newer-only` | added | LEP15_AI_RECEIPT_INVALID | ✅ pass | an older assessment cannot replace a newer one |

## emergency freeze

| Vector | Origin | Expected | Result | Detail |
|---|---|---|---|---|
| `freeze-disabled` | milestone | LEP15_POLICY_VIOLATION | ✅ pass | the freeze is opt-in |
| `freeze-non-signer` | milestone | LEP15_NOT_SIGNER | ✅ pass | only human signers can trigger a freeze |
| `freeze-blocks-outflow` | milestone | LEP15_FROZEN | ✅ pass | a frozen vault executes no call out of the account |
| `freeze-allows-configuration` | milestone | undefined | ✅ pass | owners can still change the configuration while frozen |
| `freeze-lift` | milestone | undefined | ✅ pass | an approved proposal lifts the freeze early |
| `freeze-expires` | milestone | undefined | ✅ pass | a freeze ends by itself after its duration |
| `freeze-cooldown` | milestone | LEP15_POLICY_VIOLATION | ✅ pass | the signers who froze the vault cannot freeze it again during the cooldown |

