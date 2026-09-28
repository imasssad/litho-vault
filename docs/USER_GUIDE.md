# Thanos MultiSig — user guide

Thanos MultiSig manages **Litho Vaults**: shared accounts on Lithosphere that move funds only when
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
- **Nobody holds a master key.** Not Thanos, not the deployer. There is no admin and no upgrade.

## 1. Connect a wallet

Choose **Connect**. The app lists the wallets it finds (browser wallets, the Thanos extension,
WalletConnect on mobile and desktop). If two wallets claim to be the same wallet, the app warns you
and does not pick one: check your extensions. The app refuses to work on the wrong network; accept
the switch to Lithosphere (chain 9005) in your wallet.

You can also open any vault **watch-only**, without a wallet, to see its state.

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

## 4. Approve

Open the proposal. Check every field of the review, then either:

- **Approve** — an on-chain transaction from your wallet (costs gas), or
- **Sign off-chain** — your wallet signs the approval without gas. Share the result with the other
  signers as a **link** or an **approvals file**, or through the relay if your organisation runs one.
  Anyone can then submit the collected approvals, or execute directly with them.

Your wallet shows the full typed data. The app refuses to sign if the proposal's calls do not match
what is recorded on-chain.

You can **revoke** your approval while the proposal is pending. The proposer can **cancel** it; any
other signer can propose a cancellation, which takes effect immediately once approved.

## 5. Execute

When the badge shows **Ready**, any signer can execute. If the vault has a timelock, the proposal
shows **Queued** with the time it becomes ready. A proposal becomes **Stale** after any settings
change and **Expired** after its expiry date; neither can execute.

## 6. Settings

- **Signers:** add, remove or replace signers, change the threshold and the minimum number of human approvals.
- **Policies:** timelocks (a default delay, and longer delays for specific settings changes), a target
  allow list and deny list, and per-transaction and daily limits for LITHO and tokens.
- **Recovery:** name guardians who can replace a lost signer after a quorum and a delay (at least one
  day). You are alerted and can cancel any request you did not expect.
- **Agents and AI:** give an automated agent a narrow permission (which contracts, which functions,
  how much per transaction and per day, until when). Optionally require an AI risk assessment signed
  by your chosen assessor; it can ask for more approvals or block, but never approves anything.
- **History:** every proposal, approval, execution and settings change.

Emergency actions — cancelling a proposal, cancelling a recovery request, revoking an agent — are
never delayed by the timelock.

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
| Simulation failed | The transaction would fail now (balance, limit, recipient refusing). Fix it before approving. |
| Blocked by policy | The vault's own rules refuse it (limit, allow list). Change the policy by proposal if that is intended. |
| Stale | Settings changed after it was proposed. Propose it again. |
| Not a current signer | The signature comes from an address that is not (or no longer) a signer. |

## 8. Hardware wallets (Ledger, Trezor)

The app never talks to a hardware wallet directly: it asks the connected wallet, and that wallet
asks the device. What works depends on the wallet in between.

| Connected through | Approve on-chain (`eth_sendTransaction`) | Gas-free approval (EIP-712 `eth_signTypedData_v4`) |
|---|---|---|
| Thanos Wallet extension | Not yet: its Ledger/Trezor support is only for its own Send screen, not for websites | Not yet |
| MetaMask or Rabby with a Ledger account | Yes | Yes (Ledger Ethereum app; turn on *blind signing* if the device cannot show the fields) |
| MetaMask or Rabby with a Trezor account | Yes | Trezor Model T, Safe 3/5: yes. Trezor One: shows only hashes |
| WalletConnect to a phone wallet paired with a hardware device | Depends on the phone wallet | Depends on the phone wallet |

Chain: add Lithosphere (chain ID 9005, RPC `https://rpc-mainnet.litho.ai`) to that wallet; the
device signs for any chain ID.

**Check on the device before confirming.** For an on-chain approval the device shows the vault
address as the recipient and data to `approve(proposalId)`. For a gas-free approval compare the
*domain hash* and *message hash* on the device with the ones on the proposal page (Proposal →
*Sign off-chain* shows both).

Until Thanos Wallet exposes hardware accounts to websites, a Ledger or Trezor holder can also be a
signer by approving from another wallet on the same device account (same address).
