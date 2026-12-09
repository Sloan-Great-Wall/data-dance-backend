const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installMockPrisma } = require('../helpers/mockPrisma');
const prisma = installMockPrisma();
const { DATA_LICENCE_POLICY_VERSION } = require('../../src/constants/dataLicence');
const service = require('../../src/services/crawlerService');
const { uploadData, createCrawlerTask, getCrawlerTasks } = require('../../src/controllers/crawlerController');

const order = (host = 'deliveroo.co.uk', path = '/orders') => ({
  source: 'deliveroo', type: 'order', payload: { title: 'Lunch', orderId: 'UK-123456' },
  metadata: { sourceUrl: `https://${host}${path}` }
});

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; }
  };
}

function permitUpload(t) {
  t.mock.method(prisma.dataLicenceConsent, 'findUnique', async () => ({ policyVersion: DATA_LICENCE_POLICY_VERSION }));
  t.mock.method(prisma.crawlerData, 'count', async () => 0);
}

test('Deliveroo opens UK orders and accepts previous .com orders', () => {
  assert.equal(service.getTaskTemplate('deliveroo').origin, 'https://deliveroo.co.uk');
  for (const host of ['deliveroo.co.uk', 'www.deliveroo.co.uk', 'deliveroo.com']) {
    assert.deepEqual(service.validateDataItem(order(host)).errors, []);
  }
  for (const item of [order('other.example'), order('deliveroo.co.uk','/menu'), order('deliveroo.co.uk.example')]) {
    assert.ok(service.validateDataItem(item).errors.length);
  }
});

test('a mixed receipt reconciles all items and maps service decisions to submitted positions', async t => {
  permitUpload(t);
  t.mock.method(service, 'uploadCrawlerData', async rows => {
    assert.equal(rows.length, 3);
    return { uploadedCount: 1, pointsEarned: 10, duplicatesCount: 1, duplicateDetails: [
      { index: 1, reason: 'duplicate_data' }, { index: 2, reason: 'not_own_record' }
    ] };
  });
  const res = response();
  await uploadData({ user: { id: 'fixture' }, body: [null, order(), order(), order()] }, res);
  const d = res.body.data;
  assert.equal(res.statusCode, 200);
  assert.deepEqual([d.submittedCount, d.uploadedCount, d.duplicatesCount, d.rejectedCount], [4, 1, 1, 2]);
  assert.deepEqual(d.rejectedDetails.map(x => [x.index, x.reason]), [[0, 'validation_error'], [3, 'not_own_record']]);
  assert.deepEqual(d.duplicateDetails.map(x => x.index), [2, 3]);
});

test('a fully duplicate batch reports zero new records', async t => {
  permitUpload(t);
  t.mock.method(service, 'uploadCrawlerData', async () => ({
    uploadedCount: 0, duplicatesCount: 2, pointsEarned: 0,
    duplicateDetails: [0, 1].map(index => ({ index, reason: 'duplicate_data' }))
  }));
  const res = response();
  await uploadData({ user: { id: 'fixture' }, body: { data: [order(), order()] } }, res);
  const d = res.body.data;
  assert.deepEqual([d.submittedCount, d.uploadedCount, d.duplicatesCount, d.rejectedCount, d.pointsEarned], [2, 0, 2, 0, 0]);
});

test('unavailable Discord tasks remain visible while creation and uploads are declined', async t => {
  permitUpload(t);
  t.mock.method(service, 'getCrawlerTasks', async () => ({ tasks: [{ id: 'fixture', source: 'discord' }], pagination: {} }));
  const req = { user: { id:'fixture' }, query: {}, body: { source: 'discord' } };
  const listed = response();
  await getCrawlerTasks(req, listed);
  assert.equal(listed.body.data.tasks[0].available, false);
  const created = response();
  await createCrawlerTask(req, created);
  assert.equal(created.statusCode, 409);
  assert.equal(created.body.code, 'source_unavailable');
  const uploaded = response();
  await uploadData(req, uploaded);
  assert.equal(uploaded.statusCode, 400);
  assert.deepEqual(uploaded.body.data.rejectedDetails.map(x => [x.index, x.reason]), [[0, 'source_unavailable']]);
  assert.match(uploaded.body.details[0], /Item 1/);
});

test('a batch blocked entirely on the reviewer returns a retryable HTTP response', async t => {
  permitUpload(t);
  t.mock.method(service, 'uploadCrawlerData', async () => ({
    uploadedCount: 0, duplicatesCount: 0, pointsEarned: 0,
    duplicateDetails: [{ index: 0, reason: 'quality_review_unavailable', retryable: true }]
  }));
  const res = response();
  await uploadData({ user: { id: 'fixture' }, body: [order()] }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'quality_review_unavailable');
  assert.equal(res.body.data.rejectedDetails[0].retryable, true);
});
