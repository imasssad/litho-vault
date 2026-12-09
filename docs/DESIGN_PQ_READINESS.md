# Post-quantum readiness: Litho Vault and Thanos Wallet

**Status:** assessment and design only. **Nothing in this document is implemented, and nothing in
either product is post-quantum safe today.** It exists so that the decision to build is made against
what the code actually does rather than against the phrase "PQ-safe".

**Checked against:** Litho Vault `main` plus PR 33; Thanos Wallet `ba05a4e` (a read-only shallow
clone, nothing in it was changed). Every claim below carries a file reference. Where I did not
verify something, the text says **not verified** and does not fill the gap with a guess.

## 1. The short answer

"Update the apps to be PQ-safe" cannot be done by changing the apps alone, because the thing that
decides whether funds move is a signature scheme, and the scheme is set at three layers that are not
all ours:

| Layer | Whose | Post-quantum today |
|---|---|---|
| The vault's authorization rule | ours, reviewed by Autha; accepted with conditions, C-1 in flight | **Already scheme-agnostic.** No contract change is needed |
| The signer's key and its signing software | Thanos Wallet | secp256k1 (and Ed25519 for Solana); no post-quantum account kind |
| The chain's own transaction signatures | Lithosphere | secp256k1; not ours to change |

The first row is the useful finding. Litho Vault's account was designed to take a signer it does not
understand: a `CONTRACT` signer is verified by calling that contract's `isValidSignature` (EIP-1271),
so **a post-quantum signature scheme plugs in as a contract, with the account under review untouched.**
What is missing is everything around that: the verifier contract, a wallet that can produce the
signatures, some plumbing limits in the app, and a measurement nobody can make from here, the gas
cost of verifying one of these signatures on Lithosphere.

## 2. The threat, stated narrowly

- **Shor's algorithm** breaks secp256k1 ECDSA, and Ed25519, X25519 and every other elliptic-curve
  scheme: given a public key, an attacker recovers the private key. That is the exposure that matters
  for a vault, because the vault's only protection is a threshold of signer keys.
- **Grover's algorithm** only halves the effective strength of hashes and symmetric ciphers.
  keccak256 stays at about 128 bits of preimage resistance, which is not the problem.
- **The exposure is standing, not harvest-now.** An address is a hash of a public key, so the key is
  hidden until the first signature, and an ECDSA signature lets anyone recover it. Every signer who
  has ever sent a transaction or signed an approval has an exposed key, and that key stays usable
  for as long as the vault still trusts it. So the migration has to finish *before* an attacker can
  run Shor at scale, not after.
- I am not claiming a date. No cryptographically relevant quantum computer is publicly known to
  exist. Whether to spend effort now is a question of risk appetite and lead time, which §8 asks
  the owner to answer.
- Timelocks, the emergency freeze and proposal cancellation raise an attacker's cost in *time*, not
  in *kind*: all of them are gated by the same classical signatures.

## 3. Litho Vault: where classical public-key crypto is used

