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
- a per-asset limit, per transaction and per day (`setAgentAssetLimit`) — the token must also
  carry an account-wide `setAssetLimit`, which the contract now enforces; see below,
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

## The per-asset cap, and the one rule it puts on your configuration (LV-01 / AV-01, fixed)

An agent's per-asset limit is enforced two ways. The amount the vault decodes from the call's
calldata is checked against the cap directly, and that decoder knows four ERC-20/LEP100 shapes:
`transfer`, `transferFrom`, `approve` and `increaseAllowance`. A call in any other shape — ERC-1363
`transferAndCall`, a DEX router, a multicall — decodes as a spend of zero, so the cap alone has
nothing to bind to.

What catches those is the measured-outflow guard, which compares the account's balance before and
after the batch and, when an agent's approval counted, refuses any outflow larger than what was
declared (`UndeclaredOutflow`). It only weighs assets that carry an **account-wide** limit
(`setAssetLimit`), though — not assets the *agent* alone is capped on.

So the two had to be kept in step, and now the contract keeps them in step for you:
**`setAgentAssetLimit` refuses a cap on an asset that has no account-wide limit.** Set
`setAssetLimit` on the token first — in the same batch is fine — and the agent cap is accepted;
without it the call reverts with `AgentAssetNotMeasured`. Native LITHO needs nothing extra: it is
always measured.

This closed LV-01. It is worth knowing the shape of the fix, because it is a constraint on how you
configure an agent, not just an internal change: a vault that today holds an agent cap on a token
with no account-wide limit will find its next `setAgentAssetLimit` refused until a `setAssetLimit`
is added. That configuration was the vulnerable one, which is why it is refused.

An earlier attempt refused any agent call whose selector the vault could not decode. It was
withdrawn: it also refused ordinary non-token calls such as `record(uint256)`, which broke
LEP100-15 conformance (the vendor vector `agent-target` requires them to work) and would have left
agents useless for anything but those four methods.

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
