# Launch runbook (Tasklist §3, §12–§14)

The order is: **testnet deploy → testnet rehearsal → staging stack → version freeze → independent audit
→ mainnet deploy → mainnet rehearsal with minimal funds → releases → monitoring on.** Every command
below runs from the repository root with Node.js 22 after `npm ci` and
`npm run compile -w @litho-vault/contracts`.

The launch tooling is in `packages/launch`:

| Command | What it does |
|---|---|
| `npm run deploy -w @litho-vault/launch` | Deploys the AI guard, recovery guard, account implementation, factory and lens; writes `deployments/<network>-<chainId>.json` with addresses, transactions, runtime code hashes, compiler and a SHA-256 of the exact sources; then verifies. |
| `npm run verify -w @litho-vault/launch` | Checks the chain against the record and the local build: code hashes, bytecode equal to the build (immutables masked), guard/implementation wiring, LEP100-15 identity, implementation locked. Writes standard-JSON inputs for explorer verification to `deployments/sources/`, and submits them when `EXPLORER_API_URL` is set. |
| `npm run publish-addresses -w @litho-vault/launch` | Regenerates `packages/sdk/src/generated/deployments.ts` (apps pick the addresses up) and [ADDRESSES.md](ADDRESSES.md) from the records. CI fails if they drift. |
| `npm run rehearse -w @litho-vault/launch` | The 16-step rehearsal. Without `NETWORK` it starts a local chain and runs everything (CI does this on every push). |

Environment variables: `NETWORK` (`local`, `testnet`, `mainnet`), `RPC_URL`, `CHAIN_ID` (required off
mainnet; checked against the node), `EXPLORER_URL`, `DEPLOYER_PRIVATE_KEY`, `CONFIRM_MAINNET=YES`
(mainnet only).

## 1. Testnet or staging deployment

1. Fund a testnet deployer (about 0.1 LITHO covers deployment).
2. Deploy and verify:
   ```bash
   NETWORK=testnet RPC_URL=https://<testnet-rpc> CHAIN_ID=<id> DEPLOYER_PRIVATE_KEY=0x… \
     npm run deploy -w @litho-vault/launch
   ```
   Or run the **deploy** workflow (Actions → deploy → testnet). It runs the full CI first and deploys
   only if every job passes. Configure the `testnet` environment first: secret `DEPLOYER_PRIVATE_KEY`,
   variables `RPC_URL`, `CHAIN_ID`, `EXPLORER_URL`.
3. Commit `deployments/testnet-<id>.json` and run `publish-addresses` in a reviewed pull request.

## 2. Testnet rehearsal

The rehearsal needs six independent keys with a little testnet LITHO each (the deployer tops them up
automatically from its balance): three signers, one replacement signer and two guardians.

```bash
NETWORK=testnet RPC_URL=… CHAIN_ID=… DEPLOYER_PRIVATE_KEY=0x… \
SIGNER_KEYS=0xa…,0xb…,0xc… NEW_SIGNER_KEY=0xd… GUARDIAN_KEYS=0xg1…,0xg2… \
  npm run rehearse -w @litho-vault/launch
```

| Step | What is exercised |
|---|---|
| 1–2 | Reuses the deployment record and verifies it on-chain. |
| 3–4 | Creates a 2-of-3 vault (plus two recovery guardians) at its predicted address and funds it. |
| 5–8 | Transfer: simulated first, proposed by A, approved by B on-chain and C by EIP-712 signature relayed by a non-signer, B revokes and re-approves, C executes; a second execute is rejected. |
| 9 | Atomic batch of two transfers. |
| 10 | LEP100 token: detected, balance change shown in the review, transferred. |
| 11 | C replaced by D; the configuration epoch advances; C can no longer act. |
| 12 | Threshold 2 → 3 → 2; 2 of 3 approvals is rejected, D's off-chain signature completes it. |
| 13 | Default timelock set; early execution rejected; executed after the delay; timelock removed (itself delayed). |
| 14 | Recovery configured; guardians replace B; early execution rejected; executed after the 1-day delay. |
| 15 | Per-transaction limit and allow list: over-limit and non-allowed targets are rejected at proposal time, the review warns first, an allowed transfer executes. |
| 16 | The 14-field review and the unknown-call warning are checked automatically; each platform is then checked by a person (below). |

