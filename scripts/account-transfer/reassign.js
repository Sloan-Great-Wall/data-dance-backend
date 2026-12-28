'use strict';

const { accounts, check, hash, balances, fingerprint } = require('./policy');
const { digest, init, tables, scope } = require('./snapshot');

// source keeps its UUID, target donates only its independently verified login.
// Keep the preimage inside the operator database. Never put it in a receipt.
const fields = [
  'email',
  'web3authVerifier',
  'web3authVerifierId',
  'web3authLinkedAt',
  'walletAddress',
  'chainId',
];
const image = `(SELECT jsonb_object_agg(id,to_jsonb(i)) FROM
  (SELECT id,${fields.map((k) => '"' + k + '"').join(',')} FROM public."User" WHERE id IN ($1,$2)) i)`;
const journal = 'ddc_account_ops.transfers';

async function inspect(tx, pair, users) {
  const state = await fingerprint(tx, pair, users);
  const [row] = await tx.$queryRawUnsafe(
    `SELECT
    ${digest(image)} AS identity,
    ${digest(`(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM
          (SELECT id, "referralCode", "legacyReferralCode", "totalPoints", name, avatar, "createdAt" FROM public."User" WHERE id IN ($1,$2)) x)`)} AS profile,
    ${digest(
      `jsonb_build_array(${tables
        .map(
          (name) =>
            `(SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM public."${name}" b WHERE ${scope(name)})`
        )
        .join(',')})`
    )} AS business,
    ${digest(
      `(SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id) FROM public."User" u WHERE id IN ($1,$2))`
    )} AS users,
    ${digest(
      `(SELECT jsonb_agg(to_jsonb(r) ORDER BY "userId") FROM public."Web3AuthNetworkRebind" r WHERE "userId" IN ($1,$2))`
    )} AS history,
    ${digest(
      `(SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM public."Point" p WHERE "sourceId" IN ($1,$2) AND source LIKE 'REFERRAL%')`
    )} AS rewards,
    NOT EXISTS(SELECT 1 FROM public."User" WHERE id IN ($1,$2) AND
      (password IS NOT NULL OR xid IS NOT NULL OR "xAccessToken" IS NOT NULL OR "xRefreshToken" IS NOT NULL
      OR "authType"<>'web3auth')) AS eligible`,
    ...pair
  );
  check(row.eligible, 'UNSUPPORTED_IDENTITY');
  return {
    business: row.business,
    profile: row.profile,
    identity: row.identity,
    hash: hash([state.hash, row]),
    rewards: row.rewards,
    history: row.history,
  };
}

async function applyBundle(tx, batch, pair, restore) {
  // Release unique constraints inside the transaction only. On reversal do not
  // restore any old credential revision, ticket, or grant.
  check(
    (await tx.$executeRawUnsafe(
      `UPDATE public."User" SET
    email=concat('retired-',id,'-', $3::text,'@account.invalid'),
    "disabledAt"=now(), "web3authVerifier"=NULL,"web3authVerifierId"=NULL,
    "web3authLinkedAt"=NULL,"walletAddress"=NULL,"chainId"=NULL,
    "sessionRevision"="sessionRevision"+1, "identityChangedAt"=clock_timestamp(), "updatedAt"=now()
    WHERE id IN ($1,$2)`,
      ...pair,
      batch
    )) === 2,
    'PAIR_CHANGED'
  );
  for (const [id, origin] of restore ? pair.map((id) => [id, id]) : [[pair[0], pair[1]]]) {
    check(
      (await tx.$executeRawUnsafe(
        `UPDATE public."User" u SET
      ${fields.map((k) => '"' + k + '"=s."' + k + '"').join(',')}, "disabledAt"=NULL
      FROM ${journal} j CROSS JOIN LATERAL jsonb_populate_record(NULL::public."User",j.backup->$2::text) s
      WHERE j.batch=$3::uuid AND u.id=$1 AND s.id=$2 AND j.mode='reassign'`,
        id,
        origin,
        batch
      )) === 1,
      'INVALID_BACKUP'
    );
  }
  // A consumed SSO ticket still backs a consent session until its JWT expires.
  await tx.ssoTicket.updateMany({
    where: { userId: { in: pair }, walletOpenHash: { not: null } },
    data: { walletOpenHash: null, walletOpenBrowserHash: null, walletOpenAuthorizationId: null },
  });
}

