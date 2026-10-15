# LEP100-15 EVM profile: the encoding choices this implementation makes

LEP100-15 is a draft. KaJ Labs' `docs/LEP100_15_IMPLEMENTATION_DECISIONS.md` (in
`KaJLabs/lithic`, checked 2026-10-15 at `b5547d4`) lists 12 values the draft does not yet fix, and
says no implementation should claim LEP100-15 *signing interoperability* or *production
conformance* until they are frozen with shared test vectors.

This file states what Litho Vault's Solidity contracts (the EVM deployment track on chain 9005)
chose for each, so the choices can be reviewed, adopted or changed when the standard is frozen.
Until then, describe this implementation as **an EVM implementation of the LEP100-15 draft that
passes its own 108-case behaviour suite**, not as certified LEP100-15 conformant, and not as a
native Lithic/LithoVM deployment.

## The 12 open values

| # | Open value | This implementation (EIP-712 profile) |
|---|---|---|
| 1 | Standard version and its bytes | `standard()` returns `"LEP100-15"`, `standardVersion()` returns `1` (uint32). The signing domain is EIP-712 `name = "LithoVault"`, `version = "1"`. |
| 2 | Hash algorithm | keccak-256 throughout (EIP-712 `hashStruct`, `\x19\x01` prefix). |
| 3 | Integer widths and byte order | ABI encoding: 32-byte big-endian words. `chainId` uint256 (domain); proposal id uint256; timestamps `uint64`; configuration epoch `uint64`; values uint256. |
| 4 | Address representation | 20-byte EVM address, ABI-encoded; the domain's `verifyingContract` is the account. |
| 5 | Byte-array and list encoding | EIP-712: `bytes` hashed with keccak-256; a list is keccak-256 of the concatenated element hashes. |
| 6 | Call encoding | `Call(address target,uint256 value,bytes data)`. No `operation` field (see differences). |
| 7 | Operation values | Only `CALL` exists. No `STATIC_CALL` or `DELEGATE_CALL` (the account never delegate-calls). |
| 8 | Zero `valid_after` / `valid_until` | `validAfter` 0: executable as soon as the timelock allows (`executableAt` = the later of the two, and that is what is signed). `validUntil` 0: no expiry. |
| 9 | `metadata_hash` | Signed: part of every approval digest. |
| 10 | Signature envelope and signer identity | Key signers: secp256k1 ECDSA, 65 bytes `r‖s‖v`, identity = the EVM address. Contract signers: EIP-1271 `isValidSignature`. Bundles sorted by signer, no duplicates. No post-quantum algorithm. |
| 11 | Recovery value and low-S | OpenZeppelin ECDSA: `v` 27/28, high-S rejected. |
| 12 | Nonce consumption | The proposal id is the nonce, taken at `propose` (`next_nonce += 1`). Any order of execution; an executed or cancelled proposal never runs again. Approvals are bound to the id. |

The signed message (EIP-712 primary type):

```
Approval(uint256 proposalId, Call[] calls, bytes32 metadataHash,
         uint64 executableAt, uint64 validUntil, uint64 configEpoch)
Call(address target, uint256 value, bytes data)
domain: { name: "LithoVault", version: "1", chainId, verifyingContract: account }
```

## Differences from the draft's conceptual digest (§10–§13)

| Draft | This implementation | Why |
|---|---|---|
| Domain tagged `"LEP100-15" ‖ VERSION ‖ CHAIN_ID ‖ ACCOUNT` | EIP-712 domain `LithoVault` v1 with chain ID and account | Wallets (including hardware wallets) display and verify EIP-712; chain and account binding are the same. The standard tag is readable on-chain through `standard()`. |
| `Call.operation` (`CALL`, `STATIC_CALL`) | No operation field; every call is `CALL` | `STATIC_CALL` changes nothing and `DELEGATE_CALL` is excluded, so the field would carry no information. |
| `POLICY_HASH` in the digest | `configEpoch` in the digest | Any change to signers, threshold or policies increments the epoch, which invalidates outstanding approvals, so a signature is bound to the configuration it was given under. |
| `VALID_AFTER` | `executableAt` (the requested start, raised to the timelock) | The signer sees and signs the actual earliest execution time. |

If the frozen standard chooses different bytes, existing vaults keep working as they are; a new
version adopting the standard's encoding is a new factory, and vaults move with the migration
tooling (`docs/MIGRATION_PLAN.md`).

## Tests

- `packages/contracts/conformance/lep100-15.vectors.json`: 108 behaviour vectors (the 43 of the
  original Lithic track, plus added cases); report in [CONFORMANCE_REPORT.md](CONFORMANCE_REPORT.md).
- `packages/contracts/test` and `packages/sdk/test`: the EIP-712 digests, wrong chain, wrong
  account, wrong proposal, changed calls, changed configuration, duplicate and unsorted signers,
  malleable signatures and contract signers.
- `packages/contracts/conformance/lep100-15.signing-vectors.json`: the shared signing vectors this
  profile proposes (type hashes; per case the domain separator, call hashes, calls hash, struct
  hash, digest and a low-S secp256k1 signature from a published key seed; plus high-S and
  cross-chain signatures that must be refused). Generated and cross-checked by
  `packages/sdk/test/signing-vectors.test.ts`; the account's type hashes and domain are checked
  against them in `test/04.signatures.test.ts`.
- These are proposed to the standard owners (the chain owner and its technical approver) with the
  12 resolutions above. Until they are agreed, or replaced by an agreed set, they establish only
  that this implementation is self-consistent, not signing interoperability.
