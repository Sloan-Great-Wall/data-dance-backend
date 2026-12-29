const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { randomUUID } = require('node:crypto');
const { journeyTiming, timingLog } = require('../../src/routes/journeyTiming');

function fixture() {
  const logged = [];
  const app = express();
  app.use('/api/app/journey-timing', journeyTiming(batch => logged.push(batch), { NODE_ENV: 'production' }));
  const send = (body, origin = 'https://app.datadance.ai', type = 'text/plain') =>
    request(app).post('/api/app/journey-timing').set('Origin', origin).set('Content-Type', type).send(body);
  return { send, logged };
}

test('same flow can span browser documents, uploads no account data and needs no cookie', async () => {
  const { send, logged } = fixture();
  const flow = randomUUID(), at = Date.now() - 2000;
  const batch = ['launch_requested', 'handoff_navigation', 'exchange_start'].map((stage, i) =>
    ({ flow, stage, at: at + i * 800, platform: 'web' }));
  await send(JSON.stringify(batch)).expect(204);
  assert.deepEqual(logged, [batch]);
});

test('malformed, sensitive, stale, oversized and unapproved samples never reach logs', async () => {
  const { send, logged } = fixture();
  const e = { flow: randomUUID(), at: Date.now(), stage: 'login_start', platform: 'android' };
  for (const invalid of [{ ...e, account: 'test' }, { ...e, stage: 'anything' },
    { ...e, flow: 'invalid' }, { ...e, at: 1 }, null]) await send(JSON.stringify([invalid])).expect(400);
  await send('[').expect(400);
  await send(JSON.stringify(Array(13).fill(e))).expect(400);
  await send('x'.repeat(4500)).expect(413);
  await send(JSON.stringify([e]), 'https://unrelated.invalid').expect(403);
  await send(JSON.stringify([e]), 'https://app.datadance.ai', 'application/json').expect(415);
  assert.deepEqual(logged, []);
});

test('old and classified clients can share a batch, with strictly bounded diagnostic labels', async () => {
  const { send, logged } = fixture();
  const start = { flow: randomUUID(), at: Date.now(), stage: 'login_start', platform: 'web' };
  const event = { ...start, stage: 'provider_start', channel: 'google', visibility: 'visible', release: '1021904' };
  await send(JSON.stringify([start, event])).expect(204);
  assert.deepEqual(logged, [[start, event]]);
  for (const unsafe of [
    { channel: 'person@example.test' }, { release: 'refs/heads/private' }, { visibility: null },
    { reason: 'arbitrary exception contents' }, { callback: 'https://example.test/' },
  ]) await send(JSON.stringify([start, { ...event, ...unsafe }])).expect(400);
  assert.equal(logged.length, 1);
});

test('accepts bounded failure phase and reason only as a complete pair on failed login terminals', async () => {
  const { send, logged } = fixture();
  const event = { flow: randomUUID(), at: Date.now(), stage: 'login_timeout', platform: 'web',
    channel: 'email_otp', phase: 'otp_send', reason: 'timeout' };
  await send(JSON.stringify([event])).expect(204);
  for (const change of [{ phase: undefined }, { reason: undefined }, { stage: 'wallet_ready' },
    { reason: 'private provider error' }, { phase: 'https://example.test/?token=private' }]) {
    await send(JSON.stringify([{ ...event, ...change }])).expect(400);
  }
  assert.deepEqual(logged, [[event]]);
  const { phase, reason, ...legacyEvent } = event;
  assert.deepEqual(timingLog(logged[0]), { events: [legacyEvent], loginFailures: [
    { flow: event.flow, at: event.at, stage: event.stage, phase, reason },
  ] });
  assert.deepEqual(timingLog([legacyEvent]), { events: [legacyEvent] });
});

test('projects Web SDK and connector observations separately from the original monitor stream', async () => {
  const { send, logged } = fixture();
  const base = { flow: randomUUID(), at: Date.now(), platform: 'web', channel: 'web3auth_email' };
  const returned = [
    'provider_return_navigation', 'provider_return_init_start', 'provider_return_init_ready',
    'provider_return_sdk_start', 'provider_return_sdk_ready', 'provider_return_sdk_failed',
    'provider_return_connector_ready', 'provider_return_connector_timeout', 'provider_return_connector_failed',
  ].map(stage => ({ ...base, stage }));
  const legacy = { ...base, stage: 'provider_return' };
  await send(JSON.stringify([legacy, ...returned])).expect(204);
  assert.deepEqual(timingLog(logged[0]), { events: [legacy], providerReturns: returned });
  await send(JSON.stringify(returned)).expect(204);
  assert.deepEqual(timingLog(logged[1]), { event: 'wallet_provider_return_timing', providerReturns: returned });

  const connector = returned.at(-1);
  for (const invalid of [
    { platform: 'ios' }, { platform: 'android' }, { stage: 'provider_return_sdk_other' },
    { reason: 'connection', phase: 'return' }, { token: 'synthetic' }, { callback: 'https://example.test/' },
  ]) await send(JSON.stringify([legacy, { ...connector, ...invalid }])).expect(400);
  assert.equal(logged.length, 2);
});