module.exports = async function reassign(tx, cmd, r, pair, users, receipt) {
  const restore = cmd === 'rollback';
  const current = await inspect(tx, pair, users);
  if (cmd !== 'plan') {
    const confirmed = cmd === 'apply' && r.review?.flow === 'company-session-consent-v1' &&
      r.review.ownerConfirmedAt && r.review.approvedAt && r.review.destinationOtpAt;
    check(confirmed || (r.review?.walletProof && r.review?.sessionRollout), 'IDENTITY_REVIEW_REQUIRED');
  }
  const totals = await balances(tx, pair);
  const summary = { retainedPoints: totals[0], quarantinedPoints: totals[1] };
  if (restore) {
    check(users[1].disabled && !users[0].disabled && receipt.result === current.hash, 'DATA_CHANGED');
    const [saved] = await tx.$queryRawUnsafe(
      `SELECT ${digest('backup')} AS digest, checksum FROM ${journal} WHERE batch=$1::uuid FOR UPDATE`,
      r.batch
    );
    check(
      saved.digest === saved.checksum && saved.digest === receipt.summary.beforeIdentity,
      'INVALID_BACKUP'
    );
    // A fresh registration is a third account. Never reclaim it on a two-account rollback.
    const [collision] = await tx.$queryRawUnsafe(
      `SELECT EXISTS (
         SELECT 1 FROM ${journal} j
         CROSS JOIN LATERAL jsonb_each(j.backup) original
         JOIN public."User" u ON (
           lower(trim(u.email)) = lower(trim(original.value->>'email'))
           OR lower(u."walletAddress") = lower(original.value->>'walletAddress')
           OR (u."web3authVerifier" = original.value->>'web3authVerifier'
               AND u."web3authVerifierId" = original.value->>'web3authVerifierId')
         )
         WHERE j.batch=$1::uuid AND u.id NOT IN ($2,$3)
       ) AS taken`,
      r.batch,
      ...pair
    );
    check(!collision.taken, 'RETIRED_IDENTITY_REUSED');
  } else {
    check(!users.some((u) => u.disabled), 'ACCOUNT_DISABLED');
    check(
      [r.sourceEmail, r.targetEmail].every(
        (e, i) => typeof e === 'string' && e.includes('@') && e.trim().toLowerCase() === users[i].email
      ),
      'EMAIL_MISMATCH'
    );
    const [pairCheck] = await tx.$queryRawUnsafe(
      `SELECT count(DISTINCT lower("walletAddress"))=2
      AND count(NULLIF("web3authVerifier",''))=2 AND count(NULLIF("web3authVerifierId",''))=2
      AND bool_and("walletAddress" ~* '^0x[0-9a-f]{40}$') AND count("web3authLinkedAt")=2 AS ok
      FROM public."User" WHERE id IN ($1,$2)`,
      ...pair
    );
    check(pairCheck.ok, 'UNVERIFIED_BINDING');
    const now = Date.now(),
      validUntil = r.validUntil ?? now + 900000;
    check(Number.isSafeInteger(validUntil) && validUntil > now && validUntil <= now + 900000, 'PLAN_EXPIRED');
    const plan = hash([
      'identity-1',
      process.env.DDC_TRANSFER_DATABASE,
      r.environment,
      r.batch,
      pair,
      current.hash,
      validUntil,
    ]);
    if (cmd === 'plan') return { state: 'preview', batch: r.batch, mode: r.mode, plan, validUntil, summary };
    check(plan === r.plan, 'STALE_PLAN');
    const [journalState] = await tx.$queryRawUnsafe(
      "SELECT to_regclass('ddc_account_ops.transfers') IS NOT NULL AS present"
    );
    if (!journalState.present) await init(tx);
    // Older operator journals only allowed the two business-transfer modes.
    const [schema] = await tx.$queryRawUnsafe(`SELECT pg_get_constraintdef(oid) AS spec
      FROM pg_constraint WHERE conrelid='ddc_account_ops.transfers'::regclass
      AND conname='transfers_mode_check'`);
    check(schema?.spec.includes("'reassign'"), 'OPERATOR_JOURNAL_UPGRADE_REQUIRED');
    check(
      (await tx.$executeRawUnsafe(
        `INSERT INTO ${journal}
      (src,dst,batch,mode,plan,review,summary,backup,checksum)
      SELECT $1,$2,$3::uuid,'reassign',$4,$5::jsonb,$6::jsonb,${image},$7`,
        ...pair,
        r.batch,
        plan,
        JSON.stringify(r.review),
        JSON.stringify({ ...summary, beforeIdentity: current.identity }),
        current.identity
      )) === 1,
      'BACKUP_MISMATCH'
    );
  }
  await applyBundle(tx, r.batch, pair, restore);
  const afterUsers = await accounts(tx, pair, false);
  const after = await inspect(tx, pair, afterUsers);
  check(
    after.profile === current.profile &&
      after.business === current.business &&
      after.history === current.history &&
      after.rewards === current.rewards &&
      afterUsers.every((u, i) => u.balance === users[i].balance && u.disabled === (!restore && i === 1)),
    'DATA_CHANGED'
  );
  if (restore) {
    check(after.identity === receipt.summary.beforeIdentity, 'ROLLBACK_MISMATCH');
    check(
      (await tx.$executeRawUnsafe(
        `UPDATE ${journal} SET restored=now(),restore_review=$2::jsonb,restored_hash=$3
      WHERE batch=$1::uuid AND restored IS NULL`,
        r.batch,
        JSON.stringify(r.review),
        after.hash
      )) === 1,
      'ROLLBACK_CONFLICT'
    );
  } else {
    check(
      afterUsers[0].binding !== users[0].binding && afterUsers[0].email === users[1].email,
      'IDENTITY_MISMATCH'
    );
    check(
      (await tx.$executeRawUnsafe(
        `UPDATE ${journal} SET result=$2 WHERE batch=$1::uuid`,
        r.batch,
        after.hash
      )) === 1,
      'MISSING_RECEIPT'
    );
  }
};
