# Litho Vault — user guide

The Litho Vault app manages **vaults**: shared accounts on Lithosphere that move funds only when
enough of their owners (signers) approve. The same features are available on the web, in the browser
extension, on Windows and macOS, and on iOS and Android.

## Key ideas

- **Signers and threshold.** A 2-of-3 vault has three signers; any two must approve each transaction.
- **Proposal.** Every transaction starts as a proposal: one or more calls (a batch) that run together
  or not at all. Signers approve it; once enough have approved (and any timelock has passed), anyone
  who is a signer can execute it.
- **Settings are proposals too.** Adding a signer, changing the threshold or a limit is a proposal the
  vault makes to itself, approved like a payment. Every settings change cancels all pending
  proposals, so nobody can reuse approvals given under the old rules.
- **Nobody holds a master key.** Not Thanos, not the deployer. There is no admin. The vaults on mainnet
  today cannot be upgraded at all. A vault created from a later release can move to a new version in
  place, keeping its address, but only through a proposal its own signers approve like any settings
  change: it waits out the vault's timelock, it is shown in the review, and it cancels every pending
  proposal. It cannot happen while the vault is frozen.

## 1. Connect a wallet

Litho Vault signs in with **Thanos Wallet** only. Choose **Connect**: in a browser the app offers
the Thanos Wallet extension; on mobile and desktop it pairs with the Thanos Wallet app
(WalletConnect). Other wallets are not offered, and a WalletConnect pairing with any other wallet is
dropped. If two extensions claim to be Thanos Wallet, the app warns you and does not pick one: check
your extensions. The app refuses to work on the wrong network; accept
the switch to Lithosphere (chain 9005) in your wallet.

You can also open any vault **watch-only**, without a wallet, to see its state.

**Addresses.** On Lithosphere, an address has two forms, `litho1…` and `0x…`, for the same 20
bytes. Like Thanos Wallet, Litho Vault shows every address (your wallet, signers, recipients,
contacts, vaults, contracts and tokens) as `litho1…`. The `0x` form is always one step away: full
views (the vault header, Settings) show it on a second line with its own copy button, and compact
ones have a small **0x** switch next to the address (tap it again for `litho1`). Every address
field accepts either form and shows the other one as you type, so you can check it before
proposing. What is signed and sent on-chain is the same either way.

A vault's link carries its `litho1…` address too, so a link copied out of the address bar or sent
to a co-signer reads the way the rest of the app does:

    https://lithovault.ai/#/v/litho1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg33wm9zc

A `0x…` link still opens the same vault — older bookmarks and links shared before this keep
working — and the address bar corrects itself to `litho1…` without adding a step to your Back
button.

## 2. Create a vault

**Create vault** → add the signers' addresses (wallets, hardware wallets, other vaults, or contract
signers), choose the threshold and optionally a **security preset**:

| Preset | For | What it sets |
|---|---|---|
| Personal | One person's keys across devices | 2 approvals; 1-day delay on settings changes; guardian recovery (3-day delay) if you add guardians |
| Business | A team of officers | Majority approval; 1-hour delay on payments, 2 days on settings; AI assessments shown as advice |
| Protocol Treasury | Large balances | Two-thirds approval; 1-day delay on payments, 7 days on settings; allow-listed contracts only; AI review required |
| High Security | Maximum protection | Three-quarters approval, all from humans; 2-day delay on payments, 14 days on settings; allow list; AI policy guard; guardian recovery (14-day delay) |

The vault's address is known before it is created and does not depend on the network state, so you can
share it in advance. Creating it costs one transaction.

To use an existing vault, choose **Import vault** and paste its address. The app checks it is a Litho Vault,
and warns you if it was not created by the network's official factory (its code may then differ).

## 3. Send funds or call a contract

**New transaction** → choose LITHO transfer, token (LEP100) transfer, token approval, NFT transfer,
a contract call from an ABI, or raw calldata. You can add several calls to one batch. Before you
propose, the **review** shows:

| Field | Meaning |
|---|---|
| Action type | What the batch does |
| Asset, Amount, Recipient | What leaves the vault and where it goes |
| Contract, Function | What is called |
| Decoded calldata / Raw calldata | The exact arguments, and the bytes your wallet will sign over |
| Simulation result | What happens if it runs now, including balance changes |
| Required / Current approvals | Who must still approve |
| Expiration / timelock | When it can run and until when |
| Policy warnings | Anything the vault's rules will refuse, and risk warnings |
| Estimated fee | The network fee |

**Unknown contract calls.** If a call goes to a contract or function the app cannot identify, a red
warning appears first: such a call could hand over the vault's funds or control. You must tick a box
to confirm you have checked the address and data with the proposer through another channel.

**Known contracts and tokens.** The app knows the Litho Vault contracts, the Lithosphere tokens and
contracts for the network it is built for (bridges, the DNNS name service) and any your deployment
adds. They are shown by name, and for a token transfer you can pick the token from the list instead
of pasting its address. A token that copies a known token's symbol is flagged as a possible fake.
Settings → **Known contracts and tokens** lists them all. Each network has its own list, so a testnet
token never appears in the mainnet app.

## 4. Approve

Open the proposal. Check every field of the review, then either:

