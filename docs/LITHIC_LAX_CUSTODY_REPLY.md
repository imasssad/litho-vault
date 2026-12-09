# Can a Litho Vault hold LithoVM LAX — the material you asked for

**Re:** your note that Litho Vault is an EVM smart account on Lithosphere (LEP100-15) and so may
not hold LithoVM LAX · **From:** Litho Vault engineering · **Date:** 2026-12-02

Your premise is correct and worth keeping: a Litho Vault **is** an EVM smart account, not a native
Lithic contract. Our own profile document says so in those words — describe this as an EVM
implementation of the LEP100-15 draft, "not a native Lithic/LithoVM deployment"
(`docs/LEP100_15_EVM_PROFILE.md`).

Where we part company is the conclusion. Being an EVM account does not stop an address from
holding a Lithic token, because a Lithic balance is keyed by address inside the LithoVM runtime and
every interaction with that runtime happens through one ordinary EVM entry point. But we want to be
exact about how much of that is demonstrated rather than reasoned, because the difference is the
whole substance of your third question.

## 0. What we have verified, and what we have not

**Verified on mainnet, by us, through the gateway:** LAX answers `name()`, `symbol()`,
`decimals()` (as a **u64**, not a `uint8`), `total_supply()` and `balance_of(address)`, each with
its documented return type. Most recently by the `token-list` workflow run **46090590998** on
**2026-11-28**; first by run 45528670852 on 2026-11-25. That is what makes LAX
`verified: true, type: "lithic-ft"` in `packages/sdk/src/token-lists/9005.json`.

**Not verified by us, and we are not claiming it:**

- that a deployed Litho Vault holds LAX — none does, and we have not put any there;
- that a Litho Vault has executed a LAX transfer — it has not;
- that a LAX transfer can be made **by a contract**. We have now observed five real LAX transfers
  on mainnet (§2), which confirms the wire format against live traffic rather than only against
  KaJ Labs' published vectors — but every one of them was sent by an ordinary account. A transfer
  whose sender is a contract is the thing we still have not seen, and it is the only evidence that
  settles custody.

So "a vault can hold and move LAX" is, on our side, a reading of the protocol plus tested encoding
work. It is not an on-chain demonstration. That is precisely why asking Lithic to confirm it is the
right move, and we are not going to assert it over their heads. §4 says exactly what we would like
them to confirm.

The mechanism we are relying on, stated so it can be contradicted: the vault calls the **LithoVM
gateway** at `0x000000000000000000000000000000000000f000` as an ordinary EVM call, and inside the
runtime the message sender is the vault's own address. If that last clause is wrong — if the
runtime resolves the sender to something other than the calling EVM account, or refuses a caller
with code — then a vault cannot hold LAX and the rest of this document is moot. It is the single
assumption we most want checked.

## 1a. The LithoVM LAX transfer format

Lithic contracts have no EVM bytecode: `eth_getCode` at `0x29147bEbb1C49C3a54aA464137611FE708886df3`
returns `0x`. Everything goes through the gateway's one EVM function:

```
call(address contract, bytes32 selector, bytes args)   EVM selector 0xcf511cf7
```

Three things differ from anything ERC-20:

1. **The selector is the full 32 bytes** of `keccak256(signature)`, not four, and the signature uses
   snake_case names and **Lithic** type names: `transfer(address,u256)`, never
   `transfer(address,uint256)`.
2. **Arguments are LVAL**, the only encoding Lithic has:
   `"LVAL" 0x01 | u16 BE count | count × (tag | payload)`, tags `u64=1, u256=2, bool=3, address=4,
   bytes32=5, string=6`; a `string` payload is a u16 BE length then UTF-8. There are no arrays, no
   raw bytes, no signed integers. The specification's own vector: `["Aé", ""]` →
   `4c56414c01000206000341c3a9060000`.
3. **ABI decoding on the far side is strict** — a non-canonical offset or one trailing byte fails
   the call — so the `args` offset is always `0x60` and the envelope is padded to a 32-byte
   boundary and no further.

### A worked transfer, byte for byte

25 LAX to `0x1111111111111111111111111111111111111111` (the recipient is an example; everything
else is real). Produced by `lithicTransferCall` in `packages/sdk/src/lithic.ts` and decoded back
with `decodeGatewayCall` to confirm it round-trips:

