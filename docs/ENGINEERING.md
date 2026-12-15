# Engineering and API documentation

## Architecture

```text
                 ┌────────────── Lithosphere (chain 9005) ──────────────┐
                 │ LithoVaultFactory ─ clones ─► LithoVaultAccount (per vault)
                 │ AITransactionGuard, RecoveryGuard (shared)   LithoVaultLens
                 └───────────▲───────────────────────▲──────────────────┘
                   reads, simulation, txs            │ logs
┌───────────────────────────┴───────┐      ┌─────────┴──────────┐     ┌──────────────┐
│ @litho-vault/sdk                   │      │ indexer + REST API │◄────│ monitor      │
│ app-core · ui · walletconnect      │─────►│ (SQLite, reorg-safe)│     │ email/Telegram│
│ web · extension · desktop · mobile │ opt. └────────────────────┘     │ Slack/webhook │
└────────────────────────────────────┘                                  └──────────────┘
```

The chain is the source of truth. The apps read vault state directly from the RPC; the indexer adds
history, vault discovery by signer, an optional signature relay and alert data.

## Repository

| Path | Package | Purpose |
|---|---|---|
| `packages/contracts` | `@litho-vault/contracts` | Solidity contracts, tests, conformance suite |
| `packages/sdk` | `@litho-vault/sdk` | TypeScript SDK used by every app and service |
| `packages/app-core` | `@litho-vault/app-core` | Configuration, storage, wallet session, React context and hooks shared by all apps |
| `packages/ui` | `@litho-vault/ui` | React screens for web, extension and desktop |
| `packages/walletconnect` | `@litho-vault/walletconnect` | Chain-locked WalletConnect provider |
| `packages/launch` | `@litho-vault/launch` | Deploy, verify, publish, rehearsal ([LAUNCH_RUNBOOK.md](LAUNCH_RUNBOOK.md)) |
| `apps/web` | `@litho-vault/web` | Vite web app; Docker/nginx image with security headers |
| `apps/extension` | `@litho-vault/extension` | Chrome MV3 extension (popup app + Thanos signing bridge) |
| `apps/desktop` | `@litho-vault/desktop` | Electron app for Windows, macOS, Linux |
| `apps/mobile` | `@litho-vault/mobile` | Expo / React Native app for iOS and Android |
| `services/indexer` | `@litho-vault/indexer` | Indexer and REST API |
| `services/monitor` | `@litho-vault/monitor` | Alert rules and delivery |
| `deploy/staging` | — | Docker Compose stack (web, indexer, monitor) |

Internal packages export TypeScript source; each app or service bundles what it uses.

## Development

```bash
npm ci
npm run compile -w @litho-vault/contracts   # needed by the SDK tests, the apps' e2e tests and launch
npm run typecheck                           # every workspace
npm run test:sdk                            # SDK against a local chain
npm test -w @litho-vault/<package>          # any package's unit tests
npm run test:e2e -w @litho-vault/web        # Playwright against a local chain (also extension, desktop)
npm run dev -w @litho-vault/web             # web app on http://localhost:5173
```

## App configuration

Values are read at build time; malformed values stop the app at start-up rather than pointing it
somewhere else. Prefix `VITE_` (web, extension, desktop) or `EXPO_PUBLIC_` (mobile).

| Variable | Meaning |
|---|---|
| `CHAIN_ID`, `RPC_URL`, `EXPLORER_URL`, `CHAIN_NAME` | Network (defaults: Lithosphere Mainnet) |
| `FACTORY`, `LENS`, `AI_GUARD`, `RECOVERY_GUARD`, `FREEZE_GUARD`, `IMPLEMENTATION`, `DEPLOY_BLOCK` | System contracts. When `FACTORY` is not set, the published addresses for the chain are used (`packages/sdk/src/generated/deployments.ts`) |
| `INDEXER_URL` | Optional indexer API (history, discovery, signature relay) |
| `WALLETCONNECT_PROJECT_ID` | Needed for WalletConnect |
| `KNOWN_TOKENS` | `address:SYMBOL:decimals,…` tokens the deployment vouches for, added to the built-in list |
| `KNOWN_CONTRACTS` | `address:Label,…` contracts the deployment vouches for, added to the built-in list |