- **Approve** — an on-chain transaction from your wallet (costs gas), or
- **Sign off-chain** — your wallet signs the approval without gas. Share the result with the other
  signers as a **link** or an **approvals file**, or through the relay if your organisation runs one.
  Anyone can then submit the collected approvals, or execute directly with them.

Your wallet shows the full typed data. The app refuses to sign if the proposal's calls do not match
what is recorded on-chain.

You can **revoke** your approval while the proposal is pending. After revoking, your earlier off-chain
signature for that proposal no longer counts; approve on-chain if you change your mind again. The proposer can **cancel** it; any
other signer can propose a cancellation, which takes effect immediately once approved.

**If one of the signers is another vault** (a contract signer, shown as "Contract" in the Approvals
table), its approval works differently, and the table says "recorded" where it would otherwise say
"Yes". The parent vault approves by signing a hash; this vault records that as a vote at the moment
it is given, and does **not** ask the parent again when the proposal executes. So if the parent
withdraws the hash afterwards, this proposal can still execute on the approvals it already has. To
take that approval away, cancel the proposal, or change this vault's configuration — which voids
every pending approval on every pending proposal.

## 5. Execute

When the badge shows **Ready**, any signer can execute. If the vault has a timelock, the proposal
shows **Queued** with the time it becomes ready. A proposal becomes **Stale** after any settings
change and **Expired** after its expiry date; neither can execute.

## 6. Settings

- **Signers:** add, remove or replace signers, change the threshold and the minimum number of human approvals.
- **Policies:** timelocks (a default delay, and longer delays for specific settings changes), a target
  allow list and deny list, and per-transaction and daily limits for LITHO and tokens.
- **Recovery:** name guardians who can replace a lost signer after a quorum and a delay (at least one
  day, counted from when the request is made). You are alerted and can cancel any request you did not
  expect; act on the first alert, since a request can run as soon as the delay ends and a quorum approves.
- **Agents and AI:** give an automated agent a narrow permission (which contracts, which functions,
  how much per transaction and per day, until when). Optionally require an AI risk assessment signed
  by your chosen assessor; it can ask for more approvals or block, but never approves anything.
- **Emergency freeze** (Policies page): let the signers freeze the vault at once if a key may be
  compromised. See below.
- **History:** every proposal, approval, execution and settings change.

Emergency actions — cancelling a proposal, cancelling a recovery request, revoking an agent — are
never delayed by the timelock.

### Emergency freeze

Turn it on in **Policies → Emergency freeze** (a normal proposal) and choose:

- **Signers needed to freeze** (1 up to the number of human signers). Each vote counts for 24 hours.
- **How long a freeze lasts**: 1 hour to 7 days.
- **Cooldown**: after a freeze ends, the signers who started it cannot start another for this long
  (up to 30 days), so one stolen key cannot keep the vault frozen.

When enough signers press **Freeze the vault now**, the vault is frozen immediately, with no
proposal or timelock:

- **Blocked:** anything that leaves the vault: LITHO and token transfers, token approvals and any
  contract call. Proposals can still be created and approved; they run after the freeze.
- **Still works:** configuration changes, so the owners can replace or remove the compromised key,
  change the threshold, cancel proposals, or withdraw a signature the vault gave earlier (for
  example an off-chain order), which a freeze does not cancel by itself.
- **Ends:** by itself after the chosen duration, or earlier when an approved proposal lifts it
  (**Propose lifting the freeze**).

Every vote, freeze and lift is in the history and sends an alert.

## 7. Staying safe

- Check the **domain** (web) or the **extension ID** before connecting.
- Never approve something you do not understand. Ask the proposer through a separate channel.
- Use hardware wallets for signers of large vaults (see below).
- Keep at least one more signer than the threshold, so losing one key does not lock the vault, and
  consider recovery guardians.
- Nobody from Thanos or Lithosphere will ever ask for your seed phrase.

## Troubleshooting

| Message | What to do |
|---|---|
| Wrong network | Accept the network switch in your wallet, or add Lithosphere (chain 9005, RPC `https://rpc-mainnet.litho.ai`). |
| Wallet on another account | Thanos Wallet is set to a different account from the one this site is connected to (the one shown at the top). Switch Thanos Wallet to the account shown, then try again. Nothing is signed until the two match. |
| Simulation failed | The transaction would fail now (balance, limit, recipient refusing). Fix it before approving. |
| Blocked by policy | The vault's own rules refuse it (limit, allow list). Change the policy by proposal if that is intended. |
| Stale | Settings changed after it was proposed. Propose it again. |
| Not a current signer | The signature comes from an address that is not (or no longer) a signer. |
| The vault is frozen | An emergency freeze is active. Wait for it to end, or lift it with an approved proposal on the Policies page. |

## 8. Hardware wallets (Ledger, Trezor)

The app never talks to a hardware wallet directly: it asks Thanos Wallet, and Thanos Wallet asks
the device. Today Thanos Wallet uses Ledger and Trezor only for its own Send screen, not for
websites, so a hardware account cannot sign for a vault yet. Sign with a Thanos Wallet software
account until Thanos Wallet adds hardware accounts for websites.

When it does, check on the device before confirming. For an on-chain approval the device shows the
vault address as the recipient and data to `approve(proposalId)`. For a gas-free approval compare
the *domain hash* and *message hash* on the device with the ones on the proposal page (Proposal →
*Off-chain approvals* shows both).