test('accepts only the specified Web connector and visibility stages, without provider payloads', async () => {
  const { send, logged } = fixture();
  const base = { flow: randomUUID(), at: Date.now(), platform: 'web', channel: 'web3auth_email',
    release: 'b72c1ff60a339c281009200aa2ec2f68a808dc31' };
  const observations = [
    'provider_return_auth_ready', 'provider_return_auth_connecting', 'provider_return_auth_connected',
    'provider_return_embed_pending', 'provider_return_embed_ready', 'provider_return_embed_failed',
    'provider_return_auth_errored', 'provider_return_auth_restore_failed',
    'provider_return_page_hidden', 'provider_return_page_visible',
  ].map(stage => ({ ...base, stage }));
  const previous = { ...base, stage: 'provider_return_connector_ready' };
  const legacy = { flow: base.flow, at: base.at, platform: 'ios', stage: 'login_action' };
  await send(JSON.stringify([legacy, previous])).expect(204);
  await send(JSON.stringify([legacy, previous, ...observations])).expect(204);
  assert.deepEqual(timingLog(logged[1]), { events: [legacy], providerReturns: [previous, ...observations] });

  for (const change of [
    { stage: 'provider_return_auth_other' }, { platform: 'ios' }, { platform: 'android' },
    { reason: 'connection', phase: 'return' }, { email: 'synthetic@example.test' },
    { access_token: 'synthetic' }, { walletAddress: 'synthetic' }, { callback: 'https://example.test/' },
    { channel: 'synthetic@example.test' }, { visibility: 'synthetic@example.test' },
  ]) {
    await send(JSON.stringify([legacy, { ...observations[0], ...change }])).expect(400);
  }
  assert.equal(logged.length, 2);
});

test('accepts only fixed resource observations for a released Web email return', async () => {
  const { send, logged } = fixture();
  const base = { flow: randomUUID(), at: Date.now(), platform: 'web', channel: 'web3auth_email',
    visibility: 'unknown', release: '97666e189341c8e8f8555c8a6f83e2c9b118a591' };
  const events = ['provider_return_ws_resource_start', 'provider_return_ws_resource_end',
    'provider_return_ws_resource_unknown', 'provider_return_session_request_start',
    'provider_return_session_fetch_start', 'provider_return_session_fetch_end', 'provider_return_session_request_end', 'provider_return_session_request_unknown'].map(stage => ({ ...base, stage }));
  await send(JSON.stringify(events)).expect(204);
  for (const fields of [{ platform: 'ios' }, { channel: 'google' }, { channel: undefined },
    { release: undefined }, { release: '97666e1' }, { url: 'https://unrelated.invalid/' },
    { token: 'private' }, { stage: 'provider_return_session_lock_wait' }]) {
    await send(JSON.stringify([{ ...events[0], ...fields }])).expect(400);
  }
  assert.deepEqual(timingLog(logged[0]), { event: 'wallet_provider_return_timing', providerReturns: events });
  assert.equal(logged.length, 1);
});

test('popup checkpoints are Web-only, versioned, and reject unrelated data', async () => {
  const {send, logged} = fixture();
  const flow = randomUUID();
  const rows = ['provider_popup_open', 'provider_popup_finished', 'provider_social_resolved']
    .map(stage => ({ flow, at: Date.now(), stage, platform:'web', channel:'other', release:'a'.repeat(40) }));
  await send(JSON.stringify(rows)).expect(204);
  assert.deepEqual(timingLog(rows).providerReturns, rows);
  for (const extra of [{platform:'ios'}, {release:'a'.repeat(7)}, {channel:'email_otp'},
    {email:'synthetic@example.test'}, {token:'test'}, {url:'test'}, {stage:'provider_popup_other'}]) {
    await send(JSON.stringify([{...rows[0], ...extra}])).expect(400);
  }
  assert.equal(logged.length, 1);
});

