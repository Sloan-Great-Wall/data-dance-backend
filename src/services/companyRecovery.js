'use strict';

const { randomUUID } = require('node:crypto');
const { check, hash } = require('../../scripts/account-transfer/policy');
const { previewIdentity, applyApprovedRecovery } = require('../../scripts/account-transfer');
const { normalizeEmail, isMailbox } = require('../utils/emailMask');
const { APP_REVIEW_EMAIL, eligibleUser } = require('./emailOtpLogin');
const { matchesRevision } = require('../utils/sessionRevision');

const operator = 'datadance-ops';
const version = 'company-session-consent-v1';
const lifetime = 15 * 60 * 1000;
function validReview(body) {
  return (
    body &&
    Object.keys(body).sort().join(',') === 'current,replacement' &&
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
  const document = JSON.stringify({
    version,
    operator,
    issued,
    request: { ...request, plan },
  });
  await tx.$executeRaw`UPDATE ddc_account_ops.company_cases SET revoked_at=clock_timestamp()
    WHERE expires_at<=clock_timestamp() AND revoked_at IS NULL AND executed_at IS NULL`;
  await tx.$executeRaw`INSERT INTO ddc_account_ops.company_cases(batch,document,expires_at)
    VALUES (${request.batch}::uuid,${document},${new Date(request.validUntil)})`;
}

async function processCase(tx, action, body, claims, pin) {
  const owner = action === 'ownerPreview' || action === 'ownerConsent';
  const admin = !owner && action !== 'pending' && action !== 'confirm';
  if (pin) check(!admin, 'NOT_AVAILABLE');
  const [database] = await tx.$queryRaw`SELECT current_database() AS name`;
  check(database.name === process.env.DDC_TRANSFER_DATABASE, 'WRONG_DATABASE');
  if (action === 'prepare') await prepare(tx, body);
  const [row] = await tx.$queryRaw`SELECT * FROM ddc_account_ops.company_cases
    WHERE revoked_at IS NULL AND executed_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`;
  check(row, 'NO_CASE');
  const doc = JSON.parse(row.document);
  const { request: r, issued } = doc;
  const digest = hash(doc);
  // Check the pin under the same row lock as confirmation, including after cancellation.
  if (pin) check(pin.batch === row.batch && pin.digest === digest, 'NOT_AVAILABLE');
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
  if (['initiate', 'ownerConsent', 'confirm', 'cancel'].includes(action))
    check(body.batch === r.batch && body.digest === digest, 'STALE_CASE');

  const started = row.initiated_at?.getTime();
  if (!admin) {
    check(
      started >= issued &&
        started <= now &&
        row.initiated_digest === digest &&
        row.approved_by === operator &&
        row.admin_login_at &&
        claims.id === (owner ? r.source : r.target),
      'NO_APPROVAL'
    );
    const user = await tx.user.findUnique({
      where: { id: claims.id },
      select: { sessionRevision: true, email: true, disabledAt: true },
    });
    check(
      user &&
        !user.disabledAt &&
        normalizeEmail(user.email) === (owner ? r.sourceEmail : r.targetEmail) &&
        matchesRevision(user, claims),
      'STALE_LOGIN'
    );
    if (owner) {
      // Only a session that existed before this application can grant consent.
      check((claims.iat + 1) * 1000 <= issued && !row.owner_confirmed_at, 'NOT_ORIGINAL_SESSION');
      if (action === 'ownerConsent') {
        check((await previewIdentity(tx, r)).plan === r.plan, 'STALE_PLAN');
        const count = await tx.$executeRaw`UPDATE ddc_account_ops.company_cases
          SET owner_confirmed_at=clock_timestamp(),owner_digest=${digest},
              owner_login_at=${new Date(claims.iat * 1000)}
          WHERE batch=${r.batch}::uuid AND initiated_digest=${digest} AND owner_confirmed_at IS NULL
            AND revoked_at IS NULL AND executed_at IS NULL AND expires_at>clock_timestamp()`;
        check(count === 1, 'NOT_AVAILABLE');
        return { state: 'awaiting_destination' };
      }
    } else {
      const consent = row.owner_confirmed_at?.getTime();
      check(
        row.owner_digest === digest &&
          consent >= started &&
          consent <= now &&
          Number.isSafeInteger(claims.otpStartedAt) &&
          claims.otpStartedAt > consent &&
          claims.otpStartedAt <= now &&
          claims.otpStartedAt < (claims.iat + 1) * 1000,
        'NO_CONSENT'
      );
    }
  }

  if (action === 'cancel') {
    const count =
      await tx.$executeRaw`UPDATE ddc_account_ops.company_cases SET revoked_at=clock_timestamp(),cancelled_by=${claims.subject}
      WHERE batch=${r.batch}::uuid AND revoked_at IS NULL AND executed_at IS NULL`;
    check(count === 1, 'NOT_AVAILABLE');
    return { state: 'cancelled' };
  }
  if (action === 'initiate') {
    check(!started && (await previewIdentity(tx, r)).plan === r.plan, 'STALE_PLAN');
    const count = await tx.$executeRaw`UPDATE ddc_account_ops.company_cases
      SET initiated_at=clock_timestamp(), initiated_digest=${digest},
          approved_by=${claims.subject},admin_login_at=${new Date(claims.issued * 1000)}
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
      current:
        admin || owner ? r.sourceEmail : r.sourceEmail[0] + '***@' + r.sourceEmail.split('@').pop(),
      replacement: r.targetEmail,
      state: started ? 'pending' : 'review',
      ...(admin ? { source: r.source, ownerConfirmed: !!row.owner_confirmed_at } : {}),
    };
  }

  const receipt = await applyApprovedRecovery(tx, r, digest, claims);
  check(receipt.state === 'applied' && receipt.plan === r.plan, 'NOT_APPLIED');
  const count = await tx.$executeRaw`UPDATE ddc_account_ops.company_cases
    SET executed_at=clock_timestamp(),otp_started_at=${new Date(claims.otpStartedAt)}
    WHERE batch=${r.batch}::uuid AND initiated_digest=${digest} AND expires_at>clock_timestamp()
      AND revoked_at IS NULL AND executed_at IS NULL`;
  check(count === 1, 'NOT_AVAILABLE');
  return { batch: r.batch, state: 'applied' };
}

module.exports = { operator, validReview, processCase };
