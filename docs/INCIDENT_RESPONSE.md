# Incident response

Template and playbooks for security incidents affecting Litho Vault accounts, the Litho Vault apps
or the supporting services. Fill in the contacts before launch and rehearse one playbook per quarter.

## Contacts

| Role | Name | Reachable via | Backup |
|---|---|---|---|
| Incident lead | | | |
| Contracts engineer | | | |
| App / infrastructure engineer | | | |
| Communications | | | |
| Auditor contact | | | |
| Lithosphere / KaJ Labs contact | | | |

## Severity

| Level | Examples | Response |
|---|---|---|
| SEV-1 | Funds at risk in any vault; a contract vulnerability; a malicious app or extension build published; the signing flow shows wrong data | Page the incident lead immediately, 24/7 |
| SEV-2 | Monitoring or indexer down during an active threat; a compromised CI or hosting credential; a phishing copy of the app | Within 1 hour |
| SEV-3 | Degraded service without risk to funds (indexer lag, alert delays) | Next business day |

## First 30 minutes (any SEV-1)

1. Open an incident channel and a timeline document; note the time of every action.
2. Establish facts: affected vaults, transactions (LithoScan links), alerts from the monitor
   (`/v1/vaults/<address>/alerts`), what users saw.
3. Protect users (playbooks below). Actions that skip the timelock are available to every vault:
   **cancel a proposal**, **cancel a recovery request**, **revoke an agent**.
4. Decide on communication: a short public notice as soon as users need to act; no speculation.

## Playbooks

**A signer key is compromised (a vault owner reports it)**
1. If the vault has emergency freeze enabled, any signer votes to freeze it (not a proposal, not
   delayed) while the rest of this playbook runs — it buys time, it does not replace the steps
   below. **Scope it correctly to the owners.** A freeze stops two things: the vault's own outgoing
   calls (any proposal — transfer, token approval, anything else — cannot execute), and the vault
   signing anything new (a proposal that would have it approve a hash is refused while frozen,
   because that signature would move funds through whoever holds it with no outgoing call of the
   vault's own). It does **not** revoke a token allowance or an EIP-712/EIP-1271 approval the vault
   gave or signed *before* the freeze: an external contract or spender already holding one can still
   use it. If the compromised key already approved something before the freeze, check for a live
   allowance or a usable signature from it (step 2b) — freezing does not undo that. Withdrawing a
   hash the vault signed earlier does still work while frozen, and is part of step 2b.
2. The other signers cancel every pending proposal the attacker created or approved (cancel is not delayed).
   2b. Check whether the compromised key, before being removed, left behind a usable token
   allowance granted to an attacker-controlled address, or a signed hash an external contract would
   still accept (`isValidSignature`); revoke or address each one directly (it is not covered by
   steps 1 or 3).
3. Propose `replaceSigner(compromised, new)` or `removeSigner`; approve with the remaining signers.
   The configuration change bumps the epoch, voiding every pending approval, including the attacker's.
4. If the owners cannot reach the threshold, the guardians start recovery; owners cancel any recovery
   request they did not expect.
5. Once the compromised key is replaced, lift the freeze if one was started in step 1. **Lifting is
   delayed.** It is an approved proposal like any other, and because `lift` is a call to the freeze
   guard rather than a self-call, it takes the vault's *default* delay — the same delay as a
   payment, which the High Security preset sets to two days. Per-function delays can only be set
   for self-calls, so a lift cannot be given its own, longer delay either (Autha LVT-03). Plan the
   response around that: a freeze also ends by itself when its duration runs out.

**Every outgoing payment is refused with `LimitedAssetBalanceUnreadable`**

One of the vault's limited tokens has stopped answering `balanceOf` — it was upgraded, paused,
self-destructed or is reverting for this account. The measured-outflow guard fails closed in both
directions on purpose, because a read that fails before a batch and succeeds after it would hide a
real outflow, so one broken token stops every outgoing batch, including ones that never touch it
(Autha LVT-04). The vault is not stuck, only slowed:

1. Propose `setAssetLimit(token, 0, 0)` for the broken token. This is a self-call, so it is exempt
   from the measurement and executes even while every payment is refused.
2. It waits out the delay configured for `setAssetLimit` — two days on Business, seven on Protocol
   Treasury, fourteen on High Security. There is no way to shorten it; that delay is what protects
   the limits themselves.
3. Payments resume as soon as it executes.

Keep the limited list short for this reason: it holds at most 16 tokens, and each one is a token
whose issuer can slow the vault down.

**A malicious proposal is pending**
1. Any signer who sees it: do not approve. The proposer can cancel directly; any proposal can be
   cancelled by quorum through a self-call proposal (not delayed).
2. If a timelock is configured, the proposal cannot execute before `executableAt`; use that time.

**An agent misbehaves**
1. Revoke the agent (not delayed). Its envelope limits already cap what it could do per transaction and per day.

**Unexpected recovery request**
1. The owners cancel the request (`cancelRecovery`, not delayed). Then review the guardian set.

**Contract vulnerability reported**
1. Confirm privately with the contracts engineer and the auditor; do not discuss details publicly.
2. The contracts cannot be upgraded or paused. Mitigations are per vault: tighten policies (allow lists,
   limits, timelocks), cancel risky proposals, and move funds to a new vault on a fixed factory if needed.
3. Deploy a fixed factory through the full release process (tests, audit of the fix, key ceremony) and
   publish migration guidance in the apps.

**Compromised app, extension or build**
1. Take down the hosting or unpublish the extension/app version; revoke the leaked credential
   (hosting, store, signing certificate, CI secret).
2. Rebuild from the last good tag; bump the version; republish.
3. Tell users to verify the domain and the extension ID, and to review any signature they made in the window.

**Phishing copy of the app**
1. Report to the hosting provider, registrar and wallet vendors' blocklists.
2. Remind users that the apps show every call and the unknown-call warning, and never ask for seed phrases.

**Monitoring or indexer outage**
1. The apps read the chain directly; the indexer is a cache. Restart the service; it resumes from its
   cursor and re-checks recent blocks for reorganisations.
2. After a long outage the monitor records old alerts without sending them
   (`MAX_DELIVERY_AGE_SECONDS`); review them in the API.

## After the incident

- Timeline, root cause, what worked and what did not, follow-up actions with owners and dates.
- Add a regression test or a conformance vector for any code defect.
- Publish a post-mortem when users were affected.
