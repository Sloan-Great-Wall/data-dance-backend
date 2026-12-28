'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const fs = require('node:fs');
const {
  db,
  source,
  target,
  review,
  invoke,
  one,
  load,
  session,
  who,
  snapshot,
  resolve,
  partnerPayload,
  otp,
} = require('./reassign.cjs');

async function main() {
  assert.ok(
    (
      await one(
        `SELECT current_database()='ddc_transfer_test' AND current_user='ddc_fixture'
    AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''
    AND current_setting('unix_socket_directories')=$1 AS safe`,
        process.env.PGHOST
      )
    ).safe
  );
  const read = (name) => fs.readFileSync('scripts/account-transfer/' + name + '.sql', 'utf8');
  const migration = read('company')
    .replace('\\ir journal.sql', read('journal'))
    .replace(/^--.*$/gm, '')
    .replace('BEGIN;', '')
    .replace('COMMIT;', '');
  for (let n = 0; n < 2; n++) {
    for (const sql of migration
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean))
      await db.$executeRawUnsafe(sql);
  }
  const a = await load(source),
    b = await load(target);
  const old = await session(a.email, source),
    prior = await session(b.email, target);
  otp.resetEmailOtpState();
  const before = await snapshot();
  const operator = 'datadance-ops';
  const env = process.env;
  Object.assign(env, {
    OPS_ADMIN_USERNAME: operator,
    OPS_ADMIN_PASSWORD: randomUUID(),
    OPS_DEMO_USERNAME: 'qa-demo',
    OPS_DEMO_PASSWORD: randomUUID(),
    DDC_RECOVERY_MODE: 'company',
    DDC_TRANSFER_WRITE: 'test',
  });
  for (const key of [
    'DDC_RECOVERY_WORKER',
    'DDC_RECOVERY_CASE',
    'DDC_RECOVERY_REVIEW_PUBLIC_KEY',
    'DDC_RECOVERY_OPERATOR',
    'DDC_QA_REVIEW_AUTHORITY',
  ])
    delete env[key];
  const express = require('express'),
    app = express();
  app.use(require('../../src/recoveryServer'));
  let code;
  const file = require.resolve('../../src/utils/email');
  require.cache[file] = {
    id: file,
    filename: file,
    loaded: true,
    exports: {
      sendLoginCodeEmail: async (email, v) => {
        assert.equal(email, b.email);
        code = v;
      },
    },
  };
  app.use(express.json());
  app.use('/api/auth', require('../../src/routes/authRoutes'));
  app.use('/api/ops', require('../../src/routes/opsAdminRoutes'));

  const http = require('supertest')(app);
  async function mail() {
    code = undefined;
    await http.post('/api/auth/email-code/send').send({ email: b.email }).expect(200);
    assert.ok(code);
    const r = await http
      .post('/api/auth/email-code/verify')
      .send({ email: b.email, code })
      .expect(200);
    return r.body.data.token;
  }
  const login = async (username, password) =>
    (await http.post('/api/ops/auth/login').send({ username, password }).expect(200)).body.data
      .token;
  const get = (path, token) =>
    http.get('/api/recovery/' + path).set('Authorization', 'Bearer ' + token);
  const post = (path, token, payload) =>
    http
      .post('/api/recovery/' + path)
      .set('Authorization', 'Bearer ' + token)
      .send(payload);
  const admin = await login(operator, env.OPS_ADMIN_PASSWORD);
  const demo = await login('qa-demo', env.OPS_DEMO_PASSWORD);
  const draft = {
    current: a.email,
    replacement: b.email,
    ticket: 'case-101',
    ownershipVerified: true,
    holderConsented: true,
    bindingsReviewed: true,
    dependenciesCleared: true,
  };
  await post('review', admin, draft).expect(404);
  env.DDC_RECOVERY_WORKER = 'true';
  for (const [key, value] of Object.entries({
    DDC_RECOVERY_MODE: 'other',
    OPS_ADMIN_USERNAME: 'other',
    DDC_TRANSFER_WRITE: '',
    DDC_RECOVERY_CASE: randomUUID(),
  })) {
    const previous = env[key];
    env[key] = value;
    await post('review', admin, draft).expect(404);
    if (previous === undefined) delete env[key];
    else env[key] = previous;
  }
  for (const file of ['admin.html', 'confirm.html', 'recovery.js', 'recovery.css']) {
    await http
      .get('/api/recovery/' + file)
      .expect('Cache-Control', /no-store/)
      .expect('Content-Security-Policy', /frame-ancestors 'none'/)
      .expect(200);
  }
  await http.get('/api/recovery/admin.html?ticket=123').expect(400);
  await post('review', admin, { ...draft, junk: 'x'.repeat(1100) }).expect(413);
  const jwt = require('jsonwebtoken');
  const opsToken = (claims) =>
    jwt.sign({ type: 'ops_admin', role: 'admin', sub: operator, ...claims }, env.JWT_SECRET, {
      expiresIn: '1h',
    });
  await post('review', opsToken({ sub: 'other' }), draft).expect(403);
  await post('review', opsToken({ iat: Math.floor(Date.now() / 1000) - 301 }), draft).expect(403);
  await post('review', demo, draft).expect(403);
  await post('review', prior, draft).expect(403);
  await post('review', admin, { ...draft, holderConsented: false }).expect(400);
  await post('review', admin, { ...draft, current: b.email }).expect(400);
  await post('review', admin, { ...draft, source }).expect(400);
  await post('review', admin, { ...draft, replacement: 'absent@example.invalid' }).expect(409);
  const create = async () => (await post('review', admin, draft).expect(200)).body;
  const accept = ({ batch, digest }) => ({ batch, digest, accept: true });
  const expired = accept(await create());
  await db.$executeRaw`UPDATE ddc_account_ops.company_cases SET expires_at=now() WHERE batch=${expired.batch}::uuid`;
  await post('initiate', admin, expired).expect(409);
  const first = accept(await create());
  await post('review', admin, draft).expect(409);
  await post('initiate', admin, first).expect(200);
  await post('cancel', demo, first).expect(403);
  await post('cancel', admin, first).expect(200);
  await get('review', admin).expect(404);
  const reviewCase = await create();
  const payload = accept(reviewCase),
    batch = payload.batch;
  assert.deepEqual((await get('review', admin).expect(200)).body, reviewCase);
  await post('initiate', admin, first).expect(409);
  await post('initiate', admin, { ...payload, accept: false }).expect(400);
  await post('execute', admin, payload).expect(404);
  await post('initiate', demo, payload).expect(403);
  await post('confirm', prior, payload).expect(409);
  const earlier = await mail();
  console.log('PASS single operator, company checklist, cancellation and case isolation');
  // A code requested before the operator started the case is still a valid
  // login challenge. It cannot grant consent for this later request.
  otp.resetEmailOtpState();
  code = undefined;
  await http.post('/api/auth/email-code/send').send({ email: b.email }).expect(200);
  assert.ok(code);
  await new Promise((r) => setTimeout(r, 25));
  await post('initiate', admin, payload).expect(200);
  const lateVerification = (
    await http.post('/api/auth/email-code/verify').send({ email: b.email, code }).expect(200)
  ).body.data.token;
  await get('pending', lateVerification).expect(404);
  await post('confirm', lateVerification, payload).expect(409);
  console.log('PASS stale OTP cannot approve a newly initiated case even if verified later');
  await post('initiate', admin, payload).expect(409);
  assert.equal((await get('review', admin).expect(200)).body.state, 'pending');
  await get('pending', old).expect(404);
  await get('pending', prior).expect(404);
  await get('pending', earlier).expect(404);
  await post('confirm', admin, payload).expect(401);
  await post('confirm', earlier, payload).expect(409);
  assert.deepEqual(await snapshot(), before);
  otp.resetEmailOtpState();
  await new Promise((r) => setTimeout(r, 20));
  const fresh = await mail();
  const pending = (await get('pending', fresh).expect(200)).body;
  assert.equal(pending.state, 'pending');
  assert.equal(pending.ticket, undefined);
  await post('confirm', fresh, first).expect(409);
  const noOtp = jwt.sign({ id: target, amr: 'email_otp', ver: 2 }, env.JWT_SECRET, {
    expiresIn: '5m',
  });
  await post('confirm', noOtp, payload).expect(409);
  otp.resetEmailOtpState();
  await post('confirm', await session(a.email, source), payload).expect(409);
  assert.equal(pending.digest, reviewCase.digest);
  assert.ok(!JSON.stringify(pending).includes(a.email));
  await post('confirm', fresh, { ...payload, accept: false }).expect(400);
  await post('confirm', fresh, { ...payload, target }).expect(400);
  console.log('PASS admin initiates, no direct admin execute, fresh post-initiation OTP required');
  const outstanding = await db.mcpToken.create({
    data: { userId: source, tokenHash: randomUUID(), tokenPrefix: 'qa', label: 'fixture' },
  });
  await post('confirm', fresh, payload).expect(409);
  await db.mcpToken.delete({ where: { id: outstanding.id } });
  // Data drift after the users signed must invalidate their original consent.
  await db.$executeRaw`UPDATE "User" SET name='changed' WHERE id=${source}`;
  await post('confirm', fresh, payload).expect(409);
  assert.equal((await load(source)).email, a.email);
  await db.$executeRaw`UPDATE "User" SET name=${a.name} WHERE id=${source}`;
  console.log('PASS disabled worker, wrong operator, grant conflict, stale data and body limit');

  await post('confirm', fresh, { ...payload, digest: '0'.repeat(64) }).expect(409);
  // Abort the last statement, after the transaction has updated both users.
  await db.$executeRawUnsafe(
    'ALTER TABLE ddc_account_ops.company_cases ADD CONSTRAINT qa_abort CHECK (executed_at IS NULL)'
  );
  await post('confirm', fresh, payload).expect(503);
  assert.deepEqual(await load(source), a);
  assert.deepEqual(await load(target), b);
  assert.equal(await who(old), source);
  assert.equal(await who(prior), target);
  await db.$executeRawUnsafe('ALTER TABLE ddc_account_ops.company_cases DROP CONSTRAINT qa_abort');
  const results = await Promise.all([
    post('confirm', fresh, payload),
    post('confirm', fresh, payload),
  ]);
  console.log(
    'Parallel responses',
    results.map((r) => r.status)
  );
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.ok(results.some((r) => [403, 409].includes(r.status)));
  await post('confirm', fresh, payload).expect(403);
  assert.equal(await who(old), 401);
  assert.equal(await who(prior), 403);
  assert.equal(await who(fresh), 403);
  otp.resetEmailOtpState();
  const after = await mail();
  assert.equal(await who(after), source);
  const retained = await load(source);
  assert.equal(retained.sessionRevision, 1);
  assert.equal(retained.walletAddress, b.walletAddress);
  assert.equal(retained.totalPoints, a.totalPoints);
  assert.equal(partnerPayload(retained).sub, source);
  assert.equal(await resolve(b), source);
  assert.ok((await load(target)).disabledAt);
  assert.deepEqual(await snapshot(), before);
  console.log(
    'PASS last statement rollback, single commit, old sessions 401/403, new OTP -> A, balances and business rows'
  );
  const receipt = invoke('status', { batch, environment: 'test' });
  assert.equal(receipt.state, 'applied');
  const audit = await one(
    'SELECT review,document,otp_started_at,executed_at FROM ddc_account_ops.transfers JOIN ddc_account_ops.company_cases USING(batch)'
  );
  assert.equal(JSON.parse(audit.document).review.holderConsented, true);
  assert.equal(audit.review.operator, operator);
  assert.equal(audit.review.ticket, draft.ticket);
  assert.ok(audit.otp_started_at && audit.executed_at);
  const rolled = invoke('rollback', {
    batch,
    mode: 'reassign',
    environment: 'test',
    review,
    keepTargetDisabled: true,
    confirmWalletReplacement: true,
    plan: receipt.plan,
    result: receipt.result,
  });
  assert.equal(rolled.state, 'rolled_back');
  assert.equal(await who(after), 401);
  assert.equal(await who(old), 401);
  assert.equal(await resolve(a), source);
  assert.equal(await resolve(b), target);
  await post('confirm', fresh, payload).expect(401);
  console.log('PASS operator rollback, no reactivation or replay');
}
main()
  .catch((e) => {
    console.error(e.message, e.stack?.split('\n').slice(1, 4).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
    await require('../../src/utils/prisma').$disconnect();
  });
