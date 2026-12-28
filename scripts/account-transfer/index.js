'use strict';

const fs = require('node:fs');
const explicitUrl = process.env.DATABASE_URL;
const snapshot = require('./snapshot');
const move = require('./move');
const {
  check,
  Refusal,
  hash,
  accounts,
  constraints,
  fingerprint,
  referralGuard,
  balances,
  claims,
  crawlerPlan,
} = require('./policy');

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuid = (v) => typeof v === 'string' && uuidPattern.test(v);
const digest = /^[0-9a-f]{64}$/;
const minutes = 15;
function validate(cmd, r) {
  check(['plan', 'apply', 'status', 'rollback'].includes(cmd) && r && uuid(r.batch), 'INVALID_REQUEST');
  check(
    ['production', 'test'].includes(r.environment) &&
      process.env.NODE_ENV === r.environment &&
      explicitUrl &&
      process.env.DDC_TRANSFER_DATABASE &&
      !process.env.DEBUG,
    'ENVIRONMENT_MISMATCH'
  );
  if (cmd === 'plan' || cmd === 'apply') {
    check(
      uuid(r.source) && uuid(r.target) && r.source !== r.target && ['replace', 'merge', 'reassign'].includes(r.mode),
      'INVALID_PAIR_OR_MODE'
    );
  }
  if (cmd === 'apply' || cmd === 'rollback') {
    check(process.env.DDC_TRANSFER_WRITE === r.environment && digest.test(r.plan), 'WRITE_NOT_ARMED');
    // References only. Never log an email, proof document, credential or arbitrary operator notes.
    const keys = [
      'ticket',
      'operator',
      'sourceProof',
      'targetProof',
      'consent',
      'partnerReview',
      'assetReview',
      'writeFreeze',
    ];
    if (r.mode === 'reassign') keys.push('walletProof', 'sessionRollout');
    const review = r.review;
    check(
      review &&
        Object.keys(review).length === keys.length &&
        keys.every(
          (k) => typeof review[k] === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/.test(review[k])
        ) &&
        review.sourceProof !== review.targetProof &&
        (r.mode === 'reassign' ? r.keepTargetDisabled === true && r.confirmWalletReplacement === true :
          r.keepSourceDisabled === true),
      'REVIEW_REQUIRED'
    );
    if (cmd === 'apply') check(Number.isSafeInteger(r.validUntil), 'MISSING_EXPIRY');
    if (cmd === 'apply' && r.mode === 'replace') check(r.archiveTarget === true, 'REPLACE_NOT_CONFIRMED');
    if (cmd === 'rollback') check(digest.test(r.result), 'MISSING_POST_IMAGE');
  }
}

async function receipt(tx, batch) {
  const [row] = await tx.$queryRawUnsafe(
    `SELECT src,dst,batch,mode,plan,summary,result,applied,restored
    FROM ddc_account_ops.transfers WHERE batch=$1::uuid`,
    batch
  );
  return row;
}
function publicReceipt(row) {
  const { src, dst, ...safe } = row;
  return { ...safe, state: row.restored ? 'rolled_back' : 'applied', sourceQuarantined: row.mode !== 'reassign',
    ...(row.mode === 'reassign' ? {targetQuarantined: !row.restored} : {}) };
}

async function prepare(tx, r, pair, users) {
  check(!users.some((u) => u.disabled), 'ACCOUNT_DISABLED');
  check(
    [r.sourceEmail, r.targetEmail].every(
      (e, i) => typeof e === 'string' && e.includes('@') && e.trim().toLowerCase() === users[i].email
    ),
    'EMAIL_MISMATCH'
  );
  const replace = r.mode === 'replace';
  await referralGuard(tx, pair, replace);
  await claims(tx, pair, replace);
  const before = await fingerprint(tx, pair, users);
  const updates = await crawlerPlan(tx, pair, replace);
  const [sourcePoints, targetPoints] = await balances(tx, pair);
  const [counts] = await tx.$queryRawUnsafe(
    'SELECT ' +
      snapshot.tables
        .map(
          (n) =>
            `(SELECT count(*)::int FROM public."${n}" WHERE ` +
            (n === 'Referral' ? '$1 IN ("inviterId","inviteeId")' : '"userId"=$1') +
            `) AS "${n}"`
        )
        .join(','),
    pair[1]
  );
  const expected = replace ? sourcePoints : Number((sourcePoints + targetPoints).toFixed(8));
  const summary = {
    sourcePoints,
    targetPoints,
    expected,
    combined: before.counts,
    targetBefore: counts,
    rekeyed: updates.length,
    archivedTargetPoints: replace ? targetPoints : 0,
  };
  const issued = Date.now();
  const validUntil = r.validUntil ?? issued + minutes * 60000;
  check(
    Number.isSafeInteger(validUntil) && validUntil >= issued && validUntil <= issued + minutes * 60000,
    'PLAN_EXPIRED'
  );
  const plan = hash([
    'ddc-transfer-1',
    process.env.DDC_TRANSFER_DATABASE,
    r.environment,
    r.batch,
    r.mode,
    pair,
    before.hash,
    summary,
    updates,
    validUntil,
  ]);
  return { plan, validUntil, summary, before, updates };
}

