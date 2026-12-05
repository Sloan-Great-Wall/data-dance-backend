const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { observeAccountLogin, measureAccountPhase } = require('../../src/middlewares/loginTiming');
const { requestIdMiddleware } = require('../../src/middlewares/requestIdMiddleware');

test('account timing links only the claimed anonymous flow to each independent server request', async () => {
  const flow = randomUUID();
  for (const finished of [true, false]) {
    const req = { body: { flow: finished ? flow : 'private-text', idToken: 'private-token' }, headers: { 'x-request-id': flow } };
    const res = Object.assign(new EventEmitter(), { locals: {}, set() {}, statusCode: 429, writableFinished: finished });
    const calls = [];
    requestIdMiddleware(req, res, () => {});
    observeAccountLogin((event, fields) => calls.push({ event, fields }))(req, res, () => {});
    assert.equal(await measureAccountPhase(res, 'accountResolveMs', () => 123), 123);
    const error = new Error('private-error');
    await assert.rejects(measureAccountPhase(res, 'tokenVerifyMs', () => { throw error; }), e => e === error);
    res.emit(finished ? 'finish' : 'close');
    res.emit('close');
    assert.deepEqual(calls.map(c => c.event), ['wallet_account_received', 'wallet_account_result']);
    const row = calls[1].fields;
    assert.notEqual(row.reqId, flow);
    assert.equal(row.flow, finished ? flow : undefined);
    assert.equal(row.status, finished ? 429 : undefined);
    assert.equal(row.disconnected, finished ? undefined : true);
    for (const key of ['tokenVerifyMs', 'accountResolveMs', 'elapsedMs']) assert.ok(Number.isInteger(row[key]));
    assert.doesNotMatch(JSON.stringify(calls), /private/);
  }
});
