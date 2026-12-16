require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const { JWT_SECRET } = require('../src/config/env.config');
const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/arangtik';

test('Admin Prompt APIs are protected, paginated, and report collection analytics', async (t) => {
  if (mongoose.connection.readyState === 0) await mongoose.connect(MONGO_URI, { dbName: 'arangtik' });

  const adminToken = jwt.sign(
    { id: new mongoose.Types.ObjectId().toString(), role: 'admin', isAdmin: true },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  const userToken = jwt.sign(
    { id: new mongoose.Types.ObjectId().toString(), role: 'user' },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  const adminRequest = (path) => request(app).get(path).set('Authorization', `Bearer ${adminToken}`);

  t.after(async () => {
    await require('../src/queues').closeQueuesAndWorkers();
    await mongoose.disconnect();
    setTimeout(() => process.exit(0), 100);
  });

  await t.test('rejects missing or non-admin credentials', async () => {
    const missing = await request(app).get('/api/admin/prompt/cloth');
    const regularUser = await request(app)
      .get('/api/admin/prompt/cloth')
      .set('Authorization', `Bearer ${userToken}`);
    assert.equal(missing.status, 401);
    assert.equal(regularUser.status, 403);
  });

  for (const [feature, collectionName] of [
    ['cloth', 'cloth_prompts'],
    ['jewellery', 'jewellery_prompts'],
    ['tryon', 'tryon_prompts'],
  ]) {
    await t.test(`lists ${collectionName} with pagination`, async () => {
      const expectedTotal = await mongoose.connection.collection(collectionName).countDocuments({});
      const response = await adminRequest(`/api/admin/prompt/${feature}?page=1&limit=2`);
      assert.equal(response.status, 200);
      assert.equal(response.body.success, true);
      assert.ok(Array.isArray(response.body.data.records));
      assert.ok(response.body.data.records.length <= 2);
      assert.deepEqual(response.body.data.pagination, {
        total: expectedTotal,
        page: 1,
        limit: 2,
        totalPages: Math.ceil(expectedTotal / 2),
      });
    });
  }

  await t.test('rejects invalid pagination parameters', async () => {
    const invalidPage = await adminRequest('/api/admin/prompt/cloth?page=0');
    const invalidLimit = await adminRequest('/api/admin/prompt/cloth?limit=101');
    assert.equal(invalidPage.status, 400);
    assert.equal(invalidLimit.status, 400);
  });

  await t.test('returns analytics for all three prompt collections', async () => {
    const response = await adminRequest('/api/admin/prompt/analytics');
    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.data.collections.length, 3);

    const expectedNames = ['cloth_prompts', 'jewellery_prompts', 'tryon_prompts'];
    for (const item of response.body.data.collections) {
      assert.ok(expectedNames.includes(item.collection));
      assert.equal(typeof item.total, 'number');
      assert.ok(Array.isArray(item.byKind));
      assert.ok(Array.isArray(item.byStage));
      assert.ok(Array.isArray(item.byProvider));
      assert.equal(item.total, await mongoose.connection.collection(item.collection).countDocuments({}));
    }
    assert.equal(
      response.body.data.total,
      response.body.data.collections.reduce((total, item) => total + item.total, 0)
    );
  });

  await t.test('returns protected OpenAI usage metrics and validates the date range', async () => {
    const missing = await request(app).get('/api/admin/prompt/usage?days=30');
    assert.equal(missing.status, 401);

    const invalidRange = await adminRequest('/api/admin/prompt/usage?days=365');
    assert.equal(invalidRange.status, 400);

    const response = await adminRequest('/api/admin/prompt/usage?days=all');
    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.data.days, 'all');
    assert.equal(typeof response.body.data.totalCalls, 'number');
    assert.ok(Array.isArray(response.body.data.rows));
    assert.ok(Array.isArray(response.body.data.dailyTrend));
    assert.deepEqual(response.body.data.dailyTrend, [...response.body.data.dailyTrend].sort((a, b) => a.date.localeCompare(b.date)));
    assert.ok(response.body.data.dailyTrend.reduce((total, item) => total + item.calls, 0) <= response.body.data.totalCalls);
    for (const item of response.body.data.dailyTrend) {
      assert.match(item.date, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(typeof item.calls, 'number');
      assert.ok(item.estimatedCostUsd === null || typeof item.estimatedCostUsd === 'number');
    }
    for (const row of response.body.data.rows) {
      assert.ok(['cloth', 'jewellery', 'tryon'].includes(row.feature));
      assert.equal(typeof row.calls, 'number');
      assert.ok(['recorded', 'estimated', 'unavailable'].includes(row.costSource));
      assert.ok(row.estimatedCostUsd === null || typeof row.estimatedCostUsd === 'number');
    }
  });
});
