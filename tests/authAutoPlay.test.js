require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');

const app = require('../src/app');
const connectDB = require('../src/config/db.config');
const User = require('../src/modules/auth/user.model');
const Otp = require('../src/modules/auth/otp.model');
const { closeQueuesAndWorkers } = require('../src/queues');

test('Auth autoPlay APIs — verify-otp, GET /api/auth/profile & PATCH /api/auth/profile', async (t) => {
  await connectDB();

  const uniqueSuffix = String(Date.now()).slice(-6);
  const phone = `919009${uniqueSuffix}`;

  let token = '';
  let hasFailure = false;

  const step = async (name, fn) => {
    await t.test(name, async () => {
      try {
        await fn();
      } catch (err) {
        hasFailure = true;
        throw err;
      }
    });
  };

  t.after(async () => {
    await User.deleteMany({ phone });
    await Otp.deleteMany({ phone });
    await closeQueuesAndWorkers();
    await mongoose.disconnect();
    setTimeout(() => process.exit(hasFailure ? 1 : 0), 300);
  });

  await step('1. POST /api/auth/verify-otp — returns autoPlay: true by default', async () => {
    await Otp.deleteMany({ phone });
    await Otp.create({
      phone,
      otp: '4321',
      expiresAt: new Date(Date.now() + 5 * 60 * 1000),
    });

    const res = await request(app)
      .post('/api/auth/verify-otp')
      .send({ phone, otp: '4321', name: 'AutoPlay Tester' });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.user.autoPlay, true);
    token = res.body.data.token;
  });

  await step('2. GET /api/auth/profile — returns user with autoPlay: true', async () => {
    const res = await request(app)
      .get('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`);

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.autoPlay, true);
  });

  await step('3. PATCH /api/auth/profile — updates autoPlay to false (JSON boolean)', async () => {
    const res = await request(app)
      .patch('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ autoPlay: false });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.autoPlay, false);

    const getRes = await request(app)
      .get('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`);

    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.data.autoPlay, false);
  });

  await step('4. PATCH /api/auth/profile — updates autoPlay to true via multipart string & rejects invalid value', async () => {
    const res = await request(app)
      .patch('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .field('autoPlay', 'true');

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.autoPlay, true);

    const badRes = await request(app)
      .patch('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ autoPlay: 'invalid' });

    assert.equal(badRes.status, 400);
    assert.equal(badRes.body.success, false);
  });
});