```
Lithic selector  0xf61367304e4e32065cad538b10a44bb599f78e0771530108572d225c74122c1f
                 = keccak256("transfer(address,u256)")
LVAL args        0x4c56414c0100020400000000000000000000000011111111111111111111111111
                   11111111111111020000000000000000000000000000000000000000000000015a
                   f1d78b58c40000
                 = "LVAL" 0x01 | count 2 | tag 0x04 address | tag 0x02 u256

to     0x000000000000000000000000000000000000f000
value  0
data   0xcf511cf7
         00000000000000000000000029147bebb1c49c3a54aa464137611fe708886df3   contract (LAX)
         f61367304e4e32065cad538b10a44bb599f78e0771530108572d225c74122c1f   selector
         0000000000000000000000000000000000000000000000000000000000000060   args offset
         0000000000000000000000000000000000000000000000000000000000000049   args length (73)
         4c56414c0100020400000000000000000000000011111111111111111111111111
         11111111111111020000000000000000000000000000000000000000000000015a
         f1d78b58c400000000000000000000000000000000000000000000000000       LVAL + padding
```

### Rules the protocol imposes on every caller

These are not stylistic; each one is a way to lose money or misreport a result:

- **`value` must be 0.** A non-zero value fails *and* burns all the gas.
- **`eth_call` and `eth_estimateGas` must carry a non-zero `from`**, or the node answers "EVM origin
  does not match message sender" instead of returning data.
- **A failure carries no reason**: status 0, `execution reverted`, empty revert data, no event. To
  tell a user *why* something will not work, read `balance_of`, `paused()` and `is_frozen(address)`
  first (`lithicTransferBlockers` does this).
- **A function returning `false` is a successful transaction.** Check the status *and* the returned
  value, and for a transfer also the `Transfer` event (`confirmsLithicTransfer`).
- **Gas**: a LAX transfer estimates around 326,600, and the chain charges at least **50% of the gas
  limit** — so estimate with the real sender and add a margin, rather than setting a large limit.
- **The gateway rejects `STATICCALL`** and burns the gas. This is the single most consequential rule
  for a vault; see §3.

## 1b. Reading deposits

A Lithic token emits no ERC-20 `Transfer` log, because there is no EVM contract to emit one. A
successful gateway call emits **one `LithoNativeLab` log on the gateway**, and:

- its only topic is `0x093843f5e9eb40384e28a2de05071eb8158d09a803dec22fa5b5fb21a61e29a2`
  (`keccak256("LithoNativeLab(bytes)")`);
- **neither the contract nor the event name is a topic**, so the only filter a node will accept is
  "the gateway address, that one topic" — the caller then filters the contents itself;
- its `data` is **raw UTF-8 JSON**, not ABI-encoded: `{"Deployments":[…],"Events":[{"contract":…,
  "name":…,"values":"<LVAL hex>"}]}`. Field names do not survive into LVAL, so an event's values are
  positional, in declaration order;
- **nothing exists before block 14,946,527**, when the gateway went live;
- **a failed call emits no log at all**, so absence proves nothing about what was attempted.

Two ways to read it:

**Straight from an RPC.** `eth_getLogs` on the gateway address plus that topic, in windows of at
most 10,000 blocks (the chain's ceiling; logs cost roughly 0.36ms per block scanned and the proxy
in front of the node gives up at 30 seconds). Then `parseGatewayLog` from
`@litho-vault/sdk` — `packages/sdk/src/lithic.ts` — which returns the deployments and the decoded
events, and returns `null` rather than guessing on anything that is not a canonical gateway log.

**From our indexer**, which does exactly that and keeps the rows:

```
GET https://lithovault.ai/indexer/v1/vaults/{vaultAddress}/lithic
```

Its table, so you can see what it does and does not promise
(`services/indexer/src/db.ts`, populated by `indexLithic` in `services/indexer/src/indexer.ts`):

| column | note |
|---|---|
| `vault`, `token`, `sender`, `recipient` | addresses |
| `amount` | **base units, as a decimal string** — a u256 does not fit a JSON number or a SQLite integer |
| `direction` | `in` or `out`, from that vault's point of view |
| `block`, `log_index`, `event_index`, `tx`, `timestamp` | `event_index` is the position *inside* the log, because one gateway log can carry several Lithic events — including a transfer between two vaults we index, which has to appear for both |

