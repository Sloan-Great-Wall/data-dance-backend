'use strict';

const { randomUUID } = require('node:crypto');
const { check, hash } = require('../../scripts/account-transfer/policy');
const { previewIdentity, applyConsentedIdentity } = require('../../scripts/account-transfer');
const { normalizeEmail, isMailbox } = require('../utils/emailMask');
const { APP_REVIEW_EMAIL, eligibleUser } = require('./emailOtpLogin');
const { matchesRevision } = require('../utils/sessionRevision');

const operator = 'datadance-ops';
const version = 'company-review-v1';
const lifetime = 15 * 60 * 1000;
const required = [
  'current',
  'replacement',
  'ticket',
  'ownershipVerified',
  'holderConsented',
  'bindingsReviewed',
  'dependenciesCleared',
];

function validReview(body) {
  return (
    body &&
    Object.keys(body).length === required.length &&
    required.slice(3).every((k) => body[k] === true) &&
    typeof body.ticket === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(body.ticket) &&
    [body.current, body.replacement].every(
      (email) =>
        typeof email === 'string' &&
        isMailbox(email) &&
        !/[\x00-\x1f\x7f]/.test(email) &&
        normalizeEmail(email) !== APP_REVIEW_EMAIL
    ) &&
    normalizeEmail(body.current) !== normalizeEmail(body.replacement)
  );
}

async function prepare(tx, body) {
  const sourceEmail = normalizeEmail(body.current);
  const targetEmail = normalizeEmail(body.replacement);
  const users = await tx.$queryRaw`SELECT id, email, "disabledAt", "web3authVerifier"
    FROM public."User" WHERE lower(email) IN (${sourceEmail}, ${targetEmail}) LIMIT 3`;
  const find = (email) => users.find((u) => normalizeEmail(u.email) === email);
  const a = find(sourceEmail),
    b = find(targetEmail);
  check(users.length === 2 && a && b && eligibleUser(b), 'INVALID_PAIR');
  const issued = Date.now();
  const request = {
    batch: randomUUID(),
    environment: process.env.NODE_ENV,
    mode: 'reassign',
    source: a.id,
    target: b.id,
    sourceEmail,
    targetEmail,
    validUntil: issued + lifetime,
  };
  const { plan } = await previewIdentity(tx, request);
  const review = Object.fromEntries(required.slice(2).map((key) => [key, body[key]]));
  const document = JSON.stringify({
    version,
    operator,
    review,
    issued,
    request: { ...request, plan },
  });
  await tx.$executeRaw`UPDATE ddc_account_ops.company_cases SET revoked_at=clock_timestamp()
    WHERE expires_at<=clock_timestamp() AND revoked_at IS NULL AND executed_at IS NULL`;
  await tx.$executeRaw`INSERT INTO ddc_account_ops.company_cases(batch,document,expires_at)
    VALUES (${request.batch}::uuid,${document},${new Date(request.validUntil)})`;
}

async function processCase(tx, action, body, claims) {
  const admin = action !== 'pending' && action !== 'confirm';
  const [database] = await tx.$queryRaw`SELECT current_database() AS name`;
  check(database.name === process.env.DDC_TRANSFER_DATABASE, 'WRONG_DATABASE');
  if (action === 'prepare') await prepare(tx, body);
  const [row] = await tx.$queryRaw`SELECT * FROM ddc_account_ops.company_cases
    WHERE revoked_at IS NULL AND executed_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`;
  check(row, 'NO_CASE');
  const doc = JSON.parse(row.document);
  const { request: r, issued } = doc;
  check(
    validReview({ ...doc.review, current: r.sourceEmail, replacement: r.targetEmail }),
    'INVALID_REVIEW'
  );
  const { ticket } = doc.review;
  const digest = hash(doc);
  const now = Date.now();
  check(
    doc.version === version &&
      doc.operator === operator &&
      r.batch === row.batch &&
      r.environment === process.env.NODE_ENV &&
      r.mode === 'reassign' &&
      Number.isSafeInteger(issued) &&
      issued <= now &&
      r.validUntil === issued + lifetime &&
      r.validUntil === row.expires_at.getTime() &&
      r.validUntil > now,
    'INVALID_CASE'
  );
  if (['initiate', 'confirm', 'cancel'].includes(action))
    check(body.batch === r.batch && body.digest === digest, 'STALE_CASE');

  const started = row.initiated_at?.getTime();
  if (!admin) {
    check(
      started >= issued &&
        row.initiated_digest === digest &&
        claims.id === r.target &&
        Number.isSafeInteger(claims.otpStartedAt) &&
        claims.otpStartedAt > started &&
        claims.otpStartedAt <= now &&
        claims.otpStartedAt < (claims.iat + 1) * 1000,
      'NO_CONSENT'
    );
    const user = await tx.user.findUnique({
      where: { id: r.target },
      select: { sessionRevision: true, email: true, disabledAt: true },
    });
    check(
      user &&
        !user.disabledAt &&
        normalizeEmail(user.email) === r.targetEmail &&
        matchesRevision(user, claims),
      'STALE_LOGIN'
    );
  }

  if (action === 'cancel') {
    const count =
      await tx.$executeRaw`UPDATE ddc_account_ops.company_cases SET revoked_at=clock_timestamp()
      WHERE batch=${r.batch}::uuid AND revoked_at IS NULL AND executed_at IS NULL`;
    check(count === 1, 'NOT_AVAILABLE');
    return { state: 'cancelled' };
  }
  if (action === 'initiate') {
    check(!started && (await previewIdentity(tx, r)).plan === r.plan, 'STALE_PLAN');
    const count = await tx.$executeRaw`UPDATE ddc_account_ops.company_cases
      SET initiated_at=clock_timestamp(), initiated_digest=${digest}
      WHERE batch=${r.batch}::uuid AND initiated_at IS NULL AND expires_at>clock_timestamp()
        AND revoked_at IS NULL AND executed_at IS NULL`;
    check(count === 1, 'NOT_AVAILABLE');
    return { state: 'pending' };
  }
  if (action !== 'confirm') {
    return {
      batch: r.batch,
      digest,
      expires: r.validUntil,
      current: admin ? r.sourceEmail : r.sourceEmail[0] + '***@' + r.sourceEmail.split('@').pop(),
      replacement: r.targetEmail,
      state: started ? 'pending' : 'review',
      ...(admin ? { ticket, source: r.source } : {}),
    };
  }

  // The company ticket holds the original holder's consent and review checklist.
  // The destination evidence is the actual OTP event recorded against this batch.
  const review = {
    operator,
    ticket,
    sourceProof: ticket,
    consent: ticket,
    walletProof: ticket,
    assetReview: ticket,
    partnerReview: ticket,
    writeFreeze: ticket,
    sessionRollout: ticket,
    targetProof: 'otp-' + r.batch,
  };
  const receipt = await applyConsentedIdentity(tx, {
    ...r,
    review,
    keepTargetDisabled: true,
    confirmWalletReplacement: true,
  });
  check(receipt.state === 'applied' && receipt.plan === r.plan, 'NOT_APPLIED');
  const count = await tx.$executeRaw`UPDATE ddc_account_ops.company_cases
    SET executed_at=clock_timestamp(),otp_started_at=${new Date(claims.otpStartedAt)}
    WHERE batch=${r.batch}::uuid AND initiated_digest=${digest} AND expires_at>clock_timestamp()
      AND revoked_at IS NULL AND executed_at IS NULL`;
  check(count === 1, 'NOT_AVAILABLE');
  return { batch: r.batch, state: 'applied' };
}

module.exports = { operator, validReview, processCase };