| Component | Primitive | Quantum-vulnerable | Evidence | Fix without touching the chain |
|---|---|---|---|---|
| KEY signers approving or proposing | secp256k1 ECDSA | **Yes** | `SignatureOracle.sol:100,112` (OpenZeppelin `SignatureChecker`) | Replace with `CONTRACT` signers (§5) |
| `CONTRACT` signers | whatever the contract verifies | **Depends on the contract** | `SignatureOracle.sol:100`; `LithoVaultBase.sol:110-112` (`_isHuman` is KEY or CONTRACT, so a contract signer is a full human signer at every door) | This is the migration path |
| AI attester's signature | ECDSA today; EIP-1271 accepted | Yes today | `AITransactionGuard.sol:128` uses the same `SignatureChecker` | Set the attester to a contract |
| EIP-712 approval digest | keccak256 | No | `SignatureOracle.sol` `approvalDigest` | None needed |
| Vault address (CREATE2) | hash of salt and code, no public key | No | factory | None needed |
| AGENT signers, RECOVERY guardians | addresses | Yes if they are EOAs | `LithoVaultTypes.sol:9-15` | Contract agents and guardians: **not verified**, see §6 |
| Transactions that submit approvals | secp256k1 (the chain's) | Yes, but **not an authorization** | `executeWithSignatures` is permissionless by policy (Autha LVT-09) | Nothing to fix: see below |
| App and SDK signature checking | ECDSA recover, then EIP-1271 fallback | No: already handles both | `typed-data.ts:175-205` | None needed |

Two things in that table are worth saying outright.

**The relayer's key is not an authorization.** Whoever submits an approval bundle pays gas from an
ordinary account, and that account's key is quantum-vulnerable. But the vault verifies the signatures
inside the bundle itself, and anyone may submit one, so a forged *relayer* can only censor or grief.
It cannot approve anything. Only the signers' own keys authorize.

**The design already anticipated this.** `LithoVaultTypes.sol:6` documents `CONTRACT` as "an
EIP-1271 contract signer (multisig nesting, passkey or post-quantum verifiers)", and
`LEP100_15_COMPLIANCE.md:27` says "Other algorithms (Ed25519, P-256, post-quantum) plug in as
contract signers". Those are intentions; what I verified is the code and the tests behind them:
`SignatureOracle` takes an arbitrary-length `bytes` signature and imposes no gas cap of its own, and
the suite exercises contract signers end to end (`04.signatures.test.ts:230` "supports EIP-1271
contract signers", on-chain and off-chain; `09.ai-guard.test.ts` "accepts an EIP-1271 attester";
`14.freeze.test.ts` a vault withdrawing an EIP-1271 hash while frozen).

## 4. Thanos Wallet: what it would have to become

Facts from the clone (`ba05a4e`):

- Accounts come from one BIP-39 mnemonic. EVM and Bitcoin use BIP-32 secp256k1; Solana uses Ed25519
  (`packages/sdk-core/src/wallet-engine.ts:80-105`).
- `WalletAccount` already carries an explicit `curve: 'secp256k1' | 'ed25519'` field
  (`packages/sdk-core/src/types/index.ts:44-52`) and `ChainKind` is a union
  (`'evm' | 'lithic' | 'bitcoin' | 'solana'`, same file, line 1). Those are real crypto-agility
  hooks: the model already says which scheme an account uses.
- It signs typed data for dApps through `eth_signTypedData_v4` (`packages/connect/src/index.ts:542`),
  which is the call Litho Vault makes.
- A search for ERC-1271, ERC-4337, "smart account" and "contract account" finds **no support**: the
  wallet has no concept of an account that is a contract. The only hits are UI text saying MultiSig
  runs on Litho Vault.
- A search for "quantum", "post-quantum", "Dilithium", "Falcon", "SPHINCS" and "ML-DSA" finds
  nothing, in code or docs.

What a post-quantum Thanos account needs:

1. **A key derived from the seed, but not by BIP-32.** BIP-32 is built on secp256k1 arithmetic and
   cannot produce these keys. ML-DSA's key generation is defined from a 32-byte seed, so a
   domain-separated KDF over the BIP-39 seed can deterministically recover a post-quantum key from
   the same mnemonic. That keeps one backup phrase rather than two.
2. **A contract account**, since a post-quantum key has no secp256k1 address of its own. The signer
   Litho Vault sees is the contract.
3. **EIP-1271-style signing.** For a `from` that is a contract account, `eth_signTypedData_v4`
   returns the scheme's signature bytes instead of a 65-byte ECDSA signature. This is what
   smart-contract wallets already do, and it is why Litho Vault's existing "Sign off-chain" flow
   could carry it: the SDK's recovery step returns null for a non-65-byte signature and falls
   through to the contract check.
4. **An `execute` entry on that contract account** for the on-chain path, where a contract signer
   must itself call `propose` or `approve`: verify a post-quantum signature over the call, check a
   nonce, forward it. A relayer submits it.

Items 2 and 4 are new custody-adjacent contracts and need their own audit. Item 1 is wallet
engineering that the Thanos team owns.

## 5. The design position: contract signers, hybrid first

**Authorization stays in the account as reviewed. Post-quantum verification lives in a separate
verifier behind EIP-1271.** The verifier is the only new cryptography, and it can be replaced
without touching any vault.

**Hybrid during the transition.** A signer contract should require a valid ECDSA signature **and**
a valid post-quantum signature. Requiring both means a forgery needs both to be broken: the
construction is secure if *either* scheme holds. That covers the two real risks together, a quantum
computer breaking the classical half and a flaw being found in a young post-quantum scheme. A
post-quantum-only signer is a bet on one new scheme and should wait.

**Keep the scheme behind one interface.** If Lithosphere ever ships a native post-quantum signature
precompile, the verifier changes and the vaults do not.

**Rejected: stateful hash-based one-time schemes** (WOTS+, LMS, XMSS). A one-time key that signs
twice is broken, and a signer who retries a failed submission or signs from two devices will
sign twice. That is a bad property for a signer in a multisig.

**Migrating an existing vault needs no contract change**, and it is ordinary governance:

1. Deploy a post-quantum signer contract for each signer. It must exist before it is added:
   `LithoVaultBase.sol:123` rejects a `CONTRACT` signer with no code.
2. `addSigner(contract, CONTRACT, threshold)` for each. Each is a proposal at the vault's threshold,
   behind its timelock, and each cancels every pending proposal.
3. Only then `removeSigner` for the old keys, adjusting the threshold and `minHumanApprovals` as
   needed so the vault is never below quorum.
4. **Use add and remove, not `replaceSigner`.** `replaceSigner` preserves the signer's *type*
   (`LithoVaultBase.sol:154-156`), so a contract swapped into a KEY slot would still be labelled
   KEY, and the review and the app key off that label.
5. Do the same for recovery guardians, and set `setAIConfig`'s attester to a contract.

Recovery has the same trap as step 4, and it is not optional to know about: `applyRecovery`
(`LithoVaultAccount.sol:329`) goes through the same `_replaceSigner`, so a guardian quorum
recovering a post-quantum signer produces a signer carrying the **old** slot's type. Recovery works
on a `CONTRACT` signer — `applyRecovery` accepts any `_isHuman` type — so a post-quantum signer can
still be recovered; what it cannot do is change a KEY slot into a real `CONTRACT` one. Migration is
therefore add-then-remove, never recovery.

Both the Signers screen and the creation flow already accept contract signers.

## 6. What is not verified

- **Gas.** I have not measured the cost of verifying any post-quantum signature on Lithosphere, and
  I am deliberately not quoting numbers. Published EVM verifiers for ML-DSA and Falcon exist and cost
  millions of gas unoptimised; whether that fits Lithosphere's block gas limit, the `eth_call` cap on
  `rpc-mainnet.litho.ai`, or a threshold of three or five in one `executeWithSignatures`, is the
  open question that decides feasibility. Verification gas multiplies by the number of signatures.
- **Contract AGENT signers and contract RECOVERY guardians.** `_validateNewSigner` has no code
  requirement for those types, but I did not exercise either path, and the agent envelope was
  designed around an automated key.
- **Whether Lithosphere has post-quantum plans** (account abstraction, a signature precompile,
  post-quantum transaction signatures). That is a question for the chain team, §8.
- **Transport.** TLS to `lithovault.ai` and the RPC, and the WalletConnect session encryption
  (X25519 under the WalletConnect v2 spec, as I understand it). Those are harvest-now confidentiality
  concerns, a different problem from forging approvals: what a WalletConnect session carries is
  typed data about public chain state. Whether the edge already negotiates a hybrid post-quantum key
  exchange is a deployment setting I have not checked.
- **That Autha agrees the account is unaffected.** My reading is that nothing here changes the
  account, so condition C-4 is not triggered. That is a position for Autha to confirm, not a
  conclusion I can issue.

## 7. Limits in the app and relay today

Standardised signature sizes (FIPS 204 and 205, and the Falcon specification), against the limits
this repository currently enforces:

| Scheme | Public key | Signature | Fits the 4,096-byte file cap | Five signatures fit the 64KB relay body |
|---|---|---|---|---|
| ML-DSA-44 | 1,312 B | 2,420 B | yes | yes (about 24KB hex) |
| ML-DSA-65 | 1,952 B | 3,309 B | yes | yes (about 33KB hex) |
| ML-DSA-87 | 2,592 B | 4,627 B | **no** | yes (about 46KB hex) |
| Falcon-512 | 897 B | about 666 B | yes | yes |
| SLH-DSA-128s | 32 B | 7,856 B | **no** | **no** (about 78KB hex) |
| SLH-DSA-128f | 32 B | 17,088 B | **no** | **no** |

- Approvals files cap each signature at 4,096 bytes and a bundle at 100 signatures
  (`packages/sdk/src/signatures.ts:114-117`).
- The relay rejects any request body over 64KB (`services/indexer/src/api.ts:114`).
- The relay verifies each bundle by calling the signer contract on chain
  (`api.ts:327-362`). With post-quantum verifiers that is an expensive `eth_call` an unauthenticated
  caller can trigger, so it needs a rate limit before it needs a size increase.
- Share links carry signatures in the URL; large signatures strain that and have not been tested.

None of these is a reason to wait. All are choices to make once a scheme is chosen.

## 8. What this needs from the owner

1. **A risk horizon and a budget.** How soon does this need to be real, and how much of the audit
   cycle is it allowed to take? Every item in §5 that is a new contract is its own Autha submission.
2. **Questions for the Lithosphere team** (they decide whether this is cheap or impractical):
   - Is there a post-quantum signature precompile, or one planned?
   - What is the block gas limit, and what is the `eth_call` gas cap on the public RPC?
   - Does the chain plan post-quantum transaction signatures or account abstraction, and when?
3. **A scheme and a hybrid policy**, once §8.2 gives a gas budget. I would not choose before that.
4. **The Thanos team's capacity** for a contract-account kind and a seed-derived post-quantum key.
   That is the longest item and it is not in this repository.
5. **Permission to measure.** A verifier prototype, run through a CI workflow against a Lithosphere
   test network, would turn §6's gas question into a number. I have not built one: I did not write
   post-quantum verification code for a custody product in the same turn I found the question, and
   an unaudited verifier described as "post-quantum safe" would be worse than none.
