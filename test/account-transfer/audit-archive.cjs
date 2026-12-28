'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { PrismaClient } = require('@prisma/client');
const { collect } = require('../../scripts/recovery-audit/collect');

async function install(db, name) {
  const sql = readFileSync('scripts/recovery-audit/' + name + '.sql', 'utf8')
    .replace(/^--.*$/gm, '')
    .replace('BEGIN;', '')
    .replace('COMMIT;', '');
  for (const stmt of sql
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean))
    await db.$executeRawUnsafe(stmt);
}

// Called only inside the isolated company HTTP fixture, after a complete lifecycle.
module.exports = async function testArchive(db, batch) {
  const [safe] = await db.$queryRaw`SELECT current_database()='ddc_transfer_test'
    AND current_user='ddc_fixture' AND inet_server_addr() IS NULL
    AND current_setting('listen_addresses')=''
    AND current_setting('unix_socket_directories')=${process.env.PGHOST} AS ok`;
  assert.equal(safe.ok, true);
  const base = new URL(process.env.DATABASE_URL);
  assert.equal(base.searchParams.get('host'), process.env.PGHOST);
  assert.equal(process.env.NODE_ENV, 'test');
  const connect = (username, database) => {
    const url = new URL(base);
    url.username = username;
    url.pathname = '/' + database;
    return new PrismaClient({ datasources: { db: { url: url.href } } });
  };
  await db.$executeRawUnsafe('CREATE DATABASE ddc_test_archive');
  await db.$executeRawUnsafe('CREATE ROLE qa_reader LOGIN');
  await db.$executeRawUnsafe('CREATE ROLE qa_appender LOGIN');
  await db.$executeRawUnsafe("ALTER ROLE qa_reader SET timezone='Asia/Shanghai'");
  const owner = connect('ddc_fixture', 'ddc_test_archive');
  const reader = connect('qa_reader', 'ddc_transfer_test');
  const writer = connect('qa_appender', 'ddc_test_archive');
  const sync = () => collect(reader, writer, 'test');
  try {
    for (let i = 0; i < 2; i++) {
      await install(db, 'source');
      await install(owner, 'archive');
    }
    await db.$executeRawUnsafe('GRANT USAGE ON SCHEMA ddc_account_ops TO qa_reader');
    await db.$executeRawUnsafe(
      'GRANT SELECT ON ddc_account_ops.recovery_audit_export TO qa_reader'
    );
    await owner.$executeRawUnsafe('GRANT USAGE ON SCHEMA ddc_security TO qa_appender');
    await owner.$executeRawUnsafe(`GRANT SELECT, INSERT
      (batch,kind,actor,occurred_at,authenticated_at,retained_id,replacement_id,environment,document_digest,result_digest)
      ON ddc_security.recovery_history TO qa_appender`);
    await assert.rejects(collect(reader, owner, 'test'), /append-only/);
    await assert.rejects(collect(db, writer, 'test'), /not restricted/);
    await assert.rejects(collect(reader, writer, 'production'), /mismatch/);
    await assert.rejects(
      reader.$queryRawUnsafe('SELECT document FROM ddc_account_ops.company_cases'),
      /permission denied/
    );
    await owner.$executeRawUnsafe('REVOKE USAGE ON SCHEMA ddc_security FROM qa_appender');
    await assert.rejects(sync());
    await owner.$executeRawUnsafe('GRANT USAGE ON SCHEMA ddc_security TO qa_appender');
    const runs = await Promise.all([sync(), sync()]);
    const rows = () =>
      owner.$queryRaw`SELECT * FROM ddc_security.recovery_history ORDER BY batch,kind`;
    const before = await rows();
    assert.deepEqual(
      runs.map((x) => x.appended).sort((a, b) => a - b),
      [0, before.length]
    );
    assert.deepEqual(await sync(), { scanned: before.length, appended: 0, missing: 0, changed: 0 });
    assert.deepEqual(
      before.filter((r) => r.batch === batch).map((r) => r.kind),
      ['applied', 'approved', 'owner_confirmed', 'prepared', 'rolled_back']
    );
    assert.equal(before.filter((r) => r.kind === 'cancelled').length, 1);
    assert.equal(before.filter((r) => r.kind === 'expired').length, 1);
    assert.doesNotMatch(
      JSON.stringify(before),
      /@|0x[0-9a-f]{40}|password|Bearer |signature|backup|otpStartedAt/i
    );
    for (const stmt of [
      'DELETE FROM ddc_security.recovery_history',
      "UPDATE ddc_security.recovery_history SET actor='other'",
      'TRUNCATE ddc_security.recovery_history',
    ])
      await assert.rejects(writer.$executeRawUnsafe(stmt), /permission denied/);
    await db.$executeRaw`UPDATE ddc_account_ops.company_cases SET approved_by='other' WHERE batch=${batch}::uuid`;
    await db.$executeRaw`DELETE FROM ddc_account_ops.company_cases WHERE cancelled_by IS NOT NULL`;
    const drift = await sync();
    assert.equal(drift.changed, 1);
    assert.equal(drift.missing, 3);
    assert.deepEqual(await rows(), before);
    console.log(
      'PASS separate archive, restricted roles, retry, concurrency, redaction, rollback and drift'
    );
  } finally {
    await Promise.all([owner.$disconnect(), reader.$disconnect(), writer.$disconnect()]);
  }
};
