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
  let users = http;
  const get = (path, token) =>
    (['pending', 'owner'].includes(path) ? users : http)
      .get('/api/recovery/' + path)
      .set('Authorization', 'Bearer ' + token);
  const post = (path, token, payload) =>
    (['confirm', 'owner'].includes(path) ? users : http)
      .post('/api/recovery/' + path)
      .set('Authorization', 'Bearer ' + token)
      .send(payload);
  const admin = await login(operator, env.OPS_ADMIN_PASSWORD);
  const demo = await login('qa-demo', env.OPS_DEMO_PASSWORD);
  const draft = {
    current: a.email,
    replacement: b.email,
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
  await http.get('/api/recovery/confirm.html').expect(404);
  for (const file of ['admin.html', 'recovery.js', 'recovery.css']) {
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
  await post('review', admin, { ...draft, ticket: 'fake-ticket' }).expect(400);
  // JWT timestamps are in whole seconds. Pre-existing sessions must predate the request.
  await new Promise((r) => setTimeout(r, 1001));
  const create = async () => (await post('review', admin, draft).expect(200)).body;
  const accept = ({ batch, digest }) => ({ batch, digest, accept: true });
  const expired = accept(await create());
  await db.$executeRaw`UPDATE ddc_account_ops.company_cases SET expires_at=now() WHERE batch=${expired.batch}::uuid`;
  await post('initiate', admin, expired).expect(409);
  const { createWindow } = require('../../src/confirmationWindow');
  const first = accept(await create());
  await assert.rejects(
    createWindow(first.batch, first.digest, () => {}),
    /No current/
  );
  await post('review', admin, draft).expect(409);
  await post('initiate', admin, first).expect(200);
  const previous = await createWindow(first.batch, first.digest, () => {});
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
  await post('confirm', prior, payload).expect(404);
  const earlier = await mail();
  console.log('PASS single operator, no ticket, cancellation and case isolation');
  // A code requested before the operator started the case is still a valid
  // login challenge. It cannot grant consent for this later request.
  otp.resetEmailOtpState();
  code = undefined;
  await http.post('/api/auth/email-code/send').send({ email: b.email }).expect(200);
  assert.ok(code);
  await new Promise((r) => setTimeout(r, 25));
  await post('initiate', admin, payload).expect(200);
  let closed = 0;
  const window = await createWindow(batch, payload.digest, () => closed++);
  const limited = require('supertest')(window.app);
  users = limited;
  await get('owner', prior).expect(404);
  await post('owner', prior, payload).expect(409);
  await post('owner', admin, payload).expect(401);
  await post('owner', old, { ...payload, accept: false }).expect(400);
  await post('owner', old, first).expect(409);
  const original = (await get('owner', old).expect(200)).body;
  assert.equal(original.replacement, b.email);
  assert.equal(original.current, a.email);
  assert.equal(original.digest, payload.digest);
  const lateVerification = (
    await http.post('/api/auth/email-code/verify').send({ email: b.email, code }).expect(200)
  ).body.data.token;
  await get('pending', lateVerification).expect(404);
  await post('confirm', lateVerification, payload).expect(409);
  otp.resetEmailOtpState();
  const subsequent = await session(a.email, source);
  await post('owner', subsequent, payload).expect(409);
  const onlyB = await mail();
  await post('confirm', onlyB, payload).expect(409);
  assert.deepEqual(await load(source), a);
  await post('owner', old, payload).expect(200);
  await post('owner', old, payload).expect(409);
  await post('confirm', onlyB, payload).expect(409);
  assert.equal((await get('review', admin).expect(200)).body.ownerConfirmed, true);
  console.log('PASS authenticated source consent required and bound to this case');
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
  const asUser = (call) => call.set('Authorization', 'Bearer ' + fresh);
  const stale = require('supertest')(previous.app);
  await asUser(stale.get('/api/recovery/pending')).expect(404);
  await asUser(stale.post('/api/recovery/confirm')).send(payload).expect(409);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 16 * 60 * 1000;
    await stale.get('/api/recovery/confirm.html').expect(404);
  } finally {
    Date.now = realNow;
  }
  await stale.get('/api/recovery/confirm.html').expect(404);
  await assert.rejects(
    createWindow(batch, first.digest, () => {}),
    /No current/
  );
  for (const path of ['admin.html', 'review', 'confirm.html?case=other', 'pending?batch=other']) {
    await limited.get('/api/recovery/' + path).expect(404);
  }
  for (const path of ['review', 'initiate', 'cancel', 'execute']) {
    await limited
      .post('/api/recovery/' + path)
      .set('Authorization', 'Bearer ' + admin)
      .send(payload)
      .expect(404);
  }
  await limited.get('/api/recovery/confirm.html').expect(200);
  const pending = (await asUser(limited.get('/api/recovery/pending')).expect(200)).body;
  assert.deepEqual(await load(source), a);
  assert.deepEqual(await load(target), b);
  const confirmOnce = (data) => asUser(limited.post('/api/recovery/confirm')).send(data);
  await confirmOnce(first).expect(409);
  assert.equal(closed, 0);
  console.log(
    'PASS pinned confirmation window refuses other cases, no admin routes or login-only transfer'
  );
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
  await confirmOnce(payload).expect(503);
  assert.equal(closed, 0);
  assert.deepEqual(await load(source), a);
  assert.deepEqual(await load(target), b);
  assert.equal(await who(old), source);
  assert.equal(await who(prior), target);
  await db.$executeRawUnsafe('ALTER TABLE ddc_account_ops.company_cases DROP CONSTRAINT qa_abort');
  const results = await Promise.all([confirmOnce(payload), confirmOnce(payload)]);
  console.log(
    'Parallel responses',
    results.map((r) => r.status)
  );
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.ok(results.some((r) => [403, 404, 409].includes(r.status)));
  assert.equal(closed, 1);
  await limited.get('/api/recovery/confirm.html').expect(404);
  await confirmOnce(payload).expect(404);
  await assert.rejects(
    createWindow(batch, payload.digest, () => {}),
    /No current/
  );
  console.log('PASS window closed after commit and cannot reopen');
  await post('confirm', fresh, payload).expect(404);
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
    'SELECT review,document,otp_started_at,executed_at,approved_by,admin_login_at,initiated_at,owner_confirmed_at,owner_login_at FROM ddc_account_ops.transfers JOIN ddc_account_ops.company_cases USING(batch)'
  );
  assert.equal(audit.approved_by, operator);
  assert.ok(audit.admin_login_at <= audit.initiated_at);
  assert.ok(audit.owner_login_at < audit.initiated_at);
  assert.ok(audit.owner_confirmed_at >= audit.initiated_at);
  assert.ok(audit.owner_confirmed_at < audit.otp_started_at);
  assert.equal(audit.review.digest, payload.digest);
  assert.equal(audit.review.operator, operator);
  assert.equal('ticket' in audit.review, false);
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
  await post('confirm', fresh, payload).expect(404);
  console.log('PASS operator rollback, no reactivation or replay');
  await require('./audit-archive.cjs')(db, batch);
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
