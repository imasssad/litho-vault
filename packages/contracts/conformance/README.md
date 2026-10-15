# LEP100-15 conformance suite (EVM profile)

`lep100-15.vectors.json` holds 108 executable behaviour vectors:

- the 43 vectors of the original `lithic/tests/lep100-15/conformance-vectors.json` (same IDs and
  assertions, `"origin": "vendor"`), which were one-line descriptions without inputs;
- 65 added vectors (`"origin": "added"`) covering the rest of LEP100-15 §97 and Tasklist §9:
  successful and quorum cancellation, threshold changes, timelock edges, policy bypass attempts,
  signer rotation, replay, recovery, agent permissions, AI assessments and provenance.

Run it:

```bash
npm run compile
npm run conformance      # prints each vector and writes report/conformance.{md,json}
```

CI runs it on every push; `test/13.conformance.test.ts` checks that the runner reports vectors
with a wrong expectation as failures.

## Signing vectors

`lep100-15.signing-vectors.json` holds the shared signing vectors of the EIP-712 profile
(`docs/LEP100_15_EVM_PROFILE.md`), proposed to the LEP100-15 standard owners: type strings and
type hashes, then per case the domain, the message, the domain separator, each call hash, the
calls hash, the struct hash, the digest and a low-S signature from a published key seed
(private key = keccak256 of the seed), plus two signatures a verifier must refuse (high-S, and a
signature from another chain). `packages/sdk/test/signing-vectors.test.ts` generates them and
checks every value against an independent encoding; `test/04.signatures.test.ts` checks the
account's type hashes and domain against them.

## Vector format

```json
{
  "id": "execute-once",
  "area": "execution",
  "origin": "vendor",
  "expected": "PASS",
  "assert": "consumed transaction cannot replay",
  "setup": { "signers": [["alice", "KEY"], ["bob", "KEY"], ["carol", "KEY"]], "threshold": 2, "fund": "10" },
  "steps": [
    { "op": "propose", "as": "alice", "calls": [{ "to": "@recorder", "fn": "record(uint256)", "args": [1] }], "save": "p" },
    { "op": "approve", "as": "bob", "proposal": "$p" },
    { "op": "execute", "as": "alice", "proposal": "$p" },
    { "op": "execute", "as": "bob", "proposal": "$p", "expect": "LEP15_ALREADY_EXECUTED" }
  ]
}
```

- Actors are named accounts (`alice`, `bob`, `carol`, `dave`, `agent`, `g1`, `g2`, `attester`,
  `outsider`, `recipient`, …); `@vault`, `@recorder`, `@token`, `@token1363`, `@aiGuard`,
  `@recoveryGuard`, `@contractSigner` and `@zero` name contracts; `$name` reads a saved value.
- Every step succeeds unless it has `expect`, an LEP100-15 §70 error code. The runner maps the
  contracts' custom errors to these codes (`ERROR_CODES` in `runner.ts`); a configuration
  self-call that fails inside `execute` is reported by its cause (e.g. `LEP15_INVALID_THRESHOLD`).
- Codes not in §70 used by this profile: `LEP15_STALE_CONFIGURATION` (the configuration epoch
  changed), `LEP15_NOT_APPROVED` (revoke without an approval) and `LEP15_INVALID_SIGNER`.

Operations: `propose`, `approve`, `revoke`, `cancel`, `execute`, `adminDirect`, `govern` (propose,
approve, wait out the timelock and execute), `sign`, `approveWithSignatures`,
`executeWithSignatures`, `time`, `mint`, `setAgentEnvelope`, `assess`, `recoveryPropose`,
`recoveryApprove`, `recoveryExecute`, `createVault`, `predictMatchesCreate` and the checks
`expectState`, `expectApprovals`, `expectThreshold`, `expectSigner`, `expectSignerCount`,
`expectBalance`, `expectRecorderCount`, `expectProposalCount`, `expectDigestChanges`,
`expectNoDelegatecall`, `expectReceipt`.

## Differences from the vendor expectations

Three vendor vectors expect a different code than this profile returns, with the same property
held; each vector's `assert` explains it:

| Vector | Vendor code | EVM profile | Why |
|---|---|---|---|
| `policy-human-minimum` | `LEP15_POLICY_VIOLATION` | `LEP15_NOT_READY` | Agent approvals are recorded but never replace the human minimum |
| `agent-human-min` | `LEP15_AGENT_NOT_AUTHORIZED` | `LEP15_NOT_READY` | The agent's approval does not count until enough humans approve |
| `proposal-static-value` | `LEP15_CALL_FAILED` (STATIC_CALL with value) | `LEP15_CALL_FAILED` | The EVM profile has no call-type field; LITHO sent to a function that cannot accept it fails the batch |

The vectors are data, so a native LithoVM runner can replay them once a production Lithic
compiler exists; only `runner.ts` is EVM-specific.