**On the `block` column:** the chain returns gateway logs with `blockNumber` 0 (§2), so it is read from the transaction's receipt rather than from the log. Rows written before that fix carry 0 and sort to the bottom; re-indexing the range corrects them. The key is `(vault, tx, event_index)` and does not depend on the block.

Deposits are the half of this that works cleanly: the event names the recipient, so crediting an
incoming LAX transfer to a vault is straightforward. It is bounding **outgoing** value that we
cannot do, and §3 is blunt about that.

## 2. An example LAX transfer — five, with one anomaly you should see

Found by scanning the gateway's own logs on mainnet, by the same path our indexer takes:
`eth_getLogs` on `0x…f000` filtered to the single `LithoNativeLab` topic, 10,000-block windows
walked backwards from the head, each log's raw UTF-8 JSON decoded here rather than by a node.
Workflow run **48287124749**, 2026-12-09, `rpc-mainnet.litho.ai`, head 16,292,356; **106 windows,
blocks 15,232,357 to 16,292,356**; 5 matching `Transfer` events.

| | Transaction | To | Amount (LAX) |
|---|---|---|---|
| 1 | `0x5302a2eac78c4fd3a0938556c63f505640fefe4be510c3ea659d8d096126a510` | `0xc2C32EB0…` → `0x903AA7a6fc37F1947B6e4fC3832139A8D4152149` | 3,000,000,000 |
| 2 | `0x9104b273b29509764400248613867fbe15e321941e0fcaa5662b658750eb871c` | → `0x8A21FeDfB1782F446C3b6D3062dd31E3b5392d4c` | 2,000,000,000 |
| 3 | `0xbeed1f798bb6d8739f7ea77c41b8c5a21214a9a8624bfe221fbbb2d002840e38` | → `0x4E7d740Af889EADcC902F9304315677E479aB3b6` | 1,800,000,000 |
| 4 | `0x52587ed22685e9960893cce238520782ccfd45c83d7951683895f89c7f26b26c` | → `0xF10f9C6Dd40bF34B6d9c02811dC5653dDc278D4b` | 1,500,000,000 |
| 5 | `0x0da3e6a8d244e4a06641857cfe5ea8da98956d2dc697108da5238053ec49d945` | → `0x8819B1BdcD7727118014003b701982d9F11A50a1` | 1,200,000,000 |

All five send from `0xc2C32EB0601E01BD3C9573bf2f865aeEcb38C73b` in descending amounts, which reads
like one distribution rather than ordinary circulation. **We could not open these on the explorer:
our build environment cannot reach `lithoscan.ai` or `rpc-mainnet.litho.ai`, by deliberate network
policy. They come from the chain, through a CI job that can.** Please check one.

The first entry's log, exactly as the node returned it — this is the wire format for reading
deposits, and it is worth more than the prose in §1b:

```json
{"Deployments":[],"Events":[{"contract":"0x29147bebb1c49c3a54aa464137611fe708886df3",
 "name":"Transfer","values":"0x4c56414c010003040000000000000000000000
 00c2c32eb0601e01bd3c9573bf2f865aeecb38c73b04000000000000000000000000
 903aa7a6fc37f1947b6e4fc3832139a8d415214902000000000000000000000000000
 0000000000000000009b18ab5df7180b6b8000000"}]}
```

`"LVAL" 0x01`, count 3, then tag `0x04` address, tag `0x04` address, tag `0x02` u256 — the sender,
the recipient and the amount, positional, because LVAL carries no field names.

### Gateway logs report `blockNumber` 0 — confirmed, and it had cost us deposits

All five logs came back with `blockNumber` 0, which five distinct transactions cannot share. We
asked the node directly rather than guess (run **48297305842**, `eth_getTransactionReceipt` and
`eth_getLogs` on transaction 1 above):

```
receipt.blockNumber                      0xe87677   = 15,234,679
receipt.logs[0].blockNumber              0x0
eth_getLogs over block 15,234,679 only:  blockNumber=0x0  logIndex=0x0
```

So the transaction is in a real block, the filter matches it on that real block — and the log
object the node hands back carries `blockNumber` 0 and `logIndex` 0. This is what LithoVM records,
not a quirk of one call and not our client library: the receipt path and the filter path agree.

