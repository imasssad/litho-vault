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

## What an agent may call, and why (LV-01 / AV-01, then Autha R2-01/02/03)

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
account-wide limit. Autha's retest (LV-SR-2026-11-15-R2, R2-01) showed that a precondition on one
setter is not an invariant: a later `setAssetLimit(token, 0, 0)` removed the measurement and left
the cap standing, enforcing nothing. R2-02 showed the same hole from the other side — with no cap
at all and no account-wide limit, an opaque call was checked by neither layer.

**The rule is now decided on every agent call, not when a cap is set.** An agent may only propose
a call this account can account for:

| The call | Why it is accountable |
|---|---|
| A plain value transfer (empty calldata) | Native LITHO is always measured |
| `transfer` or `transferFrom` | The decoder reads the amount; the cap is checked against it |
| Any other shape, on a target this account cannot hold a balance in | It cannot move a balance held here; this is what keeps ordinary calls like `record(uint256)` working, as LEP100-15's `agent-target` vector requires |
| Any other shape, on an asset with an account-wide limit | The outflow guard weighs it after the batch and refuses an undeclared movement |

Anything else reverts with `AgentCallNotAccountable`. `setAgentAssetLimit` no longer refuses a cap
on an unmeasured asset: the cap is harmless there now, because the calls that could have evaded it
are refused.

The decision is made when the proposal is created, against the policy in force then. Every change
to that policy bumps the account's configuration epoch, which makes every pending proposal stale —
so relaxing a limit after a proposal exists cannot resurrect the hole either.

**Agents cannot grant allowances** (R2-03). `approve` and `increaseAllowance` are refused for
agent proposals whatever the asset. An allowance is spent later, by a third party, in a transaction
this vault never sees: the agent's daily budget would bound the grant, not the outflow, and a vault
operator reading "100 per day" would be reading something untrue. A human quorum can still grant
one — that is a decision with a person behind it.

### The limit this does not close

A call to a third contract — a DEX router — that moves a token held here. The target is the router,
not the token, so the balance test passes it, and only an account-wide limit on that token puts it
in the measured snapshot. **If your agents call routers, set `setAssetLimit` on every token those
agents can reach.** Without that, the router call is authorised by the target/selector allowlist
and the human cosignature, but the per-asset cap and the daily budget do not bound it.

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
