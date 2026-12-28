'use strict';

// Only these rows can be replaced or restored. Keep JSONB in PostgreSQL so that
// timestamps, decimals and Connect payloads never round-trip through JS numbers.
const tables = [
  'Point',
  'UserDailyEvent',
  'UserTask',
  'UserAward',
  'UserBadge',
  'CrawlerTask',
  'CrawlerData',
  'Referral',
];
const scope = (name) =>
  name === 'Referral' ? '("inviteeId" IN ($1,$2) OR "inviterId" IN ($1,$2))' : '"userId" IN ($1,$2)';
const json = (parts) => 'jsonb_build_object(' + parts.join(',') + ')';
const image = json([
  `'users',(SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM
    (SELECT id,"totalPoints","updatedAt","disabledAt","referralCode","legacyReferralCode"
       FROM public."User" WHERE id IN ($1,$2)) s)`,
  ...tables.map(
    (name) => `'${name}',(SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.id),'[]'::jsonb)
    FROM public."${name}" r WHERE ${scope(name)})`
  ),
]);
const digest = (expr) => `encode(sha256(convert_to((${expr})::text,'UTF8')), 'hex')`;
const state = `WITH snap AS (SELECT ${image} AS data)
  SELECT ${digest('data')} AS fingerprint,
    pg_column_size(data) AS bytes, (SELECT jsonb_object_agg(k, jsonb_array_length(v))
      FROM jsonb_each(data) a(k,v)) AS counts FROM snap`;

// A schema addition must not turn rollback DELETE into an implicit cascade.
// A task referenced by another account must never be removed.
async function verifySchema(tx, pair, check) {
  const names = tables.map((n) => `'public."${n}"'::regclass`).join(',');
  const unsafe = await tx.$queryRawUnsafe(`SELECT 1 FROM pg_constraint
    WHERE contype='f' AND confrelid IN (${names}) AND NOT
    (conrelid='public."CrawlerData"'::regclass AND confrelid='public."CrawlerTask"'::regclass)
    LIMIT 1`);
  check(!unsafe.length, 'UNREVIEWED_DEPENDENCY');
  const bad = await tx.$queryRawUnsafe(
    `SELECT 1 FROM public."CrawlerData" d
    JOIN public."CrawlerTask" t ON t.id=d."taskId"
    WHERE (t."userId" IN ($1,$2) OR d."userId" IN ($1,$2))
    AND t."userId"<>d."userId" LIMIT 1`,
    ...pair
  );
  check(!bad.length, 'FOREIGN_CRAWLER_TASK');
}

async function init(tx) {
  // Created by the operator on first approved write only. No API grants.
  for (const sql of [
    'CREATE SCHEMA IF NOT EXISTS ddc_account_ops',
    'REVOKE ALL ON SCHEMA ddc_account_ops FROM PUBLIC',
    require('node:fs').readFileSync(require.resolve('./journal.sql'), 'utf8'),
    'REVOKE ALL ON ddc_account_ops.transfers FROM PUBLIC',
  ])
    await tx.$executeRawUnsafe(sql);
}

async function save(tx, request, summary, checksum) {
  const { source, target, batch, mode, plan, review } = request;
  return tx.$executeRawUnsafe(
    `INSERT INTO ddc_account_ops.transfers
    (src,dst,batch,mode,plan,review,summary,backup,checksum)
    SELECT $1,$2,$3::uuid,$4,$5,$6::jsonb,$7::jsonb, data,$8
    FROM (SELECT ${image} AS data) snap WHERE ${digest('data')}=$8`,
    source,
    target,
    batch,
    mode,
    plan,
    JSON.stringify(review),
    JSON.stringify(summary),
    checksum
  );
}

async function restore(tx, pair, batch, check) {
  const [row] = await tx.$queryRawUnsafe(
    `SELECT checksum=${digest('backup')} AS valid
    FROM ddc_account_ops.transfers WHERE batch=$1::uuid`,
    batch
  );
  check(row.valid, 'ARCHIVE_DAMAGED');
  for (const name of [...tables].reverse()) {
    await tx.$executeRawUnsafe(`DELETE FROM public."${name}" WHERE ${scope(name)}`, ...pair);
  }
  for (const name of tables) {
    await tx.$executeRawUnsafe(
      `INSERT INTO public."${name}" SELECT r.*
      FROM ddc_account_ops.transfers b,
      LATERAL jsonb_populate_recordset(NULL::public."${name}", b.backup->'${name}') r
      WHERE b.batch=$1::uuid`,
      batch
    );
  }
  // Keep the source quarantined. Clearing disabledAt could reactivate old bearer tokens.
  const changed = await tx.$executeRawUnsafe(
    `UPDATE public."User" u SET
    "totalPoints"=r."totalPoints", "updatedAt"=r."updatedAt",
    "referralCode"=r."referralCode", "legacyReferralCode"=r."legacyReferralCode"
    FROM ddc_account_ops.transfers b,
      LATERAL jsonb_populate_recordset(NULL::public."User",b.backup->'users') r
    WHERE b.batch=$3::uuid AND u.id=r.id AND u.id IN ($1,$2)`,
    ...pair,
    batch
  );
  check(changed === 2, 'RESTORE_COUNT');
  const [match] = await tx.$queryRawUnsafe(
    `SELECT (snap.data-'users')=(b.backup-'users') AS exact,
    (SELECT jsonb_agg(x - 'disabledAt' ORDER BY x->>'id') FROM jsonb_array_elements(snap.data->'users') x)
    =(SELECT jsonb_agg(x - 'disabledAt' ORDER BY x->>'id') FROM jsonb_array_elements(b.backup->'users') x)
    AS profiles FROM (SELECT ${image} data) snap, ddc_account_ops.transfers b WHERE b.batch=$3::uuid`,
    ...pair,
    batch
  );
  check(match.exact && match.profiles, 'RESTORE_MISMATCH');
}

module.exports = { state, tables, scope, verifySchema, init, save, restore, digest };
