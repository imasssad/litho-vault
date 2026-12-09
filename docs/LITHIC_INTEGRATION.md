# Lithic (native LithoVM) support

Lithic contracts are **native LithoVM** contracts on LITHO mainnet (chain 9005). They are not EVM
contracts: there is no Solidity bytecode at their address, `eth_getCode` returns `0x`, and every
interaction goes through one EVM entry point, the **LithoVM gateway** at
`0x000000000000000000000000000000000000f000`, over the ordinary EVM JSON-RPC. LAX
(`0x29147bEbb1C49C3a54aA464137611FE708886df3`, 18 decimals) is the first Lithic token on mainnet,
and the gateway has been active since block 14,946,527 (2026-11-20).

Source: KaJ Labs' "Lithic on LITHO mainnet" integration docs of 2026-11-21. `packages/sdk/src/lithic.ts`
implements the wire format from `01_PROTOCOL_REFERENCE`; `packages/sdk/test/lithic.test.ts` checks it
against that document's own vectors — the LVAL test vector, the documented 32-byte selectors, and
the worked mainnet `balance_of` calldata, reproduced byte for byte.

## What this means for a vault, stated plainly

A Litho Vault **can** hold and move Lithic tokens today, with no contract change: the vault calls
the gateway, and inside the runtime the sender is the vault itself. What it cannot do is **bound**
them.

| Control | Does it bound a Lithic token? |
|---|---|
| Signer quorum, timelock, proposal expiry | **Yes** — a Lithic transfer is an ordinary call in an ordinary proposal |
| Emergency freeze | **Yes** — the gateway is not the vault or the freeze guard, so a frozen vault cannot call it |
| Target allowlist / denylist (`targetAllowed`) | **Yes**, but only at the gateway's own address: allowing the gateway allows every Lithic contract, because they all share it |
| Account-wide asset limits (`setAssetLimit`) and the measured-outflow guard | **No** |
| Agent per-asset caps and daily budgets | **No** |
| AI risk gate | Only as an opaque call; it cannot see the amount |

The reason the last three cannot work is one rule in the protocol: **the gateway rejects
STATICCALL**, and burns all the gas when it is attempted. The vault's balance snapshot
(`PolicyGuard._tokenBalance`) is a `view` function that static-calls `balanceOf`. Against a Lithic
token that read finds no EVM code, returns nothing, and is recorded as `BALANCE_UNREADABLE` — so
the measured-outflow guard never weighs the asset. This is not a bug we can fix in the app: an EVM
`view` function cannot read Lithic state at all, by design of the runtime.

Agents are refused by default, and that default is correct: a gateway call is not one of the shapes
the spend decoder can account for, so `AgentGuard`/`SpendOracle` refuse it at level 1
(`AgentCallNotAccountable`). An agent can only make one at **level 2**, which is the documented
"the agent's caps do not bound this target" opening. Do not give an agent level 2 on the gateway
unless you accept that it can move any Lithic token the vault holds, in any amount.

**So, operationally:** treat a Lithic balance in a vault as protected by the human quorum, the
timelock and the freeze, and by nothing else. Keep Lithic holdings proportionate to that.

## What the app and SDK do about it

Before this work, a proposal moving LAX displayed as an opaque call to `0x…f000`, and — because the
gateway has no EVM code — the generic decoder told the signer the calldata "does nothing". A signer
could approve a transfer of the vault's whole LAX balance believing they were approving a no-op.
That is now closed:

- **`lithic-transfer` / `lithic-approval`**: the review decodes the gateway call and shows
  "Send 25 LAX to litho1…", with the amount and recipient as first-class fields.
- **`lithic-unbounded`** (warning, on every Lithic spend): states that no asset limit or agent cap
  binds this transfer, and names what does.
- **`lithic-approval`** (danger): a Lithic allowance is spent later by a third party, and Lithic has
  no `permit` and no expiry, so it stands until set back to zero.
- **`lithic-unknown-selector`** (danger): a Lithic selector is the *full* keccak of its signature,
  so an unknown one cannot be reversed into a name. The review says so instead of guessing.
- **`lithic-undecodable`** (danger): calldata that is not a canonical gateway call is refused, never
  summarised — the same rule as the LVT-10 fix.
- **`lithic-value`** (danger): LITHO sent with a Lithic call fails *and* burns all the gas.
- **`lithic-deploy-from-vault`** (danger): a Lithic deployment must come from an account with a key;
  a contract cannot deploy one, so such a proposal always fails.