test('native, redirect and partner boundaries have separate schemas', async () => {
  const {send, logged} = fixture();
  const e = {flow:randomUUID(), platform:'web', at:Date.now(), stage:'planet_assets_ready'};
  const partner = 'https://dataplanet.cc';
  for (const stage of ['planet_assets_ready','planet_invite_ready']) {
    await send(JSON.stringify([{...e,stage}]), partner).expect(204);
  }
  await send(JSON.stringify([e])).expect(400);
  for (const bad of [[e,e],[{...e,stage:'wallet_ready'}],[{...e,token:'test'}],[{...e,platform:'ios'}]]) {
    await send(JSON.stringify(bad),partner).expect(403);
  }
  const r={...e,release:'a'.repeat(40),channel:'web3auth_email'};
  const rows = ['session_read_start','session_read','lock_wait','lock_acquired','decrypt_start','decrypt_end']
    .map(step=>({...r,stage:'provider_return_'+step}));
  await send(JSON.stringify(rows)).expect(204);
  assert.deepEqual(timingLog(rows).providerReturns, rows);
  for (const platform of ['android','ios','web']) {
    const native = ['native_sdk_start','native_connect_start',
    'native_tab_created','native_callback_received','native_foreground','native_restart_seen',
    'native_profile_start', 'native_profile_done', 'native_session_start',
    'native_connect_return','native_identity_ready']
      .map(stage=>({...r,stage,platform}));
    await send(JSON.stringify(native)).expect(platform==='web'?400:204);
    await send(JSON.stringify([{...native[0],release:'a'}])).expect(400);
  }
  assert.equal(logged.length,5);
});

test('Auth setup, result and persistence share one Web return flow, no extra fields', async () => {
  const {send, logged} = fixture();
  const flow = randomUUID(), at = Date.now() - 1000;
  const batch = ['frame_start','frame_ready','dispatch_sent','callback_received','result_received','tokens_stored'].map((name,i) => ({
    flow, at: at + i, stage: 'provider_return_' + name, platform: 'web', release: 'a'.repeat(40), channel: 'web3auth_email',
  }));
  await send(JSON.stringify(batch)).expect(204);
  assert.deepEqual(timingLog(logged[0]).providerReturns, batch);
  for (const change of [{platform:'ios'}, {release:'a123456'}, {stage:'provider_return_frame_unknown'}, {detail:'no'}]) {
    await send(JSON.stringify([{...batch[0], ...change}])).expect(400);
  }
  assert.equal(logged.length, 1);
});

test('native first errors and retry markers accept only released native builds and no payload', async () => {
  const {send, logged} = fixture();
  const base = {at: Date.now(), platform:'android', release:'a'.repeat(40),flow:randomUUID()};
  const stages = ['native_first_busy','native_first_config','native_first_connection',
    'native_first_timeout','native_first_closed','native_first_cancelled','native_first_identity',
    'native_first_provider','native_first_other','native_retry_started'];
  for (const platform of ['ios','android']) {
    const records=stages.map(stage=>({...base,platform,stage}));
    await send(JSON.stringify(records)).expect(204);
    assert.deepEqual(timingLog(records),{events:records});
  }
  for (const bad of [{platform:'web'},{release:'a'.repeat(8)},{message:'secret'},
    {stage:'native_first_unknown'},{phase:'provider',reason:'provider'}]) {
    await send(JSON.stringify([{...base,stage:stages[0],...bad}])).expect(400);
  }
  assert.equal(logged.length,2);
});

test('private session diagnostics require a typed anonymous release event', async () => {
  const { send, logged } = fixture();
  const flow = randomUUID();
  const base = { flow, stage: 'session_start', platform: 'web', at: Date.now(),
    release: 'a'.repeat(40), visibility: 'visible', channel: 'unknown' };
  const cold = ['session_start', 'session_retry', 'session_reconnect', 'session_preview',
    'session_verified', 'session_denied', 'session_error', 'session_home'];
  const native = ['restore_start', 'restore_ready', 'restore_timeout', 'restore_mismatch',
    'restore_unavailable', 'restore_cancelled'];
  await send(JSON.stringify(cold.map(stage => ({ ...base, stage })))).expect(204);
  await send(JSON.stringify(native.map(stage => ({ ...base, stage, platform: 'android' })))).expect(204);
  for (const bad of [{ release: 'a'.repeat(7) }, { visibility: undefined }, { channel: undefined },
    { address: 'private' }, { reason: 'timeout', phase: 'account' }, { stage: 'session_private' }]) {
    await send(JSON.stringify([{ ...base, ...bad }])).expect(400);
  }
  await send(JSON.stringify([base]), 'https://dataplanet.cc').expect(403);
  assert.equal(logged.length, 2);
});