async function run(tx, cmd, r) {
  const writing = ['apply', 'rollback'].includes(cmd);
  const exec = (sql) => tx.$executeRawUnsafe(sql);

  await exec("SET LOCAL lock_timeout='2s'");
  await exec("SET LOCAL statement_timeout='8s'");
  await exec("SET LOCAL TIME ZONE 'UTC'");
  await exec('SET LOCAL search_path=pg_catalog,public');
  const [db] = await tx.$queryRawUnsafe('SELECT current_database() AS db');
  check(db.db === process.env.DDC_TRANSFER_DATABASE, 'WRONG_DATABASE');
  if (writing) await exec("SELECT pg_advisory_xact_lock(hashtext('ddc:referral-late-bind'))");
  const [journal] = await tx.$queryRawUnsafe(
    "SELECT to_regclass('ddc_account_ops.transfers') IS NOT NULL AS present"
  );
  const row = journal.present ? await receipt(tx, r.batch) : null;
  if (cmd === 'status') return row ? publicReceipt(row) : { state: 'absent' };
  if (cmd === 'rollback') {
    check(row && row.result === r.result && row.plan === r.plan, 'RECEIPT_MISMATCH');
    check((row.mode === 'reassign') === (r.mode === 'reassign'), 'MODE_MISMATCH');
    if (row.restored) return publicReceipt(row);
  } else if (row) {
    check(
      cmd === 'apply' &&
        row.src === r.source &&
        row.dst === r.target &&
        row.mode === r.mode &&
        row.plan === r.plan &&
        !row.restored,
      'BATCH_CONFLICT'
    );
    return publicReceipt(row);
  }

  const pair = row ? [row.src, row.dst] : [r.source, r.target];
  const users = await accounts(tx, pair, writing);
  if (journal.present) {
    const conflicts = await tx.$queryRawUnsafe(
      `SELECT 1 FROM ddc_account_ops.transfers
      WHERE batch<>$3::uuid AND restored IS NULL AND (src IN ($1,$2) OR dst IN ($1,$2)) LIMIT 1`,
      ...pair,
      r.batch
    );
    check(!conflicts.length, 'OPEN_TRANSFER');
  }
  if (writing) {
    for (const name of snapshot.tables) {
      await tx.$queryRawUnsafe(
        `SELECT id FROM public."${name}" WHERE ${snapshot.scope(name)} ORDER BY id FOR UPDATE`,
        ...pair
      );
    }
  }
  if (r.mode === 'reassign') {
    await constraints(tx, pair, { identityOnly: true });
    const preview = await require('./reassign')(tx, cmd, r, pair, users, row);
    return preview || publicReceipt(await receipt(tx, r.batch));
  }
  await constraints(tx, pair);
  if (cmd === 'rollback') {
    check(
      users[0].disabled && !users[1].disabled && (await fingerprint(tx, pair, users)).hash === row.result,
      'DATA_CHANGED'
    );
    await snapshot.restore(tx, pair, r.batch, check);
    await balances(tx, pair);
    await referralGuard(tx, pair, false);
    const restored = await accounts(tx, pair, false);
    check(
      restored.every((u, i) => u.binding === users[i].binding && u.disabled === users[i].disabled),
      'IDENTITY_CHANGED'
    );
    const after = await fingerprint(tx, pair, restored);
    check(
      (await tx.$executeRawUnsafe(
        `UPDATE ddc_account_ops.transfers SET restored=now(),
      restore_review=$2::jsonb,restored_hash=$3 WHERE batch=$1::uuid AND restored IS NULL`,
        r.batch,
        JSON.stringify(r.review),
        after.hash
      )) === 1,
      'ROLLBACK_CONFLICT'
    );
  } else {
    const { plan, validUntil, summary, before, updates } = await prepare(tx, r, pair, users);
    if (cmd === 'plan') return { state: 'preview', batch: r.batch, mode: r.mode, plan, validUntil, summary };
    check(plan === r.plan, 'STALE_PLAN');
    if (!journal.present) await snapshot.init(tx);
    check((await snapshot.save(tx, r, summary, before.fingerprint)) === 1, 'BACKUP_MISMATCH');
    const after = await move(tx, pair, r.mode === 'replace', updates, r.batch, summary.expected);
    check(
      after[0].disabled && !after[1].disabled && after.every((u, i) => u.binding === users[i].binding),
      'IDENTITY_CHANGED'
    );
    const result = await fingerprint(tx, pair, after);
    for (const name of ['Point', 'CrawlerData', 'Referral']) {
      const removed = r.mode === 'replace' ? summary.targetBefore[name] : 0;
      check(result.counts[name] === before.counts[name] - removed, 'UNEXPECTED_ROW_LOSS');
    }
    const verified = { actual: after[1].balance, after: result.counts };
    check(
      (await tx.$executeRawUnsafe(
        'UPDATE ddc_account_ops.transfers SET result=$2, summary=summary || $3::jsonb WHERE batch=$1::uuid',
        r.batch,
        result.hash,
        JSON.stringify(verified)
      )) === 1,
      'MISSING_RECEIPT'
    );
  }
  return publicReceipt(await receipt(tx, r.batch));
}

