# Issues found and fixed since the previous audit package

The previous package is `litho-vault-audit-fbc5bae5c680` (commit `fbc5bae`, 2026-10-15). Litho Vault v1.0.1 was deployed to Lithosphere Mainnet from it on 2026-10-18. Every issue below was found in testing, on staging or by users after that package.

The issues below are the app, SDK, indexer-API and deployment-tooling ones. Each comes with a regression test that fails on the previous code.

**The internal self-review LV-SR-2026-11-15-R2** (our own retest between Autha rounds, not an
Autha review — Autha O-11) found three HIGH issues in the agent spending envelope
(R2-01, R2-02, R2-03) and four lower ones. All three HIGHs reproduce on the source they reviewed —
`packages/contracts/test/15.autha-r2.test.ts` is those cases as regressions — and are fixed: an
agent may only propose a call the vault can account for, and may not grant allowances. The rule is
in `SpendOracle._requireAccountable`, documented in [AGENT_INTEGRATION.md](AGENT_INTEGRATION.md)
along with the one case it does not close (a router moving a token with no account-wide limit).
R2-06 (Cloudflare Flexible SSL) is fixed in `deploy/production/Caddyfile` and the fix is live: the
origin answers plain http with `403` and the HTTPS-only notice instead of serving the app, which
`deploy-production`'s own public check records on every deploy (`http://85.137.172.109/ 403`,
`http://85.137.172.109/indexer/health 403`, against `https://lithovault.ai/ 200`). The repository
owner confirmed Cloudflare's SSL/TLS mode is **Full (strict)** on 2026-11-16, which is the
prerequisite that made deploying that file safe. An SSL mode is not observable from outside
Cloudflare, so that part is the owner's confirmation rather than something we measured; what
corroborates it is that `http://lithovault.ai/` resolves in exactly one redirect to https with no
loop, and under Flexible this configuration would redirect-loop. R2-04, R2-05 and R2-07 are open
decisions, not defects.

**The mainnet agent scanner was broken by our own LVT-01 fix**, found while preparing LVT-R2 and
fixed in the same branch. Removing `agentTargetAllowed` and widening the `AgentTargetSet` event to
carry a level changed both the call and the event's topic0, and `scripts/audit-agent-selectors.mjs`
took both from this repository's build artifacts — so pointed at chain 9005, which runs v1.0.1, it
would have thrown on the view and matched none of v1.0.1's target logs. It now reads whichever
shape the deployed account has, from signatures written out explicitly, and
`packages/launch/test/agent-scan.test.ts` drives it against a local chain carrying each one. The
previous script fails that test. Autha's LVT-01 acceptance rests on this scan's output, so the tool
is now tested rather than assumed.

**Running that scanner for real found two more defects in it**, neither of which a local test would
have shown. It read a single deployment record, defaulting to the fixed `mainnet-9005.json`; once
v1.2.0 was deployed the chain carried two factories, and the newest record pointed at the one that
had created nothing. Scanning it alone would have found zero vaults and reported chain 9005 clean —
a pass indistinguishable from a real one, and wrong, because all six live vaults belong to the
superseded factory. It now reads every record the chain carries, each factory from its own deploy
block. Then the first real run stopped with `eth_getLogs failed for 12525735-12575734: could not
coalesce error`: it asked for 50,000 blocks of logs, which the node refuses, and a node's cap is
not advertised. A refused range is now halved until it fits, narrowing no further than a single
block, because quietly skipping a range would under-report — the failure the script exists to
avoid. `packages/launch/test/log-range.test.ts` holds that arithmetic to covering the range exactly
once, with no gap and no overlap. Both defects are the same shape as the ones above: a tool
asserting a result it had not derived.