test('request hints only correlate session results and never accept other data', async () => {
  const { send, logged } = fixture();
  const e = { flow: randomUUID(), at: Date.now(), stage: 'session_verified', platform: 'ios',
    release: 'b'.repeat(40), visibility: 'visible', channel: 'unknown', requestId: randomUUID() };
  const results = ['session_verified', 'session_denied', 'session_error'].map(stage => ({ ...e, stage }));
  await send(JSON.stringify(results)).expect(204);
  assert.deepEqual(timingLog(logged[0]), { events: results });
  for (const bad of [{ stage: 'wallet_ready' }, { stage: 'restore_ready' }, { requestId: e.requestId.toUpperCase() },
    { requestId: [e.requestId] }, { requestId: 'account@example.com' }]) {
    await send(JSON.stringify([{ ...e, ...bad }])).expect(400);
  }
  assert.equal(logged.length, 1);
});

test('replayed batches accept bounded delivery hints, native attempts and private request IDs', async () => {
  const { send, logged } = fixture();
  const flow = randomUUID(), at = Date.now(), release = 'a'.repeat(40);
  const base = { platform: 'android', flow, at, release, stage: 'native_connect_start' };
  const batch = [
    { ...base, attempt: 1, delivery: 'network' },
    { ...base, attempt: 2, delivery: 'rejected' },
    { ...base, stage: 'native_retry_started', attempt: 2, delivery: 'limited' },
    { ...base, stage: 'login_action', delivery: 'server' },
    ...['otp_send_done', 'otp_verify_done', 'login_account_response'].map(stage =>
      ({ ...base, platform: 'web', stage, requestId: randomUUID() })),
  ];
  await send(JSON.stringify(batch)).expect(204);
  for (const invalid of [{ attempt: '2' }, { attempt: true }, { attempt: 3 },
    { attempt: 1, stage: 'login_action' }, { attempt: 1, stage: 'native_retry_started' },
    { attempt: 2, stage: 'native_first_timeout' }, { delivery: 'arbitrary' },
    { requestId: randomUUID(), stage: 'otp_send_start' }]) {
    await send(JSON.stringify([{ ...base, ...invalid }])).expect(400);
  }
  assert.deepEqual(logged, [batch]);
});

test('device wait observations are Web-only and versioned', async () => {
  const { send } = fixture();
  const flow = randomUUID(), at = Date.now();
  const batch = ['provider_return_wait_offline', 'provider_return_wait_stalled'].map(stage =>
    ({ flow, stage, at, release: 'a'.repeat(40), platform: 'web' }));
  await send(JSON.stringify(batch)).expect(204);
  for (const invalid of [{ platform: 'ios' }, { release: 'a'.repeat(7) }]) {
    await send(JSON.stringify(batch.map(e => ({ ...e, ...invalid })))).expect(400);
  }
});

test('OTP network timings stay separate from the strict event array across a full batch', async () => {
  const { send, logged } = fixture();
  const flow = randomUUID(), at = Date.now();
  const start = { flow, at, stage: 'login_start', platform: 'web' };
  const base = { ...start, channel: 'email_otp', visibility: 'visible', release: 'a'.repeat(40) };
  const done = [
    { ...base, stage: 'otp_send_done', requestId: randomUUID() },
    { ...base, stage: 'otp_verify_done', platform: 'android' },
    { ...base, stage: 'otp_send_done', platform: 'ios' },
  ];
  const fail = { ...base, stage: 'login_timeout' };
  const otpNetwork = [120000, 50, -1, 0, 7, 30, 4];
  const batch = [start, ...Array(7).fill(base), ...done.map(e => ({ ...e, otpNetwork })),
    { ...fail, reason: 'timeout', phase: 'otp_verify' }];
  await send(JSON.stringify(batch)).expect(204);
  assert.deepEqual(timingLog(logged[0]), {
    events: [start, ...Array(7).fill(base), ...done, fail],
    otpNetworks: done.map(({ stage }) => ({ flow, at, stage, otpNetwork })),
    loginFailures: [{ flow, at, stage: 'login_timeout', reason: 'timeout', phase: 'otp_verify' }],
  });
  assert.deepEqual(timingLog(done), { events: done });
});

test('rejects unbounded or sensitive OTP timing fields before logging any part of a batch', async () => {
  const { send, logged } = fixture();
  const base = { flow: randomUUID(), at: Date.now(), stage: 'otp_send_done', platform: 'web',
    channel: 'email_otp', release: 'a'.repeat(40) };
  const otpNetwork = Array(7).fill(-1);
  for (const change of [
    { stage: 'otp_send_start' }, { channel: 'google' }, { channel: undefined },
    { release: undefined }, { release: 'abcdef0' }, { otpNetwork: null }, { otpNetwork: {} },
    { otpNetwork: otpNetwork.slice(1) }, { otpNetwork: [...otpNetwork, 1] },
    ...[-2, 120001, 1.1, '1', 'secret@example.test', true, null, {}, []]
      .map(v => ({ otpNetwork: [v, ...otpNetwork.slice(1)] })),
  ]) await send(JSON.stringify([base, { ...base, otpNetwork, ...change }])).expect(400);
  assert.deepEqual(logged, []);
});

