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
- a per-asset limit, per transaction and per day (`setAgentAssetLimit`),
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

## What is not covered here

- Quantts' own signing/custody of the agent's key — out of scope for this repo; any signer works.
- `requireAIAssessment` (routing an agent's proposals through the AI transaction guard first) and
  `AgentGuard`'s other fields not exercised above — see `packages/contracts/test/07.agents.test.ts`
  for the full envelope surface and `SECURITY_TEST_MATRIX.md` for what is covered.
- Event indexing of agent activity — `AgentActivity` is emitted on execution and already covered by
  `vaultHistory` in `packages/sdk/src/history.ts`, same as any other proposal.
