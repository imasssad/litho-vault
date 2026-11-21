# Automated agents (Quantts and others) on a Litho Vault

Confirms that an automated trading or operations agent — Quantts, or any other bot — can operate a
Litho Vault, and what to set up for it. There is no Quantts-specific code anywhere in this repo and
none is needed: the contract's `SignerType.AGENT` is just another address with a bounded envelope
(`AgentGuard.sol`), and the SDK's `LithoVault` client is a plain class over `ethers` — nothing in
either one is aware of, or cares, what controls the agent's private key.

## What this means in practice

A Quantts agent's own signing key (an ordinary EOA, however Quantts stores and signs with it) is
added to the vault as a `SignerType.AGENT` signer, with an envelope naming exactly what it may do:

- which target contracts it may call (`setAgentTarget`),
- which function selectors (`setAgentSelector`) — the **native** signature for a plain value
  transfer is selector `0x00000000`, not an ERC-20/LEP100 `transfer`,
- a per-asset limit, per transaction and per day (`setAgentAssetLimit`) — which the vault can only
  enforce on calls it can account for; see below for exactly which those are,
- how many human cosigners every one of its proposals needs before it can execute
  (`minHumanCosigners`, inside `setAgentPermission`) — this is enforced on-chain and cannot be
  configured to zero for a vault's only agent signer in a useful way: an agent's own approval of
  its own proposal never counts toward the human minimum, however many agents a vault has.

This is the same `addSigner`/`setAgentPermission`/`setAgentTarget`/`setAgentSelector`/
`setAgentAssetLimit` sequence the **Agents & AI** screen in the app sends, proposed and approved by
the vault's human signers like any other configuration change (`adminCalls` in `packages/sdk/src/calls.ts`).

Once granted, the agent calls the vault exactly as a human signer's browser would, just without a
browser: an `ethers.Wallet` (or any `ethers.Signer`) built from the agent's own key, passed to
`LithoVault.withSigner`, both from `@litho-vault/sdk`:

```ts
import { LithoVault, callBuilders } from "@litho-vault/sdk";

const vault = new LithoVault(vaultAddress, { provider }).withSigner(agentSigner);
const receipt = await (await vault.propose([callBuilders.native(recipient, amount)])).wait();
```

No wallet extension, no `window.ethereum`, nothing UI-specific — the SDK needs only a `Provider`
and a `Signer`, so it works the same inside a long-running bot process as inside a browser tab.

## What an agent may call, and why (LV-01 / AV-01, then Autha LVT-01)

An agent's per-asset limit is enforced two ways. The amount the vault decodes from the call's
calldata is checked against the cap directly, and that decoder knows four ERC-20/LEP100 shapes:
`transfer`, `transferFrom`, `approve` and `increaseAllowance`. A call in any other shape — ERC-1363
`transferAndCall`, a DEX router, a multicall — decodes as a spend of zero, so the cap alone has
nothing to bind to.

What catches those is the measured-outflow guard, which compares the account's balance before and
after the batch and, when an agent's approval counted, refuses any outflow larger than what was
declared (`UndeclaredOutflow`). It only weighs assets that carry an **account-wide** limit
(`setAssetLimit`), though — not assets the *agent* alone is capped on.

The first fix kept the two in step by refusing, at `setAgentAssetLimit`, a cap on an asset with no
account-wide limit. The internal self-review (LV-SR-2026-11-15-R2, R2-01 — our own retest, not an
Autha record) showed that a precondition on one
setter is not an invariant: a later `setAssetLimit(token, 0, 0)` removed the measurement and left
the cap standing, enforcing nothing. R2-02 showed the same hole from the other side — with no cap
at all and no account-wide limit, an opaque call was checked by neither layer.

**The rule is now decided on every agent call, not when a cap is set.** An agent may only propose
a call this account can account for:

| The call | Why it is accountable |
|---|---|
| A plain value transfer (empty calldata) | Native LITHO is always measured |
| A decoded `transfer` | The decoder reads the amount; the cap is checked against it |
| Any other shape, on an asset with an account-wide limit | The outflow guard weighs it after the batch and refuses an undeclared movement |
| Any other shape, on a target the agent has **level 2** for | The owners said so in the self-call that set it; see below |

Anything else reverts with `AgentCallNotAccountable`. `setAgentAssetLimit` no longer refuses a cap
on an unmeasured asset: the cap is harmless there now, because the calls that could evade it are
refused.

The decision is made when the proposal is created, against the policy in force then. Every change
to that policy bumps the account's configuration epoch, which makes every pending proposal stale —
so relaxing a limit after a proposal exists cannot resurrect the hole either.

**Agents cannot grant allowances.** `approve` and `increaseAllowance` are refused for agent
proposals whatever the asset. An allowance is spent later, by a third party, in a transaction this
vault never sees: the agent's daily budget would bound the grant, not the outflow, and a vault
operator reading "100 per day" would be reading something untrue. A human quorum can still grant
one — that is a decision with a person behind it.

## Target levels, and what level 2 costs you

`setAgentTarget(agent, target, level)` carries three values:

| Level | Meaning |
|---|---|
| 0 | The agent may not call the target |
| 1 | The agent may call it, for calls the vault can account for (the table above) |
| 2 | The agent may call it with **any** calldata — and the agent's per-asset caps and daily budget do not bound what that target moves |

Level 2 exists because some calls move nothing and some owners accept the risk. An ordinary
contract method — LEP100-15's own `agent-target` vector is one — is level 2 material: there is no
asset effect to account for. A DEX router is the other case, and it is the one to think hardest
about: Autha's LVT-01 Attack B is exactly a router at level 2 draining a standing allowance with
one human cosignature. **If you give a router level 2, put an account-wide `setAssetLimit` on every
token it can reach.** Then the measured-outflow guard weighs those tokens after the batch and an
undeclared movement is still refused, which is the only thing that bounds a router.