**Contract sources did change after this log was first written**, for the Autha source review (AV-01, AV-02, AV-05, LV-01, LV-02) and then the Autha retest rounds LVT-R1 through LVT-R4: seven production contracts changed, `SpendOracle.sol` and the upgrade-path contracts were added, and the retests changed several of them again, so the sources SHA-256 is now `7a8c9168…ef8293c` over 50 files against the deployed v1.2.0's `3555fe34…f16e07` over 46 and v1.0.1's `73b5964c…bdf95b` over 44 (`build/fingerprint.txt` in the audit package is the authority). Those fixes are documented in [AUTHA_SOURCE_REVIEW_RESPONSE.md](AUTHA_SOURCE_REVIEW_RESPONSE.md) and [AUTHA_REVIEW_REPLY_2026-11-13.md](AUTHA_REVIEW_REPLY_2026-11-13.md) and [AUTHA_REVIEW_REPLY_LVT-R2.md](AUTHA_REVIEW_REPLY_LVT-R2.md) and, for the LVT-R4 conditions, [AUTHA_REVIEW_REPLY_LVT-R4.md](AUTHA_REVIEW_REPLY_LVT-R4.md), not here. v1.2.0 has since been deployed to chain 9005 and verified against it — but it holds nothing, and per Autha LVT-R4 condition C-5 it creates no vaults: the agent scan at head 14,946,527 found seven live vaults, all seven created by the v1.0.1 factory, so the custody that exists still runs v1.0.1 from `fbc5bae` until its signers migrate. See [AUDIT_HANDOFF.md](AUDIT_HANDOFF.md), "Status at handoff".

Earlier fixed issues (contracts and the M2/M3 review) are in [SECURITY_TEST_MATRIX.md](SECURITY_TEST_MATRIX.md) and [SECURITY_REVIEW_M2_M3.md](SECURITY_REVIEW_M2_M3.md).

## Signing path: wallet account and session

The first three issues have one root cause outside this repository: Thanos Wallet's extension. It announced the popup's active account through `accountsChanged`, but it kept each site connected to the account first approved. Its `eth_accounts` and its sending check used the connected account, while signing used the active key.

