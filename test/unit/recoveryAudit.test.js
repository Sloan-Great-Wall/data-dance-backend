'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { configuration } = require('../../scripts/recovery-audit/collect');

const env = {
  NODE_ENV: 'production',
  DDC_AUDIT_SOURCE_URL: 'postgresql://reader@source.invalid/ddc?sslmode=require&sslaccept=strict',
  DDC_AUDIT_ARCHIVE_URL:
    'postgresql://writer@archive.invalid/history?sslmode=require&sslaccept=strict',
};

test('audit connections require separate host names and strict TLS', () => {
  const urls = configuration(env);
  assert.equal(urls.length, 2);
  for (const url of urls) assert.equal(new URL(url).searchParams.get('connection_limit'), '1');
  const dst = env.DDC_AUDIT_ARCHIVE_URL;
  for (const wrong of [
    dst.replace('archive.invalid', 'SOURCE.invalid.'),
    dst.replace('strict', 'accept_invalid_certs'),
    dst.replace('require', 'disable'),
    dst + '&sslaccept=accept_invalid_certs',
    dst + '&host=/tmp/postgres',
    dst.replace('writer@', ''),
    '',
  ])
    assert.throws(() => configuration({ ...env, DDC_AUDIT_ARCHIVE_URL: wrong }));
  assert.throws(() => configuration({ ...env, DEBUG: '*' }));
});

test('audit command fails closed without logging database URLs or secrets', () => {
  const result = spawnSync(
    process.execPath,
    [require.resolve('../../scripts/recovery-audit/collect')],
    {
      env: {
        ...env,
        DDC_AUDIT_ARCHIVE_URL: 'postgresql://writer:private-value@source.invalid/ddc',
      },
      encoding: 'utf8',
    }
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /private-value|postgresql:|source\.invalid/);
});