The review screen says this when the proposal is made: a level-2 `setAgentTarget` is flagged
danger, not info, and reads "its asset limits will not bound what that contract moves".

### What this does not close

Level 2 on a target the vault has an allowance to. That is a deliberate opening now rather than an
accident: it takes a self-call that says so, the review screen flags it, and `agentTargetLevel`
shows it. The configuration that closes it is the account-wide limit above.

### `transferFrom` is never a level-1 call (Autha LVT-08, then LVT-11)

The LVT-08 fix let a decoded `transferFrom` pass at level 1 when its `from` was the vault itself,
on the reasoning that the decoder reads the amount and charges the cap. Autha LVT-11 showed that
reading to be unsound on hybrid contracts: on an ERC-404-style token — which answers `decimals()`
and looks exactly like an ERC-20 to every probe the vault or SDK can afford — the third calldata
word of the same selector is an NFT ID, so a "1 base unit" charge could move 10^18 units' worth,
and NFTs without ERC-165 escape any registry gate. The amount the decoder reads is only what the
selector *claims*, and for `transferFrom` that claim cannot be verified on-chain.

**So since LVT-11, `transferFrom` is out of the level-1 set entirely, in any shape.** An agent
proposing one needs the explicit level-2 opt-in on the target, at both the proposal door and the
approval door, the same as an opaque call — and at level 2 a decoded vault-`from` `transferFrom`
is still *measured* against the agent's caps, so the opt-in does not silently uncap it. The same
reasoning removes the need for the SDK's ERC-165 NFT probe as a safety gate: nothing an agent can
reach at level 1 decodes a token ID as an amount. The review's `erc721-agent-target` refusal on
level-1 NFT targets remains as defense in depth.

## The execution trigger is permissionless (Autha LVT-09)

Once a proposal has its quorum and its timelock has run, *when* it executes is not a control, and
no configuration pretends otherwise. Approval signatures are served publicly by the indexer and
are not bound to a caller, so anyone holding one — a relayer, an outsider, or an agent whose
owners set `canExecute` false — can trigger execution through `executeWithSignatures`. What the
trigger cannot do: add approvals, change the calls, or skip the timelock, the quorum, the AI gate
or the freeze. `canExecute` governs only whether the agent may call `execute()` under its own
identity, as a tidiness setting; the controls that matter for an agent are `canPropose` and
`canApprove`, because they gate what reaches the quorum carrying the agent's authority. A signer
who no longer wants a matured proposal to run must cancel it, not race the trigger.

## Trading agents, and why they come as one proposal

A trading agent — a Quantt agent, or any bot that swaps through a contract — runs straight into the
rule above. Its work is a swap, a swap's calldata is none of the four shapes the vault decodes, and
a router is not an asset, so the account-wide check on the target finds nothing. **Level 2 on the
router is the only way such an agent can trade at all**, and level 2 means the agent's own per-asset
caps stop bounding that router. What bounds it instead is an account-wide limit on each token the
agent trades, which holds for every outflow of that token no matter who moved it or how.

So the two belong together, and `tradingAgentCalls` (`packages/sdk/src/trading-agent.ts`) builds
them together in one atomic proposal: add the agent signer, set its permission, give the router
level 2, allow the swap selectors, and set both the account-wide limit and the agent's own cap. It
refuses to build a batch with no account-wide limit, or one set to zero, because that is exactly
the configuration Autha LVT-01 is about. The Agents & AI screen offers it as **Add a trading
agent**, and states the level-2 consequence on screen before anything is signed.

The agent's on-chain address is supplied by whoever runs the agent — for Quantt it is what its own
dashboard reports for the agent's wallet. **Litho Vault never contacts a trading service.** Keeping
the vault's network surface to the chain and the signers' wallets is worth more than filling in one
field automatically, and it means no third party learns which vault is being configured.

## Verified

`packages/sdk/test/agent-flow.test.ts` runs this exact path against a real local chain (no mocks):
an `ethers.Wallet` with nothing but a private key, granted an envelope by the vault's human
signers, proposes and — once a human cosigns — executes a transfer, with the same SDK calls shown
above. A second test confirms the envelope actually holds: a different recipient, an amount over
the limit, and any admin self-call are all refused. Run it with:

```sh
npm run compile -w @litho-vault/contracts
npm test -w @litho-vault/sdk
```

`examples/quantts-agent.mjs` is the same path as a runnable bot template rather than a test: it
checks that its key really is an `AGENT` signer, reads the envelope the humans granted, refuses
locally anything over the per-transaction cap instead of waiting for a revert, proposes, and then
reports what is still outstanding. It is a dry run unless given `--execute`. It imports the SDK the
way a separate bot repository would, so build it first (`npm run pack -w @litho-vault/sdk` produces
the `.tgz` that other repositories vendor; the in-repo `src` export is for bundlers, not plain
Node). Verified against a local chain end to end: dry run, a real proposal left waiting on its
human cosigner, and an over-cap amount refused before anything was sent.

## What is not covered here

- Quantts' own signing/custody of the agent's key — out of scope for this repo; any signer works.
- `requireAIAssessment` (routing an agent's proposals through the AI transaction guard first) and
  `AgentGuard`'s other fields not exercised above — see `packages/contracts/test/07.agents.test.ts`
  for the full envelope surface and `SECURITY_TEST_MATRIX.md` for what is covered.
- Event indexing of agent activity — `AgentActivity` is emitted on execution and already covered by
  `vaultHistory` in `packages/sdk/src/history.ts`, same as any other proposal.