The run is **resumable**: state is saved in `deployments/rehearsal/<network>-<chainId>.state.json`
after every transaction. Step 14 waits one day (the minimum recovery delay); the command stops with
exit code 75 and prints the time to resume. Run the same command again after it. The report is written
to `docs/rehearsal/<network>-<chainId>.md` with every transaction hash and gas used.

**Step 16, platform checks.** On each of web, extension, Windows, macOS, iOS and Android, import the
rehearsal vault and work through the checklist printed in the report. Then record the results:

```bash
PLATFORM_RESULTS=web=pass,extension=pass,windows=pass,macos=pass,ios=pass,android=pass \
  NETWORK=testnet … npm run rehearse -w @litho-vault/launch
```

## 3. Staging stack

`deploy/staging/docker-compose.yml` runs the web app, the indexer/API, the monitor and a TLS proxy
(Caddy, `deploy/staging/Caddyfile`). Copy `deploy/staging/.env.example` to `.env`, fill in the
addresses from the record (leave them empty until the contracts are deployed: the apps then say
"not deployed yet") and the alert channels, then:

```bash
docker compose -f deploy/staging/docker-compose.yml --env-file deploy/staging/.env up -d --build
```

Only the proxy is published, on ports 80 and 443. It serves the app on `http://<server IP>` and on
`https://SITE_DOMAIN` (default `lithovault.ai`), with the indexer API under `/indexer` on the same
origin. The certificate comes from Let's Encrypt by itself once the domain's DNS points at the server:

| Record | Name | Value |
|---|---|---|
| A | `lithovault.ai` | the server's IP |
| CNAME | `www` | `lithovault.ai` |

Until then the proxy keeps retrying in the background and the IP keeps working; each deploy prints
whether the domain is live and, if not, which record is missing, and checks the public URLs from the
CI runner. Behind Cloudflare (proxied DNS) any SSL mode works; prefer **Full (strict)**. The proxy
takes the visitor's address from `CF-Connecting-IP` only when the request comes from Cloudflare's
published ranges, and in Flexible mode it serves Cloudflare's http requests instead of redirecting
them (which would loop). The API is reachable only through
the proxy, which replaces any client-sent `X-Forwarded-For`, so the indexer trusts exactly one hop.
Trigger a few alerts from the rehearsal vault (signer change, threshold change, recovery) and confirm
they arrive on every channel.

### Automatic staging updates

`deploy-staging.yml` runs `deploy/staging/update.sh` on the server after every green CI run on `main`
(and on demand). The script fast-forwards the checkout, rebuilds the stack and waits until the web app
and the indexer answer. One-time setup:

1. On the server, create a deploy key and allow it: `ssh-keygen -t ed25519 -N "" -f ~/.ssh/litho_ci`
   then `cat ~/.ssh/litho_ci.pub >> ~/.ssh/authorized_keys`.
2. GitHub → Settings → Environments → `staging`: secret `STAGING_SSH_KEY` (contents of
   `~/.ssh/litho_ci`), secret `STAGING_SSH_KNOWN_HOSTS` (output of `ssh-keyscan -t ed25519 <host>`),
   variables `STAGING_HOST`, `STAGING_USER`, `STAGING_APP_DIR`.
3. In the server's `deploy/staging/.env` set `PUBLIC_WEB_URL=http://<ip>` and, if the domain is not
   `lithovault.ai`, `SITE_DOMAIN`. The script itself keeps `PUBLIC_INDEXER_URL=/indexer` and clears
   placeholder contract addresses.

When the **deploy** workflow runs with *update_staging* ticked, it also writes the new contract
addresses into the server's `.env` and rebuilds. Every deploy opens a pull request with the deployment
record and the published addresses; merge it to make them part of the apps.

### Hardening the staging server

Run **Actions → harden-staging → Run workflow** once (it runs `deploy/staging/harden.sh` as root and
is safe to repeat):

- security updates now and automatically from then on;
- firewall allowing only SSH (rate limited), 80, 443 and the web and indexer ports; if other services
  listen publicly it lists them and leaves the firewall off until you add them to *extra_ports* or
  tick *firewall_force*;