**Please treat this as a defect report, because it had a consequence on our side.** Our
`lithic_transfers` table was keyed on `(vault, block, log_index, event_index)`. With both of those
fields always 0, that key is constant per vault, so the second Lithic transfer a vault ever sent or
received collided with the first and was discarded by `INSERT OR IGNORE` — silently, with no error
and no log line. A deposit simply would not appear.

Fixed on our side: the key is now `(vault, tx, event_index)`, since a transaction hash is unique
whatever the node says about the block, and the block itself is read from the transaction's receipt
instead of the log. **Anyone else indexing Lithic deposits has the same trap**, and it is invisible
until someone counts. That is why it is question 5 in §4 rather than a footnote: if the zero is
deliberate, the behaviour should be documented; if it is not, it is worth fixing at the node.

So: the format in §1a is confirmed against real traffic, the decoder reads real logs, and the
question of **what a vault can do** is still §4's, because none of these five has a contract as its
sender. That is question 3 below, and it is the one that settles custody.

## 3. How agent signers work — keys and limits

A vault's agents are plain addresses with a bounded envelope; there is no agent-specific code and
nothing in the contract or SDK knows what holds the key.

**Keys.** An agent's signing key is an ordinary EOA, stored and used however its operator likes.
It is added as a `SignerType.AGENT` signer (`AGENT = 3`), and it calls the vault exactly as a
human signer's browser would, with an `ethers.Signer` instead of a wallet extension. No
`window.ethereum`, no UI.

**Limits**, all set by the human signers as an ordinary proposal:

| Setter | Bounds |
|---|---|
| `setAgentTarget` | which contracts it may call, and at which **level** |
| `setAgentSelector` | which function selectors (a plain value transfer is selector `0x00000000`, not an ERC-20 `transfer`) |
| `setAgentAssetLimit` | a per-asset cap, per transaction and per day |
| `setAgentPermission` | `canPropose`, `canApprove`, `canExecute`, and `minHumanCosigners` |

Three properties worth stating because each one is a thing people assume wrongly:

- **An agent cannot be its own quorum.** An agent's approval of its own proposal never counts
  toward the human minimum, however many agents a vault has.
- **`canExecute` is close to cosmetic** (Autha LVT-09). Once a proposal has its quorum and its
  timelock has run, the trigger is permissionless by policy: anyone holding the published approval
  signatures can call `executeWithSignatures`. Restricting a signer's execute right governs only
  that signer calling `execute()` under their own identity.
- **`transferFrom` is never a level-1 call** (Autha LVT-08, then LVT-11). On a hybrid token in the
  ERC-404 pattern the third word of `transferFrom` is an NFT identifier, not an amount, and no probe
  the contract can afford tells the two apart — so `transferFrom` was removed from the level-1 agent
  set entirely, at both the approval and the proposal door.

### And the part you should plan around

**No asset limit and no agent cap can bound a Lithic balance.** Not "is not implemented" —
cannot, as the protocol stands.

The vault's balance snapshot is a `view` function that static-calls `balanceOf`. The gateway
**rejects `STATICCALL`**, and a Lithic token has no EVM code at its address anyway, so that read
returns nothing and is recorded as `BALANCE_UNREADABLE`. The measured-outflow guard therefore never
weighs the asset, and an EVM `view` function cannot read Lithic state at all — by design of the
runtime, not by omission in our contracts.

What that leaves:

| Control | Bounds a Lithic token? |
|---|---|
| Signer quorum, timelock, proposal expiry | **Yes** — a Lithic transfer is an ordinary call in an ordinary proposal |
| Emergency freeze | **Yes** — a frozen vault cannot call the gateway |
| Target allowlist / denylist | **Yes, but coarsely**: allowing the gateway allows **every** Lithic contract, because they all share that one address |
| Account-wide asset limits and the measured-outflow guard | **No** |
| Agent per-asset caps and daily budgets | **No** |
| AI risk gate | Only as an opaque call; it cannot see the amount |

Agents are refused by default and that default is right: a gateway call is not a shape the spend
decoder can account for, so it is refused at level 1 (`AgentCallNotAccountable`). An agent can only
make one at **level 2**, which is the documented "the agent's caps do not bound this target"
opening. **Do not give an agent level 2 on the gateway** unless you accept that it can move any
Lithic token the vault holds, in any amount.