test('native installation labels are optional, bounded and platform specific', async () => {
  const {send, logged} = fixture();
  const e = {flow: randomUUID(), at: Date.now(), stage: 'login_action', platform: 'ios', release: 'b'.repeat(40),
    appVersion: '2.0.25', appBuild: '40', installSource: 'app_store', channel: 'google'};
  for (const fields of [{}, {installSource:'testflight'}, {platform:'android',installSource:'play'},
    {platform:'android',installSource:'apk'}, {installSource:'unknown'}])
    await send(JSON.stringify([{...e,...fields}])).expect(204);
  for (const fields of [{appVersion:'1.2@example.org'}, {appBuild:40}, {appVersion:'1.2.3.4.5'},
    {release:undefined}, {installSource:'play'}, {platform:'web'}, {platform:'android'}, {installSource:'arbitrary'}])
    await send(JSON.stringify([{...e,...fields}])).expect(400);
  assert.equal(logged.length,5);
  assert.deepEqual(timingLog(logged[0]).events,[e]);
});

test('isolates one bounded document sample and keeps login, origin and field restrictions', async () => {
  const { send, logged } = fixture();
  const page = { stage: 'page_lcp', platform: 'web', flow: randomUUID(), release: 'a'.repeat(40), lcpMs: 2300 };
  const login = { stage: 'login_action', flow: page.flow, platform: 'web', at: Date.now() };
  for (const lcpMs of [0, 120001, -2, 2.4, true, null, 'email']) {
    await send(JSON.stringify([{ ...page, lcpMs }])).expect(400);
  }
  for (const extra of [{ url: 'test' }, { platform: 'other' }, { flow: 'wallet' },
    { release: 'prod' }, { stage: 'login_action' }]) {
    await send(JSON.stringify([{ ...page, ...extra }])).expect(400);
  }
  await send(JSON.stringify([page, login])).expect(400);
  await send(JSON.stringify([page]), 'https://dataplanet.cc').expect(403);
  for (const lcpMs of [2300, 'unsupported', 'unobserved']) {
    await send(JSON.stringify([{ ...page, lcpMs }])).expect(204);
  }
  assert.equal(logged.length, 3);
  assert.deepEqual(timingLog(logged[0]), { event: 'wallet_page_vital', pageVital: page });
});

test('document observer uses the last paint, drains queued entries and sends once without credentials', async () => {
  const { readFileSync } = require('node:fs');
  const vm = require('node:vm');
  const code = readFileSync(require.resolve('../../deploy/wallet-journey/page-lcp.mjs'), 'utf8')
    .replace('export function', 'function');
  const posts = [];
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const window = new EventTarget();
  class PerformanceObserver {
    static supportedEntryTypes = ['largest-contentful-paint'];
    constructor(callback) { this.callback = callback; }
    observe(options) {
      assert.equal(options.buffered, true);
      this.callback({ getEntries: () => [{ startTime: 100, url: 'secret' }] });
    }
    takeRecords() { return [{ startTime: 350.8, element: 'private' }]; }
    disconnect() {}
  }
  const options = { endpoint: '/api/app/journey-timing', platform: 'android', release: 'd'.repeat(40) };
  function run(observer) {
    vm.runInNewContext(code+'\nobservePageLcp(options); observePageLcp(options);', {
      PerformanceObserver: observer, crypto: { randomUUID }, window, document, options,
      fetch: async (url, init) => { posts.push({ url, ...init }); }
    });
  }
  run(PerformanceObserver);
  window.dispatchEvent(new Event('pointerdown'));
  window.dispatchEvent(new Event('pagehide'));
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0].body)[0].lcpMs, 351);
  assert.equal(posts[0].credentials, 'omit');
  assert.equal(posts[0].referrerPolicy, 'no-referrer');
  assert.doesNotMatch(posts[0].body, /secret|private/);
  run(undefined);
  assert.equal(JSON.parse(posts[1].body)[0].lcpMs, 'unsupported');
  document.visibilityState = 'hidden';
  run(PerformanceObserver);
  window.dispatchEvent(new Event('pagehide'));
  assert.equal(posts.length, 2);
});