- fail2ban for SSH; SSH limited to keys (root with a key only, no passwords) when you paste your
  public key into *admin_ssh_pubkey*;
- a non-root `deploy` user that owns the checkout; when the summary says `deploy_ready=yes`, set the
  GitHub variable `STAGING_USER=deploy` so updates no longer log in as root;
- Docker log rotation.

Then change the root password (`passwd`), and for https point a domain at the server.

## 4. Version freeze and audit

1. When the rehearsal and staging are signed off, tag the commit: `git tag -s v1.0.0 && git push origin v1.0.0`.
   Tag builds run every platform build, including Windows, macOS and iOS.
2. Send the auditor the tag and [AUDIT_HANDOFF.md](AUDIT_HANDOFF.md).
3. Fixes from the audit go on a branch, are re-tested, and produce a new tag (`v1.0.1`, …). Mainnet
   uses only the tag the auditor signed off.
4. Record the approval ([MAINNET_APPROVAL.md](MAINNET_APPROVAL.md)): audit findings and their
   acceptance, the exact build, the funded deployer, the deployment plan and the (absent) admin
   settings, approved by the chain owner and the technical approver, committed as
   `deployments/approvals/mainnet-9005.json`. Without it the mainnet deploy refuses to start.

## 5. Mainnet deployment

Only after the approval record is merged (§4). Follow [KEY_CEREMONY.md](KEY_CEREMONY.md). In short, on the ceremony machine at the audited tag:

```bash
git checkout v1.0.x && npm ci && npm run compile -w @litho-vault/contracts
NETWORK=mainnet CONFIRM_MAINNET=YES DEPLOYER_PRIVATE_KEY=0x… npm run deploy -w @litho-vault/launch
NETWORK=mainnet EXPLORER_API_URL=https://lithoscan.ai/api npm run verify -w @litho-vault/launch
npm run publish-addresses -w @litho-vault/launch
```

Alternatively run the **deploy** workflow for `mainnet` from the tag. The workflow refuses mainnet
unless it runs from a `v*` tag, was started by the repository owner, and the confirm field says
`deploy mainnet`. Where the GitHub plan offers required reviewers, also enable them on the `mainnet`
environment.

Then commit the record, the regenerated SDK addresses and `docs/ADDRESSES.md` in a pull request, and
publish the addresses and code hashes on the website and in the release notes.

## 6. Mainnet rehearsal with minimal funds

Same command as on testnet with `NETWORK=mainnet CONFIRM_MAINNET=YES`, small amounts
(`FUND_LITHO=0.05`, `AMOUNT_LITHO=0.001` are the defaults) and an existing LEP100 token the deployer
holds (`LEP100_TOKEN=0x…`, `TOKEN_AMOUNT=…`). Use a recipient you control (`RECIPIENT=0x…`).

## 7. Releases and monitoring

1. Web: build the container from the tag with the mainnet addresses (`apps/web/Dockerfile` build args) and deploy.
2. Extension: upload `apps/extension/release/*.zip` from the tag build to the Chrome Web Store.
3. Desktop: signed installers from the tag build (needs `CSC_LINK`/`CSC_KEY_PASSWORD`, and Apple notarization secrets for macOS).
4. Mobile: EAS production builds with the client's Apple and Google accounts (`apps/mobile/eas.json`).
5. Start the indexer and monitor against mainnet (`START_BLOCK` = the factory's deploy block) and confirm alerts arrive.
6. Publish [USER_GUIDE.md](USER_GUIDE.md) and [ENGINEERING.md](ENGINEERING.md).

## Deployment and release records

- `deployments/<network>-<chainId>.json`: one per network, never overwritten (the deploy script refuses; archive the old file first).
- `deployments/sources/<network>-<chainId>/`: the exact standard-JSON input per contract.
- `docs/ADDRESSES.md`: generated table of addresses, code hashes and deployment transactions.
- `docs/rehearsal/<network>-<chainId>.md`: rehearsal reports.
- Git tags `v*`: frozen versions; the platform builds for a tag are attached to its workflow run.
