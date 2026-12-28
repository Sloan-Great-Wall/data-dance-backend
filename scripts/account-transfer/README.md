# DDC account operations

Operator CLI for two existing, verified DDC accounts. Run from the backend root on a trusted operator host. Generic CLI commands have no HTTP binding. A separate opt-in recovery worker handles signed cases or [single-admin company recovery](company.md). Deploy session guards before using identity reassignment. A login conflict alone never authorizes a transfer.

## Business transfers

| Data | `merge` | `replace` |
|---|---|---|
| Points | Combine supported non-conflicting credits and reconcile both ledgers | Archive destination task credits and use the source ledger |
| Daily events and badges | Deduplicate by UTC day and type, or badge ID | Keep the source set |
| Tasks and awards | Union claim history, retain invalid states and enforce caps | Keep source progress plus destination claim and invalidation guards |
| Connect | Retain records and remove redundant empty templates | Archive destination records and templates |
| Invitations | Move edges to the target, keeping its referral code | Same, requiring an empty destination graph |

Recompute user-scoped social hashes. Reject conflicting records, ambiguous rewards, multiple parents, cycles, unresolved grants, active operations, protected roles, financial records, outstanding privacy matters, unsupported ledgers and unsafe schema dependencies. Review refusals individually. Never bypass them by deleting rows. Source and destination points must each agree with the ledger before transfer. The source ends at zero with its referral code retired and login disabled.

Both account IDs, mailboxes, Web3Auth identities, addresses, authentication records, settings, consent and profile data remain attached to their original owners. The target keeps its existing login provider. The CLI does not transfer funds, revoke tokens, migrate partner databases, grant consent or validate chain balances. Verify those conditions independently. A partner keyed by the old subject needs its own reconciliation and rollback plan.

## Identity reassignment

Use `mode: "reassign"` only for a verified account recovery. Source A is the original account to **retain**. Target B supplies the replacement mailbox, Web3Auth provider pair and its verified wallet. B becomes disabled with a reserved invalid mailbox, no active wallet or provider and its original business records intact for review. The original A wallet and its assets remain separate. This operation gives no access to that wallet.

1. For company recovery follow the [operator runbook](company.md). For wallet-signed cases confirm recovery of A through an approved independent channel. Confirm control of B's exact social identity, its mailbox and its wallet with a fresh signed challenge. Confirm the user accepts the different wallet, disposition of B's records and old-wallet implications. A matching email, a login conflict or an operator's direction cannot substitute for ownership proof. Check partner matching by issuer and subject, active partner sessions, current and historical assets, pending activity and alternate credentials.
2. Apply the additive identity revision migration, regenerate Prisma and deploy every issuing and checking service including separate OTP, Web3Auth, consent, Developer and API workers. Verify stale and current sessions at each ingress. Freeze both accounts, drain queued jobs and in-flight logins, and clear outstanding authorization grants. Keep the recovery point and restricted operator journal available. If an existing journal accepts only business transfers, review its original constraint and apply [the operator upgrade](upgrade-identity.sql) with the journal owner.
3. The generic CLI cannot apply identity reassignment outside the disposable regression database. The designated operator can initiate only the fixed, verified pair. Only a fresh destination confirmation can commit the reviewed case. A normal deployment does not publish the recovery worker.
4. Retain the sealed preimage for rollback. Any changes to the protected records or reuse of an original login require separate review. Previously invalidated sessions must stay invalid.


## Operating procedure

1. Check the exact signed revision, database host and role. Require a database recovery point. Use a dedicated operator role and restrict the `ddc_account_ops` schema to operators. First approved write creates it and a private journal in the same transaction. Treat snapshots as sensitive customer data, include them in backup/retention controls and verify no API roles inherit access. Keep parameters out of database logs. Do not use a public machine, browser or shell arguments for personal data.
2. Verify ownership or approved recovery of the source and independent control of the target. Verify the working target login, wallet and historical addresses, asset review, consent, third-party dependencies and session expiry. Drain writes for both accounts, including queued jobs and partner traffic, through acceptance. Review references are attestations recorded for audit. The CLI cannot itself prove ownership or impose an external write freeze.
3. Inject `DATABASE_URL` privately. Explicitly set `NODE_ENV` and request `environment` to the same value (`test` or `production`). Set `DDC_TRANSFER_DATABASE` to the verified PostgreSQL database name. Leave `DEBUG` and `DDC_TRANSFER_WRITE` unset for reads. Use private stdin, one object per invocation. Examples below are synthetic.
4. Run `node scripts/account-transfer plan` with this shape. Read-only, including on a fresh database.

```json
{
  "environment":"test",
  "batch":"55555555-5555-4555-8555-555555555555",
  "source":"11111111-1111-4111-8111-111111111111",
  "target":"22222222-2222-4222-8222-222222222222",
  "sourceEmail":"old@example.invalid",
  "targetEmail":"new@example.invalid",
  "mode":"merge"
}
```

Use a fresh lowercase UUIDv4 batch for each new decision. Review the expected balance, archived credits, destination row counts, affected referrals and rekeyed data. A plan is a change detector valid for up to 15 minutes. It grants no permissions.

5. Only after approval, arm the single write process with `DDC_TRANSFER_WRITE` equal to the verified environment. Run **`node scripts/account-transfer apply`** once. Send the original request plus the returned `plan` and `validUntil`, `keepSourceDisabled: true` and a `review` object. Replacement also requires `archiveTarget: true`. Use actual ticket references in place of every example below. Never include secrets or personal data in review fields.