**Built-in token and contract list.** Token lists live in `packages/sdk/src/token-lists/<chainId>.json`,
in the format shared with Thanos Wallet: `{ chainId, source, fetchedAt, tokens: [{ symbol, name,
decimals, address, verified }] }`. Tokens are keyed by (chainId, address): the same symbol is a
different contract, sometimes with a different name, on each chain. Makalu (700777, 10 tokens) and
Kamet (900523, 12 tokens) come from Thanos Wallet's on-chain-verified lists; mainnet (9005) stays
empty until the official list arrives, and a testnet address is never copied into it. Only entries
with `verified: true` are loaded. Names and symbols come from the contracts, not off-chain lists.
Bridges and DNNS contracts are in `ECOSYSTEM_CONTRACTS` (`packages/sdk/src/ecosystem.ts`).
Configured entries replace built-in ones at the same address; neither can rename a Litho Vault
system contract. `tokenListProblems()` (run in the SDK tests) rejects a wrong shape, hidden
characters, unchecksummed or duplicate addresses and duplicate symbols.

To build or refresh a list: `NETWORK=mainnet npm run token-list -w @litho-vault/launch -- fetch`
(reads the explorer: `/api/tokens`, else Blockscout `/api/v2/tokens`), then `-- verify`, which
marks an entry verified only when the address has code and `symbol()` and `decimals()` match, and
takes the name and symbol from the contract. `LIST=<file>` verifies a list from elsewhere (for
example the client's). The `token-list` workflow (Actions → run manually) does both from GitHub's
runners and prints the result. Known chains (`KNOWN_CHAINS`) supply default RPC and explorer URLs;
the testnet RPCs fail CORS preflight, so browser builds point `RPC_URL` at a same-origin proxy.

**Sign-in (any browser wallet).** Apps list every wallet the browser announces over EIP-6963, with
Thanos Wallet first, and fall back to `window.thanos` / `window.ethereum` with a notice
(`packages/sdk/src/browser.ts`, `packages/ui/src/connect/ConnectDialog.tsx`). Nothing is filtered
out of that list: what guards the choice is the warning on each entry — two extensions claiming one
rdns, a name that does not match the identifier, hidden characters in a name — which
`flagAnnouncements` has always produced for any wallet, not a shorter list. This was Thanos Wallet
only until 2026-12-13; the restriction was lifted at the owner's instruction.

**WalletConnect stays Thanos Wallet only** (`requireThanosPeer`). A WalletConnect session
negotiates its chains when it pairs and many wallets will not accept `wallet_addEthereumChain` over
one, so opening that path would let a wallet pair and then be unable to reach Lithosphere at all.

**The chain is offered at connect, and signing is blocked off it.** `connectInjected` runs
`ensureChain` as soon as the wallet shares an account, which switches to the app's chain and adds it
with the same metadata as Thanos and thanos-connect (native currency "Lithosphere", LITHO, 18
decimals) when the wallet answers 4902. A refusal no longer fails sign-in — most wallets have never
heard of chain 9005, and failing left the person signed out with no next step — so the session is
established and `WalletButton` shows an **Add Lithosphere Mainnet** button until the wallet reports
the chain. Nothing can be signed meanwhile: `chainGuardedProvider` refuses every signing method off
-chain and `signerFor` re-runs `ensureChain` before it builds a signer, so the wrong chain blocks
actions rather than hiding behind them. thanos-connect was considered and
not used: its sign-in is a SIWE session for apps with a backend (Litho Vault has none, so it would
add a signature prompt for nothing), it takes the first wallet that announces the Thanos rdns
(Litho Vault flags two wallets claiming it), it stops listening after 200 ms (late wallets are
missed), it treats a declined network switch as non-fatal, and it has no WalletConnect path.

## SDK

```ts
import { JsonRpcProvider, Wallet, parseEther } from "ethers";
import { LithoVault, VaultFactory, SignerType, callBuilders, proposalIdFromReceipt, reviewDraft, Registry } from "@litho-vault/sdk";

const provider = new JsonRpcProvider("https://rpc-mainnet.litho.ai");
const alice = new Wallet(process.env.KEY!, provider);

// Create a 2-of-3 vault at a predictable address.
const factory = new VaultFactory(FACTORY, provider, alice);
const config = { signers: [a, b, c].map((address) => ({ address, type: SignerType.KEY })), threshold: 2, minHumanApprovals: 1, salt };
const predicted = await factory.predictAddress(alice.address, config);
const created = VaultFactory.createdFromReceipt(await (await factory.create(config)).wait());

// Review, propose, approve (on-chain or EIP-712), execute.
const vault = new LithoVault(created.account, { provider, signer: alice });
const calls = [callBuilders.native(recipient, parseEther("1"))];
const review = await reviewDraft(vault, calls, { registry: new Registry(provider), from: alice.address });
const id = proposalIdFromReceipt(await (await vault.propose(calls)).wait());
const signature = await vault.withSigner(bob).signApproval(id);       // no gas for Bob
await (await vault.executeWithSignatures(id, [signature])).wait();
```

Main modules: `vault` (reads and writes), `factory`, `calls` (call builders, `adminCalls` for settings
changes), `typed-data` and `signatures` (EIP-712, portable approval bundles), `decode`, `review`
(the 14 fields), `simulate` (state-override simulation), `fees`, `policy`, `presets`, `ai`, `recovery`,
`history`, `wallet` and `browser` (EIP-6963 discovery), `errors` (custom-error decoding).

**Using the SDK in another repository.** `npm run pack -w @litho-vault/sdk` builds it to plain ESM
JavaScript with type declarations and writes `packages/sdk/release/litho-vault-sdk-<version>.tgz`
(ethers 6 is a peer dependency). Thanos Wallet vendors this file (`vendor/`, and `apps/mobile/vendor/`)
for Thanos MultiSig; rebuild and replace it there when the SDK changes, in particular after the
mainnet addresses are published, since the published deployment is what turns Thanos MultiSig on.

## Indexer API

Base URL: the indexer's public address. All responses are JSON. Index data is for display: approvals
and readiness are authoritative only when read from the vault contract. Addresses are checksummed; amounts are
decimal strings. `limit` is at most 500 (default 100). Rate limit: `RATE_LIMIT_PER_MINUTE` per client
(POST costs 5).

| Method and path | Returns |
|---|---|
| `GET /health` | `ok`, last indexed block, chain ID, cache backend (`redis` or `memory`) and whether it is reachable, `rpc` (`connecting`, `ok` or `unreachable`) and the last sync error |
| `GET /v1/vaults/{address}` | Vault (creator, threshold, human minimum, epoch, code check), signers, policy settings |
| `GET /v1/vaults/{address}/events?before={seq}&limit=` | Event history, newest first; `before` is the `seq` of the last event of the previous page (410 if a reorg removed it: start again) |
| `GET /v1/vaults/{address}/proposals?status=&limit=` | Proposals with calls and approvals |
| `GET /v1/vaults/{address}/proposals/{id}` | One proposal with calls, approvals and AI assessment |
| `GET /v1/vaults/{address}/proposals/{id}/signatures` | The relay's approval bundle for the proposal |
| `GET /v1/vaults/{address}/recovery` | Recovery requests |
| `GET /v1/vaults/{address}/agents` | Agent activity (approvals, permission changes, revocations) |
| `GET /v1/vaults/{address}/alerts` | Alerts raised by the monitor |
| `GET /v1/signers/{address}/vaults` | Vaults an address is a signer of |
| `POST /v1/signatures` | Submit an approval bundle; only signatures valid for the live digest and signer set are stored |
| `GET /v1/ai/receipts/{hash}` | An AI provenance receipt |
| `POST /v1/ai/receipts` | Store a receipt that an on-chain assessment commits to |

Configuration (environment): `RPC_URL`, `CHAIN_ID`, `FACTORY`, `AI_GUARD`, `RECOVERY_GUARD`,
`START_BLOCK` (factory deploy block), `CONFIRMATIONS` (default 3), `BATCH_SIZE`, `DB_PATH`, `PORT`,
`HOST`, `CORS_ORIGINS`, `RATE_LIMIT_PER_MINUTE`, `TRUST_PROXY_HOPS` (default 0; 1 behind one TLS proxy that is the only way to reach the API, as in the staging stack),
`POLL_INTERVAL_MS`, `RECONCILE_EVERY`, `REDIS_URL`, `REDIS_PREFIX`, `API_CACHE_SECONDS` (default 15).
Before the contracts are deployed, leave `FACTORY`, `AI_GUARD` and `RECOVERY_GUARD` all empty: the API
still serves, `/health` reports `"contracts": "not deployed"`, and nothing is indexed.

**Redis (optional, used in staging and production).** With `REDIS_URL` set, the API keeps its
rate-limit buckets in Redis (atomic token bucket; limits hold across restarts and across several API
instances) and caches read responses keyed by the last indexed block, so a new block makes older
entries unreachable; `x-cache: hit|miss` shows which. Signature and receipt endpoints, alerts and
`/health` are never cached. If the RPC is down at startup, the API still starts and serves what is
already indexed; the indexer retries with backoff (2 s up to 60 s) and `/health` shows `rpc`. An RPC
on the wrong chain stops it. If Redis becomes unreachable the API keeps serving (limits and cache
fail open), logs it once, and `/health` reports `cacheReachable: false`. Without `REDIS_URL`
everything runs in process memory. The monitor uses the same `REDIS_URL` for a leader lock, so when
several monitor instances run only one evaluates and delivers alerts; the others take over within
30 s if it stops.

Indexed data (13 types): vaults, signers, proposals, calls, approvals, policies, recovery requests,
AI assessments, agent activity, events, failed executions, off-chain signatures, AI receipts. Reorgs
are detected by block hash and rolled back; periodic reconciliation re-reads vault state from the chain.

## Monitor and alerts

The monitor reads the indexer's database, evaluates each new event and delivers alerts to every
configured channel at or above its minimum severity. Alerts are stored once (deduplicated), retried on
failure, and not sent when older than `MAX_DELIVERY_AGE_SECONDS` (default 1 day) after an outage.

| Rule | Raised on | Severity |
|---|---|---|
| `signer-change` | Signer added, removed or replaced | high |
| `threshold-change` | Threshold or human minimum changed | high; critical when lowered |
| `recovery` | Recovery proposed, approved, executed, cancelled | critical / high / critical / info |
| `large-transfer` | Proposal moving at least `LARGE_NATIVE_WEI` or a token threshold | warning proposed; high executed |
| `new-contract` | First execution calling a contract | warning |
| `high-risk` | AI risk at or above `HIGH_RISK_SCORE`, or a BLOCK recommendation | high; critical on block |
| `failed-execution` | A vault transaction reverted | high for execute; warning otherwise |
| `unusual-approval` | One signer approving many proposals in a window; a settings change approved within a minute | warning |
| `agent-activity` | Agent approvals, permission changes, revocation | info / warning / high |
| `policy-change` | Delays, limits, allow/deny lists, AI config, recovery config, EIP-1271 hash approvals | high; critical when a protection is removed |
| `deployment-anomaly` | Vault code differs from the implementation; burst of creations; weak configuration (threshold 1 with 3+ signers) | critical / warning / info |

Channels (environment): Slack `SLACK_WEBHOOK_URL`; Telegram `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`;
email `SMTP_URL` + `ALERT_EMAIL_TO` (+ `ALERT_EMAIL_FROM`); webhook `WEBHOOK_URL` + `WEBHOOK_SECRET`
(body signed: header `x-litho-vault-signature: sha256=<hmac>`). Minimum severities:
`SLACK_MIN_SEVERITY`, `TELEGRAM_MIN_SEVERITY` (default warning), `EMAIL_MIN_SEVERITY` (default high),
`WEBHOOK_MIN_SEVERITY` (default info). Thresholds: `LARGE_NATIVE_WEI`, `LARGE_TOKEN_THRESHOLDS`
(`token:amount,…`), `HIGH_RISK_SCORE` (0–10000). Also `DB_PATH`, `EXPLORER_URL`, `POLL_INTERVAL_MS`.

## CI/CD

| Workflow | When | What |
|---|---|---|
| `ci.yml` | Every push and pull request | Contracts (compile, ABI drift, size, tests, coverage gate), conformance, Slither, typecheck, unit tests for every package and service, launch (deploy/verify/rehearsal on a local chain, address drift), web/extension/desktop browser tests, mobile bundles, dependency and supply-chain checks |
| `platform-builds.yml` | Push to main, `v*` tags, manual | Web bundle and image, extension zip, desktop installers (Linux always; Windows, macOS on tags/manual), Android APK, iOS simulator build, indexer and monitor images |
| `deploy.yml` | Manual | Runs `ci.yml` first; deploys, verifies and publishes to testnet or mainnet (tag only, protected environment); optional testnet rehearsal |
| `nightly.yml` | Nightly | Deep fuzzing (500 runs) and dependency audit |