Thanos Wallet now moves site connections with the active account and supports EIP-2255 ([imasssad/Thanos-Wallet#52](https://github.com/imasssad/Thanos-Wallet/pull/52)). The app-side checks below stay, because other wallets can behave the same way.

| # | Symptom | Cause | Fix | Tests |
|---|---|---|---|---|
| 1 | Create vault failed with "invalid account" | The app took the announced account; ethers then found it missing from `eth_accounts` | The session follows `eth_accounts`. An announced account that differs is kept as `announcedAccount`, shown as "Wallet on another account", and nothing is signed until the two agree. `signerFor` checks `eth_accounts` before every signature or transaction (`2f7419c`) | `packages/app-core/test/core.test.ts` (syncAccounts, signerFor); `apps/web/e2e/flows.spec.ts` (wallet announces Bob while connected as Alice) |
| 2 | The "Wallet on another account" flag stayed although the wallet agreed again, blocking signing | Two announcements in a row (the popup opening) both started from the same session; the second compared against the stale one | Each announcement is numbered; only the newest result is applied, as a functional update of the session as it is by then (`ff7f193`) | e2e: two announcements back to back leave no flag |
| 3 | After creating a vault, "Propose settings" failed with "could not coalesce error" | The second transaction of the flow used the session captured when Create was clicked; the wallet had meanwhile switched and signed with a non-signer account, which was refused; ethers hid the wallet's message | Every transaction of a flow uses the live session. After sending, the transaction's `from` (read from the chain) is compared with the account shown, and a mismatch flags the session at once. `describeError` shows the wallet's own message and decodes revert data the wallet quotes (`89123ae`) | `packages/sdk/test/wallet.test.ts`; e2e: a wallet connected as Alice that signs as Bob, so the vault creation is flagged and the next transaction is not sent |
| 4 | Connect stayed on the account approved the first time | `eth_requestAccounts` alone is answered without a prompt once a site is connected | Connect sends `wallet_requestPermissions` (EIP-2255) first, so the wallet asks with its current account. A refusal is a refusal; wallets without the method fall back to `eth_requestAccounts`. Disconnect revokes the permission (`47dbe8c`) | e2e: two connect/disconnect rounds; a refused prompt leaves the site disconnected |

**Residual risk for review.** Issue 3 is detected after a transaction is sent, not before. A wallet that signs with an account other than the one it reports can still send one transaction from that account. The contract bounds the effect:

- `propose` from a non-signer reverts with `NotAuthorized`;
- approvals are checked against the current signers;
- `createAccount` commits to the creator, so a vault created by another account gets another address, which the app reads from the receipt.

The cost is gas from the unexpected account.

## Signing path: what the user is shown

| # | Symptom | Fix | Tests |
|---|---|---|---|
| 5 | A preset proposal (19 self-calls) listed the vault 19 times, the function 18 times and the same warning 19 times | Each contract appears once, in call order. Repeated functions are grouped (`groupRepeats`: `setSelfCallDelay(bytes4,uint64) ×18`), and identical warnings appear once (`00fef9a`) | `packages/sdk/test/decode-review.test.ts` |
| 6 | "Removes a timelock delay" was shown for a default delay that was already zero | The warning is shown only when the delay being cleared is non-zero now (`delayAlreadyZero`, read through the vault's current configuration) (`00fef9a`) | Personal preset on a new vault: no removal warning; with a 1-hour default delay: the warning |
| 7 | Fees below 0.00000001 LITHO showed as "0 LITHO" | They read "< 0.00000001 LITHO"; a zero gas price still reads 0 (`00fef9a`) | `packages/sdk/test/simulate-policy.test.ts` |
| 8 | Addresses were shown in 0x, unlike Thanos Wallet | Every displayed address is `litho1…`, with 0x as the secondary form. Inputs take either form. What is encoded and signed is unchanged: the 20-byte address (`580692d`) | `packages/sdk` address tests (checksum, case and prefix errors refused) |

## Connection paths

| # | Symptom | Fix | Tests |
|---|---|---|---|
| 9 | Phones could not connect: no extension, and WalletConnect was not configured on the server | Staging uses Thanos Wallet's Reown project for WalletConnect by default. On phones, the connect dialog pairs with the Thanos Wallet app through its deep link (`thanoswallet://wc?uri=…`), and the app is opened before each request (`onWalletRequest`). The WalletConnect provider keeps its chain lock (`0725739`) | `packages/app-core/test/core.test.ts` (`isMobileBrowser`, `thanosAppLink`); `packages/walletconnect/test/provider.test.ts`; e2e with an iPhone profile |

## Indexer API and staging

| # | Change | Why | Tests |
|---|---|---|---|
| 10 | CORS allows `https://thanos.fi` and `null` by default (overridable) | Thanos MultiSig calls the indexer from thanos.fi and from the desktop app, whose `file://` pages send `Origin: null`. **For review:** `null` is also what sandboxed iframes and local files send. The API serves public chain data and takes signature submissions that are verified against the vault's signers, with no cookies or credentials (`23c2a15`) | `services/indexer/test/indexer.test.ts`: configured origins echoed, others get no header, preflight methods |
| 11 | Behind Cloudflare, rate limits would have counted Cloudflare's edges | The proxy trusts `CF-Connecting-IP` only from Cloudflare's published ranges, and sends the indexer the visitor's address (`229a5cf`) | deploy-staging checks the public URLs from outside |

## Deployment tooling

These three were found before the Mainnet deployment and fixed before it ran.

| # | Issue | Fix |
|---|---|---|
| 12 | The Mainnet approval gate required the record's commit to equal the checkout's HEAD, but the record is committed after the commit it approves, so no deployment could pass | The approved commit must be an ancestor, with no change under `packages/contracts/contracts` since, in addition to the sources hash (`26a2f2a`) |
| 13 | The deploy job checked out one commit, so the gate could not find the approved commit | Full history is fetched; the gate test no longer reads the committed record (`100c265`) |
| 14 | Repository artifact storage was full, so a successful Mainnet deployment would have stranded its record | The deploy job opens the record's pull request itself, and the artifact is a non-fatal copy. Released as tag v1.0.1: same approved commit and contracts (`12543ec`) |

## UI only

These don't change what is signed:

- responsive phone and tablet layouts (`325de90`, `517416a`, `7203ea8`);
- a custom dropdown replacing the native one (`6e37bdb`). The page's CSP (`style-src 'self'`) blocks the inline styles Radix injects. Every e2e flow picks options through the new component;
- sizing changes.

## Dependency advisories

CI fails on any high or critical advisory in shipped dependencies (`npm audit --omit=dev`, `scripts/audit-gate.mjs`). The exceptions are time-limited, with reasons, in `.github/audit-exceptions.json`.

| Advisory | Package | Path | Status |
|---|---|---|---|
| GHSA-mrhx-c7xc-m3w5 (high) | zod 3.25.76 | `@expo/cli` (mobile build tooling); abitype's optional peer, which nothing imports | Accepted until 2026-11-10: fixed only in zod 4.6.6, and the dependents pin zod 3. Found 2026-10-27 |
| GHSA-86w9-cpqp-85rv (high) | node-forge 1.4.0 | `@expo/cli` (code-signing certificates, dev server) | Accepted until 2026-11-03: no fixed release |
| GHSA-vfj7-8cjw-p6xm | braces | Expo/Metro | No longer present; exception removed |

None of these is in the web, extension, desktop or service bundles.
