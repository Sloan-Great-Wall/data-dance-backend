const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

function summarize(rows) {
  const script = path.resolve(__dirname, '../../scripts/summarizeWalletJourneys.js');
  const input = rows.map(row => JSON.stringify(row)).join('\n');
  return JSON.parse(execFileSync(process.execPath, [script], { input, encoding: 'utf8' }));
}
const event = (flow, stage, at) => ({ flow, stage, at, platform: 'web' });

test('joins mixed and standalone collector records regardless of order or replay', () => {
  const timedOut = event('a', 'provider_return_connector_timeout', 15100);
  const result = summarize([
    { event: 'wallet_provider_return_timing', providerReturns: [timedOut] },
    { event: 'wallet_journey_timing', events: [event('a', 'login_action', 1)],
      providerReturns: [event('a', 'provider_return_sdk_ready', 100)] },
    { message: 'wallet_journey_timing', events: [event('a', 'wallet_ready', 19300)] },
    { message: 'wallet_journey_timing', event: 'wallet_provider_return_timing',
      providerReturns: [timedOut, event('a', 'provider_return_connector_ready', 19200)] },
  ]);
  assert.equal(result.web.flows, 1);
  assert.equal(result.web.failed, 0);
  const spans = result.web.stages;
  assert.equal(spans['provider_return_sdk_ready → provider_return_connector_timeout'].p50Ms, 15000);
  assert.equal(spans['provider_return_connector_timeout → provider_return_connector_ready'].p50Ms, 4100);
  assert.equal(spans['login_action → wallet_ready'].samples, 1);
});

test('keeps missing and conflicting return samples separate from failures', () => {
  const result = summarize([
    { message: 'wallet_journey_timing', events: [
      event('a', 'login_start', 0), event('b', 'login_start', 0),
    ], providerReturns: [
      event('a', 'provider_return_sdk_ready', 70), event('b', 'provider_return_sdk_ready', 100),
      event('b', 'provider_return_connector_ready', 120), event('b', 'provider_return_connector_ready', 130),
    ] },
    { event: 'unrelated', providerReturns: [event('a', 'provider_return_connector_ready', 100)] },
    { event: 'wallet_provider_return_timing', providerReturns: [event('a', 'wallet_ready', 140), null] },
  ]);
  const span = result.web.stages['provider_return_sdk_ready → provider_return_connector_ready'];
  assert.deepEqual([span.samples, span.invalid, span.missingEnd, result.web.failed], [0, 1, 1, 0]);
  assert.equal(result.web.stages['login_start → wallet_ready'].samples, 0);
});