- **`lithic-unverified-token`** (warning): the amount is shown in base units when the token is not
  one this release has verified on-chain.

Every `danger` makes the review require explicit acknowledgement before a signer can approve.

## Token identification, and how LAX came to be loaded

A Lithic token is a separate `TokenKind` (`lithic-ft`), never another `erc20`: code that built an
ERC-20 `transfer` for one would send calldata to an address that cannot receive it. Token lists
carry an optional `"type": "lithic-ft"` field (absent means `erc20`, so older lists keep their
meaning), and the file format stays the one shared with Thanos Wallet.

Identification is by **gateway reads**, never by "the address has code": `name()`, `symbol()`,
`decimals()` → **u64** (not a `uint8`), `total_supply()` → u256, `balance_of(address)` → u256, with
the *return type* of each answer checked, because a Lithic selector does not carry it.

`packages/sdk/src/token-lists/9005.json` now lists LAX as `verified: true, type: "lithic-ft"`, and
the apps load it. The mainnet RPC is not reachable from the development container, and this
project's rule is that a list entry is a claim until a chain read makes it a fact, so the flag was
flipped by `npm run token-list -w @litho-vault/launch -- verify` (the **token-list** workflow,
which does have chain access): run 45528670852 on 2026-11-25, re-confirmed by run 46090590998 on
2026-11-28. A fetch resets every `lithic-ft` entry to `verified: false` before verifying, so the
flag can never be inherited from the file — only a gateway read can set it.

What that run establishes is reads, and only reads: `name()`, `symbol()`, `decimals()` as a u64,
`total_supply()` and `balance_of(address)`, each with its documented return type. **No LAX transfer
has been observed by us, and no Litho Vault holds LAX.** `docs/LITHIC_LAX_CUSTODY_REPLY.md` sets
out what that leaves open and what we have asked KaJ Labs to confirm — foremost whether the runtime
resolves the Lithic sender to a *calling contract's* address, which is the assumption all vault
custody of LAX rests on.

## Pitfalls the protocol imposes on every caller

- `eth_call` and `eth_estimateGas` **must** carry a non-zero `from`, or the node answers
  "EVM origin does not match message sender" rather than returning data.
- `value` must be 0. A non-zero value fails and burns all the gas.
- **A failure carries no reason**: status 0, `execution reverted`, empty revert data, and no event.
  Read `balance_of`, `paused()` and `is_frozen(address)` *before* sending to tell a user why
  something will not work (`lithicTransferBlockers` does this).
- A function returning `false` is a **successful transaction**. Check the status *and* the value,
  and for a transfer also the `Transfer` event (`confirmsLithicTransfer`).
- Selectors are the full 32 bytes of `keccak256(signature)`, with snake_case names and Lithic type
  names: `transfer(address,u256)`, not `transfer(address,uint256)`.
- Logs: one `LithoNativeLab` log per successful call, whose `data` is **raw UTF-8 JSON**, not
  ABI-encoded. Neither the contract nor the event name is a topic, so an indexer filters on the
  gateway address and the single topic `0x093843f5…29a2` and then filters the JSON itself. Nothing
  exists before block 14,946,527, and failures emit no log at all.
- Gas: a LAX transfer estimates around 326,600, and the chain charges at least **50% of the gas
  limit** — so estimate with the real sender and add a margin rather than setting a large limit.

## Done since this note was first written

- **The app's own screens**: the balance row (with the Lithic badge, the real amount, "No price
  feed" and the unbounded note), the send path and the review decoding.
- **Indexer**: `indexLithic` ingests gateway logs in 10,000-block windows from 14,946,527 into
  `lithic_transfers`, served at `GET /v1/vaults/{address}/lithic`.
- **A way to cite a real event**: `npm run lithic-scan -w @litho-vault/launch` walks the gateway's
  logs and prints matching events with their transaction hashes, by the same path the indexer
  takes.

## Not done yet

- **Thanos Wallet**: its own repository; `02_WALLETS.md` is written for it, and it can consume this
  same SDK module and token-list format.
- **Bounding Lithic spends in the contracts.** `SpendOracle` has the room to decode a gateway
  `transfer`/`transfer_from` and charge it against agent caps and declared spends; the account
  itself has 93 bytes of headroom, so nothing can land there. Even then a Lithic token would be
  *decoded but never measured* — the risk class Autha's LVT-08 and LVT-11 are about — so it needs
  designing carefully and submitting as its own review round under **Autha condition C-4** (any
  later change to the account returns for focused review and mutation testing). It must not be
  mixed into the C-1 verification now in flight.
