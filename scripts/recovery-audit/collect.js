'use strict';

// Run from the audit host. The app and operator never receive the archive credentials.
const { PrismaClient } = require('@prisma/client');
const { isDeepStrictEqual } = require('node:util');

function configuration(env) {
  const source = new URL(env.DDC_AUDIT_SOURCE_URL);
  const archive = new URL(env.DDC_AUDIT_ARCHIVE_URL);
  const host = (url) => url.hostname.toLowerCase().replace(/\.$/, '');
  if (!['production', 'test'].includes(env.NODE_ENV) || host(source) === host(archive) || env.DEBUG)
    throw new Error('Invalid configuration');
  for (const url of [source, archive]) {
    if (
      !['postgresql:', 'postgres:'].includes(url.protocol) ||
      !url.hostname ||
      !url.username ||
      url.hash ||
      url.pathname.length < 2 ||
      url.searchParams.get('sslmode') !== 'require' ||
      url.searchParams.get('sslaccept') !== 'strict' ||
      [...url.searchParams.keys()].some(
        (k) =>
          !['sslmode', 'sslaccept', 'sslcert'].includes(k) ||
          url.searchParams.getAll(k).length !== 1
      )
    )
      throw new Error('Invalid connection');
    url.searchParams.set('connection_limit', '1');
    url.searchParams.set('connect_timeout', '5');
  }
  return [source.href, archive.href];
}

const key = (row) => row.batch + '/' + row.kind;
async function collect(source, archive, environment) {
  if (!['production', 'test'].includes(environment)) throw new Error('Invalid environment');
  return archive.$transaction(
    async (tx) => {
      // Serialize overlapping timers before taking the source snapshot.
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout='3s'");
      await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(hashtext('ddc:recovery-audit'))");
      const [permissions] = await tx.$queryRaw`
      SELECT NOT has_table_privilege(current_user,'ddc_security.recovery_history','DELETE,TRUNCATE')
        AND NOT has_any_column_privilege(current_user,'ddc_security.recovery_history','UPDATE')
        AND NOT has_column_privilege(current_user,'ddc_security.recovery_history','archived_at','INSERT')
        AS restricted`;
      if (!permissions.restricted) throw new Error('Archive role is not append-only');

      // Compare the entire low-volume recovery history. A timestamp cursor alone
      // loses concurrent late commits and cannot detect retrospective deletion.
      const [reader] = await source.$queryRaw`
      SELECT NOT has_any_column_privilege(current_user,'ddc_account_ops.company_cases','SELECT,INSERT,UPDATE')
        AND NOT has_any_column_privilege(current_user,'ddc_account_ops.transfers','SELECT,INSERT,UPDATE')
        AND NOT has_table_privilege(current_user,'ddc_account_ops.company_cases','DELETE,TRUNCATE')
        AND NOT has_table_privilege(current_user,'ddc_account_ops.transfers','DELETE,TRUNCATE')
        AS restricted`;
      if (!reader.restricted) throw new Error('Source role is not restricted');
      const events = await source.$queryRaw`
      SELECT batch,kind,actor,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
             to_char(authenticated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS authenticated_at,retained_id,
             replacement_id,environment,document_digest,result_digest
      FROM ddc_account_ops.recovery_audit_export`;
      if (events.some((e) => e.environment !== environment)) throw new Error('Source mismatch');
      const known = await tx.$queryRaw`
      SELECT batch,kind,actor,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
             to_char(authenticated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS authenticated_at,retained_id,
             replacement_id,environment,document_digest,result_digest
      FROM ddc_security.recovery_history WHERE environment=${environment}`;
      const pending = new Map(events.map((row) => [key(row), row]));
      if (pending.size !== events.length) throw new Error('Duplicate source events');
      let missing = 0,
        changed = 0;
      for (const record of known) {
        const current = pending.get(key(record));
        if (!current) missing++;
        else if (!isDeepStrictEqual(current, record)) changed++;
        pending.delete(key(record));
      }
      // Keep collecting new events even when an earlier source row is missing or changed.
      if (pending.size)
        await tx.$executeRaw`
      INSERT INTO ddc_security.recovery_history
        (batch,kind,actor,occurred_at,authenticated_at,retained_id,replacement_id,environment,document_digest,result_digest)
      SELECT batch,kind,actor,occurred_at,authenticated_at,retained_id,replacement_id,environment,document_digest,result_digest
      FROM jsonb_populate_recordset(NULL::ddc_security.recovery_history,${JSON.stringify([...pending.values()])}::jsonb)`;
      return { scanned: events.length, appended: pending.size, missing, changed };
    },
    { timeout: 30000 }
  );
}

async function main() {
  const [src, dst] = configuration(process.env);
  const connect = (url) => new PrismaClient({ datasources: { db: { url } }, log: [] });
  const source = connect(src),
    archive = connect(dst);
  try {
    const result = await collect(source, archive, process.env.NODE_ENV);
    console.log(JSON.stringify(result));
    if (result.missing || result.changed) process.exitCode = 2;
  } finally {
    await Promise.all([source.$disconnect(), archive.$disconnect()]);
  }
}
if (require.main === module)
  main().catch(() => {
    // Driver errors can contain credentials, hostnames or customer data.
    console.error('Recovery audit collection failed. Check configuration, roles and connectivity.');
    process.exitCode = 1;
  });
module.exports = { collect, configuration };
