# What deploys what

Two workflows deploy Litho Vault, and they do entirely different things. The first one used to be
called `deploy-staging`, which was wrong and caused real confusion: it has never deployed a
staging environment.

| | `deploy-production.yml` | `deploy.yml` |
|---|---|---|
| Deploys | the **website**: web app, indexer + read API, alert monitor, TLS proxy | the **smart contracts** |
| Where | the server behind https://lithovault.ai | Lithosphere chain |
| Chain | **mainnet, 9005** | chosen at dispatch; defaults to mainnet |
| Trigger | automatic, after CI passes on `main` | manual only (`workflow_dispatch`) |
| How often | every merge to `main` | once, 2026-10-18, from tag `v1.0.1` |

Neither one deploys to a testnet unless you explicitly ask `deploy.yml` for one.

**The website deploy does not change the contracts.** Merging to `main` rebuilds the site against
the contracts already deployed on mainnet; it cannot deploy, upgrade or replace them.

**The contract deploy cannot run by itself.** It needs the repository owner as the actor, a typed
`deploy mainnet` confirmation, a `v*` version tag, and a merged approval record in
`deployments/approvals/mainnet-9005.json` that approves exactly that build. See
[MAINNET_APPROVAL.md](MAINNET_APPROVAL.md).

## Finishing the rename

The rename landed in two halves so that a deploy never breaks between them. The repository half is
done; the GitHub Settings half is yours, and nothing fails while it is outstanding — every
workflow reads `PRODUCTION_*` first and falls back to the existing `STAGING_*` names.

### Phase 1 — Settings, at your convenience

In **Settings → Environments → `staging`**, add alongside the existing entries (do not delete the
old ones yet):

| Kind | Name | Value |
|---|---|---|
| secret | `PRODUCTION_SSH_KEY` | same as `STAGING_SSH_KEY` |
| secret | `PRODUCTION_SSH_KNOWN_HOSTS` | same as `STAGING_SSH_KNOWN_HOSTS` |
| variable | `PRODUCTION_HOST` | same as `STAGING_HOST` |
| variable | `PRODUCTION_USER` | same as `STAGING_USER` |
| variable | `PRODUCTION_APP_DIR` | same as `STAGING_APP_DIR` |

Merge something, confirm the deploy still succeeds, then delete the five `STAGING_*` entries.

### Phase 2 — the environment itself

The environment is still named `staging`, because that name is what grants the workflows access to
the secrets inside it: renaming it in Settings without changing the workflows in the same moment
would break the deploy. So:

1. Create a new environment named `production` with the five `PRODUCTION_*` entries and the same
   protection rules.
2. Change `environment: staging` to `environment: production` in `deploy-production.yml`,
   `harden-production.yml` and `deploy.yml` (one line each), and merge.
3. Confirm a deploy succeeds, then delete the `staging` environment.

## Two names that are deliberately left alone

- **The Compose project name is still `litho-vault-staging`** (`deploy/production/docker-compose.yml`).
  It names the containers already running on the server. Changing it would not rename them —
  Compose would start a second stack beside the first, and the two would fight over ports 80 and
  443. Renaming needs a maintenance window (`docker compose -p litho-vault-staging down`, then up
  under the new name), which is not worth it for a name only visible on the server.
- **`$APP_DIR/deploy/staging/.env`** on the server is not in the repository, so the rename could
  not move it. `update.sh` carries it over to `deploy/production/.env` on its first run after the
  rename, and `harden.sh` reads either path.
