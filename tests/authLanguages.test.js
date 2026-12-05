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

test('Auth preferredLanguage APIs — Signup (verify-otp), Get Profile & Update Profile', async (t) => {
  await connectDB();

  const uniqueSuffix = String(Date.now()).slice(-6);
  const phone1 = `919001${uniqueSuffix}`;
  const phone2 = `919002${uniqueSuffix}`;
  const testPhones = [phone1, phone2];

  let token1 = '';
  let user1Id = '';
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

  const seedOtp = async (phone, otp = '4321') => {
    await Otp.deleteMany({ phone });
    await Otp.create({
      phone,
      otp,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000),
    });
    return otp;
  };

  t.after(async () => {
    await User.deleteMany({ phone: { $in: testPhones } });
    await Otp.deleteMany({ phone: { $in: testPhones } });
    await closeQueuesAndWorkers();
    await mongoose.disconnect();
    setTimeout(() => process.exit(hasFailure ? 1 : 0), 300);
  });

  await step('1. POST /api/auth/verify-otp — saves trimmed preferredLanguage on signup', async () => {
    const otp = await seedOtp(phone1);

    const res = await request(app)
      .post('/api/auth/verify-otp')
      .send({
        phone: phone1,
        otp,
        name: 'Lang Test User 1',
        preferredLanguage: ' hi ',
      });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.message, 'Authentication successful');
    assert.equal(res.body.data.isNewUser, true);
    assert.ok(res.body.data.token);
    assert.equal(res.body.data.user.preferredLanguage, 'hi');

    token1 = res.body.data.token;
    user1Id = res.body.data.user._id;

    const dbUser = await User.findById(user1Id);
    assert.ok(dbUser);
    assert.equal(dbUser.preferredLanguage, 'hi');
  });

  await step('2. POST /api/auth/verify-otp — defaults preferredLanguage to "en" when omitted on signup', async () => {
    const otp = await seedOtp(phone2);

    const res = await request(app)
      .post('/api/auth/verify-otp')
      .send({
        phone: phone2,
        otp,
        name: 'Lang Test User 2',
      });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.isNewUser, true);
    assert.equal(res.body.data.user.preferredLanguage, 'en');

    const dbUser = await User.findById(res.body.data.user._id);
    assert.ok(dbUser);
    assert.equal(dbUser.preferredLanguage, 'en');
  });

  await step('3. POST /api/auth/verify-otp — updates preferredLanguage for existing user when provided', async () => {
    const otp = await seedOtp(phone2, '5678');

    const res = await request(app)
      .post('/api/auth/verify-otp')
      .send({
        phone: phone2,
        otp,
        preferredLanguage: ' fr ',
      });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.isNewUser, false);
    assert.equal(res.body.data.user.preferredLanguage, 'fr');

    const dbUser = await User.findOne({ phone: phone2 });
    assert.equal(dbUser.preferredLanguage, 'fr');
  });

  await step('4. GET /api/auth/profile — returns saved preferredLanguage', async () => {
    const res = await request(app)
      .get('/api/auth/profile')
      .set('Authorization', `Bearer ${token1}`);

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.preferredLanguage, 'hi');
  });

  await step('5. PATCH /api/auth/profile — updates and trims preferredLanguage', async () => {
    const res = await request(app)
      .patch('/api/auth/profile')
      .set('Authorization', `Bearer ${token1}`)
      .send({ preferredLanguage: ' gu ' });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.message, 'Profile updated successfully');
    assert.equal(res.body.data.preferredLanguage, 'gu');

    const dbUser = await User.findById(user1Id);
    assert.equal(dbUser.preferredLanguage, 'gu');
  });

  await step('6. PATCH /api/auth/profile — ignores empty or null preferredLanguage without overwriting', async () => {
    const resEmpty = await request(app)
      .patch('/api/auth/profile')
      .set('Authorization', `Bearer ${token1}`)
      .send({ preferredLanguage: '   ' });

    assert.equal(resEmpty.status, 200);
    assert.equal(resEmpty.body.data.preferredLanguage, 'gu');

    const resNull = await request(app)
      .patch('/api/auth/profile')
      .set('Authorization', `Bearer ${token1}`)
      .send({ preferredLanguage: null });

    assert.equal(resNull.status, 200);
    assert.equal(resNull.body.data.preferredLanguage, 'gu');

    const dbUser = await User.findById(user1Id);
    assert.equal(dbUser.preferredLanguage, 'gu');
  });

  await step('7. PATCH /api/auth/profile — returns 401 without Authorization token', async () => {
    const res = await request(app)
      .patch('/api/auth/profile')
      .send({ preferredLanguage: 'hi' });

    assert.equal(res.status, 401);
    assert.equal(res.body.success, false);
  });
});