async function main() {
  const cmd = process.argv[2];
  const raw = fs.readFileSync(0, 'utf8');
  check(raw.length < 8192, 'INPUT_TOO_LARGE');
  const r = JSON.parse(raw);
  validate(cmd, r);
  const { PrismaClient } = require('@prisma/client');
  const db = new PrismaClient({ datasources: { db: { url: explicitUrl } }, log: [] });
  try {
    const result = await db.$transaction(async (tx) => {
      if (cmd === 'plan' || cmd === 'status') await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      // A CLI invocation has no destination consent or verified recovery case.
      // Direct identity writes are confined to the disposable regression cluster.
      if (cmd === 'apply' && r.mode === 'reassign') {
        check(r.environment === 'test' && process.env.DDC_TRANSFER_DATABASE === 'ddc_transfer_test'
          && process.env.PGHOST?.startsWith('/'), 'RECOVERY_CONFIRMATION_REQUIRED');
        const [cluster] = await tx.$queryRaw`SELECT current_database()='ddc_transfer_test'
          AND current_user='ddc_fixture' AND inet_server_addr() IS NULL
          AND current_setting('listen_addresses')=''
          AND current_setting('unix_socket_directories')=${process.env.PGHOST} AS fixture`;
        check(cluster?.fixture, 'RECOVERY_CONFIRMATION_REQUIRED');
      }
      return run(tx, cmd, r);
    }, {
      isolationLevel: 'Serializable',
      timeout: 30000,
    });
    console.log(JSON.stringify(result));
  } finally {
    await db.$disconnect();
  }
}
// HTTP callers have no access to the generic CLI or the rollback command.
// Preview inside the same transaction that records the operator's decision.
exports.previewIdentity = async (tx, request) => {
  check(request.mode === 'reassign', 'MODE_MISMATCH');
  validate('plan', request);
  return run(tx, 'plan', request);
};
// The operator decision and both authenticated user actions are the audit
// record. Never invent external evidence references or accept them over HTTP.
exports.applyApprovedRecovery = async (tx, request, approvalDigest, claims) => {
  validate('plan', request);
  check(request.mode === 'reassign' && digest.test(request.plan) &&
    process.env.DDC_TRANSFER_WRITE === request.environment &&
    process.env.DDC_RECOVERY_WORKER === 'true' && process.env.DDC_RECOVERY_MODE === 'company' &&
    process.env.OPS_ADMIN_USERNAME === 'datadance-ops' && claims.id === request.target &&
    claims.amr === 'email_otp' && claims.ver === 2 && Number.isSafeInteger(claims.otpStartedAt),
    'RECOVERY_CONFIRMATION_REQUIRED');
  const [audit] = await tx.$queryRaw`SELECT document,approved_by,initiated_at,owner_confirmed_at
    FROM ddc_account_ops.company_cases WHERE batch=${request.batch}::uuid
      AND approved_by='datadance-ops' AND admin_login_at IS NOT NULL
      AND initiated_digest=${approvalDigest} AND owner_digest=${approvalDigest}
      AND owner_login_at < initiated_at AND initiated_at <= owner_confirmed_at
      AND owner_confirmed_at < ${new Date(claims.otpStartedAt)}
      AND expires_at>clock_timestamp() AND revoked_at IS NULL AND executed_at IS NULL FOR UPDATE`;
  const doc = audit && JSON.parse(audit.document);
  check(doc && doc.version === 'company-session-consent-v1' &&
    hash(doc) === approvalDigest && hash(doc.request) === hash(request), 'INVALID_APPROVAL');
  const review = { flow:doc.version, operator:audit.approved_by, digest:approvalDigest,
    approvedAt:audit.initiated_at, ownerConfirmedAt:audit.owner_confirmed_at,
    destinationOtpAt:new Date(claims.otpStartedAt) };
  return run(tx, 'apply', { ...request, review });
};
exports.applyConsentedIdentity = async (tx, request) => {
  check(request.mode === 'reassign', 'MODE_MISMATCH');
  validate('apply', request);
  return run(tx, 'apply', request);
};

if (require.main === module) main().catch((e) => {
  const error =
    e instanceof Refusal ? e.message : e instanceof SyntaxError ? 'INVALID_JSON' : 'DATABASE_ERROR';
  const code = e.meta?.code || e.code;
  console.error(JSON.stringify({ error, code: /^[A-Z0-9]{5}$/.test(code) ? code : undefined }));
  process.exitCode = 1;
});
