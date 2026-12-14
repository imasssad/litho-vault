# Security review and hardening — Milestones 2 and 3

Internal review of the SDK, the Litho Vault apps (web, extension, desktop, mobile), the indexer,
the alert monitor and the launch tooling. It complements [SECURITY_TEST_MATRIX.md](SECURITY_TEST_MATRIX.md)
(contracts, Milestone 1). It is **not** a substitute for the independent audit (Tasklist §14); the
scope for that audit is in [AUDIT_HANDOFF.md](AUDIT_HANDOFF.md).

Every finding marked **Fixed** has a regression test, named in the last column.

## 1. Findings in the supplied Thanos code, addressed by the rebuilt apps

| # | Finding | Impact | Resolution | Test |
|---|---|---|---|---|
| V1 | The hex chain ID for Lithosphere Mainnet was `0x2325`. That is chain **8997**; 9005 is `0x232d`. The handoff's own validation script checked for the wrong value. | `wallet_switchEthereumChain` / `wallet_addEthereumChain` would target the wrong network; a wallet could sign on another chain. | The SDK derives the hex from the number (`toHexChainId`) and never hard-codes it. | `packages/sdk/test/wallet.test.ts` (hex chain regression) |
| V2 | The web Content Security Policy allowed `'unsafe-inline'` scripts. | An HTML-injection bug becomes script execution in the page that signs transactions. | CSP with no inline script, no `eval`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`; `connect-src` limited to the configured RPC, indexer, WalletConnect, `api.coinbase.com` and `api.ignite.trade`. Served as a header (nginx, `_headers`) and a meta tag. Two hosts are not needed to operate a vault, both read-only, keyless and carrying no vault, signer or proposal: `api.coinbase.com` serves the display-currency picker and its request carries nothing but a currency code (USD and LAX are fixed rates resolved locally, so blocking it degrades the picker rather than the app); `api.ignite.trade` prices LAX and LITHO and its request carries nothing but a market symbol (blocked, `packages/app-core/src/market-price.ts` falls back to LAX's contractual peg and LITHO's TGE price, so figures are stale rather than absent, and `priceBasis()` says which is in play). Only Ignite's market-data routes are read — its trading routes are region-checked and would make the price depend on where the reader is sitting. The same two hosts are allowed on the desktop and extension surfaces; `packages/launch/test/price-host.test.ts` checks all four allowlists still name the host app-core calls. | `apps/web/e2e/flows.spec.ts` "strict Content Security Policy" |
| V3 | Wallet discovery trusted whichever provider was injected. | Two extensions claiming the same wallet (spoofing) could not be told apart. | EIP-6963 discovery; duplicate `rdns` or name announcements are flagged, never auto-selected; silent reconnect is refused when two wallets claim the remembered `rdns`. | `apps/web/e2e/flows.spec.ts` "flags two extensions…", `packages/sdk/test/wallet.test.ts` |
| V4 | No chain check on WalletConnect sessions. | A session approved on another chain could be used to sign. | The WalletConnect provider is locked to one chain; sessions without the chain are rejected; chain switches are refused. | `packages/walletconnect/test` |
| V5 | Extension bridge relayed page messages to the wallet. | Any page able to post a message could reach the signing bridge. | No window-message relay. Requests run through `chrome.scripting.executeScript` in the MAIN world of one tab, matched by exact origin; host permissions limited to the app origin and RPC. | `apps/extension/test`, `apps/extension/e2e` |
| V6 | Desktop app loaded content with Node integration risks and no navigation lock. | Remote content could reach Node APIs. | Served from a custom `app://` scheme; `sandbox`, `contextIsolation`, no `nodeIntegration`; CSP; navigation and new windows blocked, every permission denied except clipboard write, no device access; only `allow-jit` entitlement on macOS. | `apps/desktop/test`, `apps/desktop/e2e` (launch test under xvfb) |

## 2. Findings in this delivery, found and fixed during the review