```json
{
  "operator":"operator-ref",
  "ticket":"case-ref",
  "sourceProof":"source-review-ref",
  "targetProof":"target-review-ref",
  "assetReview":"asset-ref",
  "consent":"consent-ref",
  "partnerReview":"partner-ref",
  "writeFreeze":"maintenance-ref"
}
```

The transaction locks the accounts, scoped rows and invitation writer, rechecks the plan, stores and verifies the before-image, moves data and checks the post-image. A failure aborts the transaction. A repeated committed request returns its receipt. One open transfer per account is permitted. Keep the receipt private. On lost response or concurrent conflict, query **`node scripts/account-transfer status`** with only `environment` and `batch`. Check `summary.actual`, `summary.after`, ownership, target login provider and partner readiness before releasing writes. A receipt describes the commit, not subsequent account activity.

6. To reverse an approved transfer, drain writes again. Run **`node scripts/account-transfer rollback`** with the same environment, batch, plan and result hashes from the applied receipt, `keepSourceDisabled: true` and a fresh review object. It verifies the post-image and backup checksum, restores the original rows and balances, and checks the restored image. A repeat returns the rollback receipt. An automatic rollback of changed data is refused. Preserve both states and reconcile new activity separately. Never force a stale restore.
7. The old DDC login remains disabled after business rollback to prevent old sessions becoming valid. Re-enablement is a separate security decision after ownership recovery and session invalidation. Coordinate partner reversal separately.

## Rehearsal

Use project dependencies and a local PostgreSQL installation. From the repository root run

```sh
PG_BIN=/absolute/path/to/postgresql/bin test/account-transfer/run.sh node test/account-transfer/exercise.cjs
```

The harness initializes a disposable socket-only cluster, verifies isolation before schema creation and removes its own temporary directory. It exercises both modes, concurrent execution, the existing claim service and crawler hash implementation, stale plans, protected grants, partial failure in both directions, journal integrity, drift and idempotent rollback. No external identity, real mailbox, chain transaction or partner call is needed.

### Retired mailbox regression

Run each scenario in a separate disposable PostgreSQL cluster with PG_BIN set.

```sh
bash test/account-transfer/run.sh node test/account-transfer/reassign.cjs otp-first
bash test/account-transfer/run.sh node test/account-transfer/reassign.cjs google-first
```

The new registration must have a distinct subject and no inherited tasks or points. These tests use in-memory mail and a synthetic verified identity at the resolver boundary. A verified original provider can still present its original wallet. Retiring the DDC login does not rotate that wallet. Refuse reversal with RETIRED_IDENTITY_REUSED if a third account now holds a saved email, provider pair or wallet. Keep all three accounts intact for review.


## Wallet-signed recovery worker (DDC_RECOVERY_MODE unset)

The isolated HTTP worker in `src/recoveryServer.js` is separate from the API, login service and Admin UI. It is disabled by default. It cannot create cases, issue credentials, sign for either wallet, initiate transfers by mailbox, or roll back a transfer. The Admin UI can start a reviewed case only. It cannot finalize it.

For a wallet-signed case, an independent review service must already hold the recovery evidence, obtain informed signatures from both existing wallet owners on the exact case and plan, and attest the immutable document. A case also requires the existing operator review, session roll-out, write drain, assets and partner checks. No review private key belongs in this worker. Only the independent reviewer may provision or revoke a case. The worker needs a dedicated database role with no permission to insert cases or modify their documents, signatures or revocation status. The ordinary API may not access the operator schema. Do not route any real case through a shared operator login. A missing original signature requires a separate recovery process. A login at the destination cannot replace it.

### Manual recovery simulation

The manual review fixture is confined to a disposable PostgreSQL test cluster. It exercises the fixed mailbox pair in Members, a fresh destination email login, confirmation, revocation of existing sessions and rollback. The operator cannot edit the account pair or submit proof in the UI.

No live manual review issuer is configured or supported. Production rejects this fixture before looking up either account. Wallet-signed cases retain their existing ownership checks. Neither path transfers on-chain assets.

Release checks verify fixture isolation and run the manual and wallet-signed cases separately. These checks do not involve real users, mail delivery or partner systems.

### Confirmation flow

Only the pinned case can be reviewed. The operator must sign in after approval. The destination user must request a new email code after initiation and then sign in. Existing sessions cannot confirm the case. Sessions and the destination confirmation have a five-minute freshness limit. Approval expires within fifteen minutes. Requests use bearer authentication on the same trusted origin. Exclude request and response payloads and credentials from logs. Reject untrusted origins and apply request limits at the private ingress.

| Endpoint | Caller | Purpose |
| --- | --- | --- |
| GET /api/recovery/review | Designated operator | Inspect the approved change and initiation state |
| POST /api/recovery/initiate | Designated operator | Start the case without moving data |
| GET /api/recovery/pending | New destination email session | Inspect the masked source and the intended destination |
| POST /api/recovery/confirm | Same destination account | Confirm, apply, revoke both sessions and consume the case in one transaction |

The console and Wallet panels are off by default. Old pending cases cannot be upgraded into accepted cases. Discard expired approvals and start a fresh review.

Writes accept only the case identifier, document digest and explicit acceptance. No account selectors, credentials or proof references are accepted in request bodies. A conflict or expired grant requires rechecking the case. For a lost response, check the private receipt rather than initiating a new change. Rollback stays outside HTTP and cannot reactivate old sessions.

Run `test/account-transfer/execute-http.cjs` with the disposable PostgreSQL harness. Its temporary signers, in-memory mail and synthetic users are not operational evidence. No public registration, production signing or change of environment permissions is included.
