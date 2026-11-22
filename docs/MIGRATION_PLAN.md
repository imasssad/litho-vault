# Upgrade and migration plan

How a vault moves to a future Litho Vault contract version (additional scope #13).

## Why a migration, not an upgrade

Each vault is a minimal clone (EIP-1167) of an implementation that cannot be changed, and the
guards it uses are fixed at deployment. Nobody holds an admin key that could swap the code under a
vault. That is deliberate: no person or key outside the signers can change how a vault behaves.

A new version is therefore a new set of contracts (new factory, implementation and guards), and a
vault "upgrades" by its signers creating a vault on the new version and moving everything to it,
with ordinary proposals they review and approve. Nothing in this process bypasses the threshold,
the timelocks or the review screen.

## When to migrate

- A security fix that needs new contract code (the incident runbook says when funds must move).
- A new feature the signers want that the deployed version cannot offer.
- Never because a message, website or person asks you to move funds to an address you have not
  derived yourself from the published deployment record. The new factory address comes only from
  `docs/ADDRESSES.md` and the signed deployment record, checked with `npm run verify`.

## Holds that override any batch (read before planning)

- **Autha LVT-R4 condition C-3**: no deployed vault migrates until Autha has received the
  current `agent-scan.json` and has separately reviewed the migration plan itself — including
  how each copied agent target's level is carried over (`settingsCalls` copies agent targets;
  R4 §8 flags exactly this). A plan nobody outside wrote a disposition for moves nothing.
- **The LAX admin vault migrates alone, and only after its own Autha review.** It is one of the
  seven v1.0.1 vaults; it is safe as deployed because it has no agent signers and none will be
  added, so there is no urgency behind moving it. Its stakeholders require (note of 2026-11-22)
  that any change to it goes to Autha first, as its own submission — it must never be swept into
  a batch migration on the strength of a batch-level review. Before drawing up any batch over
  the v1.0.1 vaults, confirm with its signers which address is the LAX admin vault and leave it
  out; it gets its own plan, its own Autha disposition, and only then its own migration.

## Releasing a new version (operators)

1. Freeze the code and have it audited (`docs/LAUNCH_RUNBOOK.md` §4).
2. Deploy with the key ceremony and verify the deployment (§5). Publish the addresses.
3. Keep the old factory listed: existing vaults keep working on the old version for as long as
   their signers want. Migration is optional unless a security notice says otherwise.
4. Ship app builds that know both versions (the old vault keeps its history and its review rules).

## Migrating a vault (signers)

### 1. Plan

The planner reads the vault and writes every step. It is read-only: it signs nothing and needs no key.

```bash
NETWORK=mainnet \
VAULT=0xOldVault NEW_FACTORY=0xNewFactory CREATOR=0xWhoWillCreateTheNewVault \
TOKENS=0xToken1,0xToken2 NFTS=0xNft:7 MULTI_TOKENS=0xMulti:1 \
FROM_BLOCK=<old factory deployment block> \
npm run migrate -w @litho-vault/launch
```

It writes to `deployments/migrations/`:

| File | Contents |
|---|---|
| `<network>-<vault>-<block>.md` | The checklist below, for the signers |
| `<network>-<vault>-<block>.json` | The full plan, including the settings to reproduce (used by verify) |
| `….step-N.json` | One proposal each, loaded in the app with New transaction → **Load a prepared batch** |

List every token, NFT and multi-token the vault holds: only listed assets are moved. The planner
reports **blockers** (the vault is frozen; the new address is already taken) and exits with an error
while any remain.

### 2. Prepare the old vault (only if needed)

If the old vault's own rules would stop the move, the first step changes them, in a proposal of its
own:

- per-transaction or daily limits lower than the balance are lifted (limits are measured before a
  batch runs, so a change inside the move itself would not count);
- with an allow list on, the new vault and the asset contracts are added; a deny-listed target is
  removed from the deny list.

This step waits out the old vault's timelocks like any configuration change. The planner shows how long.

### 3. Create the new vault

Create it from the plan (same signers and types, threshold, minimum human approvals and salt), with
the account named in `CREATOR`. Its address must equal the plan's **expected address**: if it does
not, stop.

### 4. Copy the settings

One proposal on the **new** vault reproduces the old vault's settings when planned:

| Setting | How |
|---|---|
| Signers, types, threshold, minimum human approvals | At creation |
| LITHO and token limits | `setAssetLimit` |
| Allow list and deny list | `setTargetAllowed` / `setTargetDenied`, then `setTargetAllowlistEnabled` |
| Agents | `setAgentPermission`, targets, functions and limits |
| AI settings | `setAIConfig` (same attester and thresholds) |
| Recovery | `configureRecovery` (guardians are signers, set at creation) |
| Emergency freeze | `configure` on the new version's freeze guard (first in the batch) |
| Timelocks | `setSelfCallDelay`, `setDefaultDelay` (last, so they apply from the next proposal) |

Lists kept in contract mappings (allow and deny lists, agent targets and functions) are rebuilt from
the vault's events and confirmed one by one against contract state, so an entry added and later
removed is not copied.

### 5. Move the assets

One proposal on the **old** vault sends the whole LITHO balance and every listed token, NFT and
multi-token to the new vault. Re-plan right before proposing: balances change. Review the
proposal as usual: every transfer must go to the expected address.

### 6. Verify

```bash
NETWORK=mainnet PLAN=deployments/migrations/<plan>.json npm run migrate -w @litho-vault/launch -- verify
```

It compares the new vault's settings with the old vault's when planned, setting by setting, and
checks that nothing the plan moves is left in the old vault. It exits with an error otherwise.

### 7. Retire the old vault (optional, recommended)

A last proposal on the old vault revokes its agents, empties its allow list and switches the list
on (nothing can be sent anywhere), and turns recovery off. The old vault stays readable, with its
full history.

Also:

- Execute or cancel the old vault's open proposals first: they could otherwise run later.
- Hashes the old vault approved for EIP-1271 signatures stay valid for the old vault: withdraw any
  that should no longer stand (`approveHash(hash, false)`).
- Update the address book, the indexer and monitor configuration, and anyone who pays into the
  vault (invoices, payroll, exchange withdrawal addresses).
- Contract signers (nested vaults) approve through their own proposals on both vaults.

## Code

| Part | Where |
|---|---|
| Planner, settings copy, verification | `packages/sdk/src/migrate.ts` (`planMigration`, `settingsCalls`, `verifyMigration`, `describeMigration`) |
| Command line | `packages/launch/bin/migrate.ts` (`npm run migrate -w @litho-vault/launch`) |
| Loading a step in the apps | New transaction → Load a prepared batch (`parseCallBatch` in `packages/app-core/src/batch.ts`) |
| Tests | `packages/sdk/test/migrate.test.ts`: a vault with limits, an allow and deny list, an agent, AI, recovery, the freeze and timelocks is moved to a second deployment; settings and assets are verified and the old vault is retired |