| # | Area | Finding | Severity | Resolution | Test |
|---|---|---|---|---|---|
| R1 | Web and mobile, off-chain approvals | "Execute with approvals" used the last signature-verification result, which could predate a signature just added (verification is asynchronous). A quick click could submit an incomplete set; the vault rejects it, but the user pays gas for a failed transaction and sees a confusing state. | Low | The result is tied to the exact bundle it was computed for; the button is enabled only when on-chain approvals plus valid signatures meet the requirement, and shows "n of m collected" otherwise. | `apps/web/e2e/flows.spec.ts` "off-chain approvals" (asserts the button is disabled at 2 of 3) |
| R2 | Indexer API, rate limiting | Behind a TLS proxy every request came from the proxy's address, so one client could exhaust the limit for all users. Overflow also reset every client's bucket. | Medium (availability) | `TRUST_PROXY_HOPS` selects the address appended by the trusted proxy (default 0 ignores `X-Forwarded-For`, so it cannot be spoofed). Overflow evicts least-recently-used clients. | `services/indexer/test` "client address for rate limiting" |
| R3 | Launch rehearsal | The "recovery cannot execute early" check sent a real transaction instead of a dry run. On a resumed run after the delay it would have executed the recovery outside the step's bookkeeping. | Low (tooling) | Dry run (`staticCall`) only while the delay is active; every other negative check is a static call and is skipped on resume once the state has moved on. | `packages/launch/test` "pauses with a resume time…" (resumes across the 1-day delay) |
| R4 | Launch rehearsal | Gas top-ups ran after vault creation, so a fresh signer key could not create the vault. | Low (tooling) | Top-up runs before step 3. | `packages/launch/test` (fresh, unfunded signer keys) |
| R5 | Deployment verification | A wrong address in a record could crash verification instead of failing it. | Low | Every read is guarded and reported as a failed check. | `packages/launch/test` "fails when an address points at different code" |
| R6 | Monitor | Failed to start when the data directory did not exist yet. | Low (availability) | The store creates its directory; `busy_timeout` set for the shared SQLite file (indexer writes, monitor reads). | smoke run in `platform-builds.yml` |
| R7 | CI | Desktop test downloaded Electron inside its 90 s timeout (any non-empty `ELECTRON_SKIP_BINARY_DOWNLOAD`, even `"0"`, skips the install). Typecheck ran before the contract typings were generated. | CI only | Explicit Electron install step; compile before typecheck. | `ci.yml` |
| R8 | Desktop packaging | The scoped package name produced an invalid Linux executable name. | Build only | `executableName: litho-vault`, desktop entry name set. | `platform-builds.yml` Linux job |
| R9 | Desktop app | A second launch (single-instance lock taken) called `app.quit()` but still created a window, whose load then failed with an unhandled rejection; any load failure left a hidden window running. | Low | The second process exits before creating anything; load failures are reported and exit. | `apps/desktop/e2e` (launch reports Electron's output on failure) |
| R10 | SDK, token metadata | NFT (ERC-721) names and symbols read from the chain were not stripped of control and bidirectional characters (ERC-20 ones were), so a malicious NFT could reorder text in the review. | Low | Both are sanitized. | `packages/sdk/test/decode-review.test.ts` "strips control characters from NFT metadata too" |
| R11 | SDK, review | A fake token calling itself LITHO, or copying the symbol of a token in the trusted list, only got the generic unknown-token warning. | Medium | A dedicated danger warning names the real token it imitates (symbol compared case- and space-insensitively after Unicode normalization). | `decode-review.test.ts` "token impersonation" |
| R12 | Configuration | The explorer URL from the build configuration was not validated, yet it becomes link targets in every app (a `javascript:` value would become a clickable script). | Low | Only plain http(s) URLs are accepted; the app refuses to start otherwise. | `packages/sdk/test/wallet.test.ts` |
| R13 | Settings import | Imported contacts and ABIs become trusted (no unknown-contract warning), and a pasted file was applied immediately; the lists were also unbounded. A crafted "backup" could silently whitelist an attacker's contract. | Medium | Imports are previewed with a trust warning and applied only on confirmation; lists are capped (500 vaults, 2,000 contacts, 500 ABIs) and input over 2 MB is refused. | `apps/web/e2e/flows.spec.ts` "settings import", `packages/app-core/test` |

**Code quality (second pass):** the compiler now rejects unused variables, parameters and imports, implicit returns and switch fall-through in every workspace; dead code and unused dependency declarations found by `knip` were removed.

## 3. Controls reviewed and found adequate

**Signing and review (Tasklist §6–7)**
- The SDK refuses to sign when the calls do not hash to the proposal's `callsHash` (`approvalTypedData`).
- Every review shows all 14 fields; calls to unknown contracts or functions always put the unknown-call
  warning first, and approving requires an explicit acknowledgement on every platform.
- Simulation runs the batch against current state with the vault's code (state override) and, when a
  proposal is ready, the vault's real `execute`; failures block approval in the UI.
- Signature bundles: size-capped (100 signatures, 4 KiB each), bound to chain, vault, proposal, epoch
  and digest; non-signers are rejected before any RPC call; low-s ECDSA or EIP-1271, as on-chain.
- `litho1…` addresses (as Thanos Wallet shows accounts) are accepted wherever an address is typed:
  BIP-173 bech32 with prefix `litho` and a 20-byte payload only; a checksum error, mixed case, another
  prefix or another length is refused rather than corrected. They are converted to the same 20-byte
  address before anything is encoded or signed, so one account typed in both forms is one signer.
  Contracts are always shown as `0x`. (`packages/sdk/test/address.test.ts`, cross-checked against
  an independent bech32 implementation; `apps/web/e2e/flows.spec.ts` "litho1 addresses".)

**Indexer and API (Tasklist §10)**
- Read-only data; contract state stays the source of truth (the apps read the chain, the indexer is a cache).
- Parameterised SQL only; path parameters validated by pattern; `limit` bounded; 64 KiB body cap.
- The signature relay stores only signatures that verify against the live digest and signer set of a
  pending proposal; the receipt store accepts only receipts an on-chain assessment commits to.
- Responses carry `nosniff`, `no-store`, `default-src 'none'` CSP; CORS restricted to configured origins.
- Reorgs: block hashes are tracked and the index rolls back to the fork point.

**Monitor (Tasklist §11)**
- Alert text includes on-chain strings: control and bidirectional characters are stripped and length is
  capped; Slack messages are sent without markup, Telegram without `parse_mode`, so on-chain data cannot
  inject links or mentions. Webhooks are HMAC-SHA256 signed; plain HTTP is refused except to localhost.
- Alerts are deduplicated by a key per event, retried on failure, and not delivered when stale after an outage.

**Deployment (Tasklist §3, §12–14)**
- Scripts check the RPC's chain ID against the target before sending anything; chain 9005 requires
  `NETWORK=mainnet` and `CONFIRM_MAINNET=YES`; an existing record is never overwritten silently.
- Verification compares runtime bytecode with the build (immutables masked), checks every immutable
  (implementation → guards, factory → implementation), and that the implementation is locked.
- `deploy.yml` runs the whole CI workflow first and deploys only if it passes; mainnet only from a
  version tag and through a GitHub environment with required reviewers.
- The rehearsal refuses reused keys (the signers must be independent) and never stores private keys.

**Supply chain**
- Lockfile resolves only from the npm registry; `npm audit` fails on high/critical in shipped
  dependencies; registry signatures verified; dependency review on pull requests; exact versions pinned
  for the native mobile modules.

## 4. Residual risks and limits

| Risk | Notes |
|---|---|
| Hot deployer key in CI | `deploy.yml` can use an environment secret. For mainnet the recommended path is the offline ceremony in [KEY_CEREMONY.md](KEY_CEREMONY.md); CI then only verifies and publishes. |
| RPC trust | The apps and the indexer trust the configured RPC for reads and simulation. Use a node you operate or a provider you trust; a lying RPC can mislead the review (not the contract). |
| Indexer relay availability | The signature relay is a convenience; approvals can always be shared as files or links. |
| AI attester | The AI guard trusts the configured attester key. Its operation and key custody are outside this repository. |
| Native Lithic/LithoVM | Not in scope: this is the EVM deployment track; no production Lithic compiler or native deployment path exists yet (see README). |
| Store builds | iOS device and store builds need the client's Apple and Google accounts and certificates; CI produces a simulator build and an internally signed APK. |
| Independent audit | Required before mainnet funding (Tasklist §14). |