So: treat a Lithic balance in a vault as protected by the human quorum, the timelock and the
freeze, and by nothing else. Size holdings to that.

Bounding Lithic spends in the contracts is designed but not written. `SpendOracle` has room to
decode a gateway `transfer`/`transfer_from` and charge it against caps; the account has 93 bytes of
headroom, so nothing can land there. Even then a Lithic token would be *decoded but never measured*
— the risk class Autha's LVT-08 and LVT-11 are about — so it goes to Autha as its own review round
under condition **C-4**, and must not be mixed into the C-1 verification now in flight.

## 4. What we would like Lithic (KaJ Labs) to confirm

In their words, not ours, because each answer changes what we build:

1. **Can a contract account hold a Lithic token balance?** Specifically: when an EVM contract calls
   `call(address,bytes32,bytes)` on the gateway, does the runtime resolve the Lithic message sender
   to that **contract's** address, or to the EOA that originated the transaction? If the latter, a
   vault cannot custody LAX and we stop here.
2. **Is there any caller restriction** — a check that the calling EVM account has no code, an
   allowlist, a registration step — that would refuse a smart account where it accepts an EOA?
3. **One LAX transfer whose sender is a CONTRACT.** We no longer need a transfer hash in general
   — §2 has five — but all five were sent by ordinary accounts, which proves the wire format and
   nothing about custody. One example with a contract sender would settle question 1 empirically.
   If none exists anywhere on the chain, saying so is just as useful an answer, because it tells us
   the path has never been exercised by anyone.
4. **Is `STATICCALL` rejection permanent?** Is there any planned read path — a precompile, a
   `view`-safe gateway entry point, anything — by which an EVM `view` function could read a Lithic
   balance inside a transaction? This one question decides whether asset limits and agent caps can
   ever bound Lithic, or whether quorum and timelock are the permanent ceiling.
5. **Is `blockNumber` 0 on gateway logs deliberate?** §2 shows the receipt carrying 15,234,679
   while the log carries 0, through both `eth_getLogs` and `eth_getTransactionReceipt`. We have
   worked around it by reading the block from the receipt, but we would like to know whether to
   keep doing so: whether the zero is intended and should be documented, or is a defect that will
   be fixed at the node — and whether `logIndex` 0 is the same story. This is the most immediately
   actionable question here, because the trap it set for us is invisible to anyone it catches.
6. **Is the `LithoNativeLab` log shape stable**, and will the JSON field names (`Deployments`,
   `Events`, `contract`, `name`, `values`) be versioned if they change? Our indexer filters on one
   topic and then parses JSON; a silent rename stops deposit detection without any error.
7. **Does LAX have a freeze or pause authority**, and who holds it? `paused()` and
   `is_frozen(address)` exist and we read them before sending — we would like to know who can set
   them, since a frozen vault address would strand custody.

## 5. Where the code is

| What | Where |
|---|---|
| Wire format: LVAL, selectors, gateway calls, log parsing, transfer builder | `packages/sdk/src/lithic.ts` |
| Tests against KaJ Labs' published vectors | `packages/sdk/test/lithic.test.ts` |
| Deposit ingestion from gateway logs | `indexLithic` in `services/indexer/src/indexer.ts` |
| Deposit rows and their API | `services/indexer/src/db.ts`, `GET /v1/vaults/{address}/lithic` |
| Token typing (`lithic-ft`, never `erc20`) and the verified LAX entry | `packages/sdk/src/token-lists/9005.json` |
| On-chain verification of a `lithic-ft` entry | the `token-list` workflow, run 46090590998 |
| The full integration note, including every review warning the app shows a signer | `docs/LITHIC_INTEGRATION.md` |

What the app does today, for completeness: a proposal moving LAX used to display as an opaque call
to `0x…f000` and — because the gateway has no EVM code — the generic decoder told the signer the
calldata "does nothing". A signer could have approved a transfer of the vault's whole LAX balance
believing they were approving a no-op. That is closed: the review now reads "Send 25 LAX to
litho1…", with a standing warning on every Lithic spend that no asset limit or agent cap binds it,
and `danger`-level refusals for undecodable calldata, unknown selectors, non-zero value, and
allowances (Lithic has no `permit` and no expiry, so an allowance stands until set back to zero).

Nothing in any of this is a contract change: the contracts in the current C-1 submission to Autha
are byte-identical with and without the Lithic work.
