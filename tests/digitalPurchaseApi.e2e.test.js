// These API-level checks deliberately run without connecting to the configured database.
// Full purchase grants require an isolated MongoDB and Apple/Google sandbox fixtures.
process.env.NODE_ENV = 'test';
process.env.PURCHASE_PROOF_ENCRYPTION_KEY = Buffer.alloc(32, 23).toString('base64');
process.env.APPLE_IAP_ENABLED = 'true';
process.env.GOOGLE_PLAY_BILLING_ENABLED = 'true';

const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const app = require('../src/app');
const { JWT_SECRET } = require('../src/config/env.config');
const { closeQueuesAndWorkers } = require('../src/queues');
const SubscriptionPlan = require('../src/modules/subscription/plan.model');
const CoinPackage = require('../src/modules/subscription/coins/coinPackage.model');
const applePurchaseService = require('../src/modules/subscription/purchase/apple.service');
const googlePurchaseService = require('../src/modules/subscription/purchase/google.service');
const digitalPurchaseAdminService = require('../src/modules/admin/subscription/digitalPurchaseAdmin.service');

after(async () => {
  await closeQueuesAndWorkers();
  await mongoose.disconnect();
  // The shared Express app loads long-lived queue/socket handles; this suite owns no server and closes them above.
  setTimeout(() => process.exit(process.exitCode || 0), 300);
});

const userToken = jwt.sign({ id: new mongoose.Types.ObjectId().toString(), role: 'user' }, JWT_SECRET, { expiresIn: '5m' });
const adminToken = jwt.sign({ id: new mongoose.Types.ObjectId().toString(), role: 'admin', isAdmin: true }, JWT_SECRET, { expiresIn: '5m' });

const makeCatalogQuery = (values) => ({ sort: async () => values });

test('Digital purchase API routes enforce platform, payload, and authentication contracts', async (t) => {
  await t.test('invalid native catalog platforms fail before any database query', async () => {
    const plans = await request(app).get('/api/subscription/plans?platform=windows');
    const packages = await request(app).get('/api/coins/packages?platform=web');
    assert.equal(plans.status, 400);
    assert.equal(packages.status, 400);
  });

  await t.test('platform catalogs return only configured SKUs and platform pricing', async () => {
    const originalPlanFind = SubscriptionPlan.find;
    const originalCoinFind = CoinPackage.find;
    SubscriptionPlan.find = () => makeCatalogQuery([{
      _id: 'plan_plus', code: 'plus', isActive: true, displayOrder: 1,
      pricing: [
        { durationMonths: 1, price: 299, platforms: { android: { price: 299, currency: 'INR', productId: 'plus_m' }, ios: { price: 399, currency: 'INR', productId: 'plus.monthly' } } },
        { durationMonths: 3, price: 799, platforms: { android: { price: 749, currency: 'INR', productId: 'plus_q' }, ios: { productId: '' } } },
      ],
      toObject() { return { ...this, pricing: this.pricing.map((tier) => ({ ...tier, platforms: { ...tier.platforms } })) }; },
    }]);
    CoinPackage.find = () => makeCatalogQuery([
      { _id: 'coin_android', name: 'Android pack', coins: 500, price: 199, currency: 'INR', isActive: true, platforms: { android: { price: 149, currency: 'INR', productId: 'coins_500' }, ios: { productId: '' } } },
      { _id: 'coin_unmapped', name: 'Unmapped pack', coins: 100, price: 49, currency: 'INR', isActive: true, platforms: { android: { productId: '' } } },
    ]);
    try {
      const plans = await request(app).get('/api/subscription/plans?platform=ios');
      const packages = await request(app).get('/api/coins/packages?platform=android');
      assert.equal(plans.status, 200);
      assert.equal(plans.body.data.length, 1);
      assert.equal(plans.body.data[0].pricing.length, 1);
      assert.equal(plans.body.data[0].pricing[0].price, 399);
      assert.deepEqual(Object.keys(plans.body.data[0].pricing[0].platforms), ['ios']);
      assert.equal(packages.status, 200);
      assert.equal(packages.body.data.length, 1);
      assert.equal(packages.body.data[0].price, 149);
      assert.equal(packages.body.data[0].platforms.android.productId, 'coins_500');
    } finally {
      SubscriptionPlan.find = originalPlanFind;
      CoinPackage.find = originalCoinFind;
    }
  });

  await t.test('purchase verification and account binding require an end-user token', async () => {
    const account = await request(app).get('/api/subscription/google/account-id');
    const verify = await request(app).post('/api/subscription/google/purchases/verify').send({
      productType: 'coin_pack', productId: 'test_pack', purchaseToken: 'test_purchase_token_12345678901234567890',
    });
    assert.equal(account.status, 401);
    assert.equal(verify.status, 401);
  });

  await t.test('native verify routes reject malformed payloads after authentication', async () => {
    const apple = await request(app).post('/api/subscription/apple/purchases/verify')
      .set('Authorization', `Bearer ${userToken}`).send({ productType: 'subscription' });
    const google = await request(app).post('/api/subscription/google/purchases/verify')
      .set('Authorization', `Bearer ${userToken}`).send({ productType: 'coin_pack', productId: 'coins_1' });
    const restore = await request(app).post('/api/subscription/apple/restore')
      .set('Authorization', `Bearer ${userToken}`).send({ signedTransactions: [] });
    assert.equal(apple.status, 400);
    assert.equal(google.status, 400);
    assert.equal(restore.status, 400);
  });

  await t.test('valid native verify requests reach the provider services for the signed-in user', async () => {
    const originalAppleVerify = applePurchaseService.verifyPurchase;
    const originalGoogleVerify = googlePurchaseService.verifyPurchase;
    let appleCall;
    let googleCall;
    applePurchaseService.verifyPurchase = async (userId, payload) => { appleCall = { userId, payload }; return { success: true, purchaseId: 'apple-ledger-id' }; };
    googlePurchaseService.verifyPurchase = async (userId, payload) => { googleCall = { userId, payload }; return { success: true, purchaseId: 'google-ledger-id' }; };
    try {
      const applePayload = { productType: 'subscription', signedTransactionInfo: 'signed-transaction-proof-12345' };
      const googlePayload = { productType: 'coin_pack', productId: 'coins_500', purchaseToken: 'purchase_token_synthetic_1234567890' };
      const apple = await request(app).post('/api/subscription/apple/purchases/verify').set('Authorization', `Bearer ${userToken}`).send(applePayload);
      const google = await request(app).post('/api/subscription/google/purchases/verify').set('Authorization', `Bearer ${userToken}`).send(googlePayload);
      assert.equal(apple.status, 200);
      assert.equal(google.status, 200);
      assert.equal(appleCall.userId, jwt.verify(userToken, JWT_SECRET).id);
      assert.deepEqual(appleCall.payload, applePayload);
      assert.deepEqual(googleCall.payload, googlePayload);
    } finally {
      applePurchaseService.verifyPurchase = originalAppleVerify;
      googlePurchaseService.verifyPurchase = originalGoogleVerify;
    }
  });

  await t.test('provider notification routes reject malformed callback bodies', async () => {
    const apple = await request(app).post('/api/subscription/apple/notifications').send({});
    const google = await request(app).post('/api/subscription/google/notifications').send({ message: {} });
    assert.equal(apple.status, 400);
    assert.equal(google.status, 400);
  });

  await t.test('admin ledger endpoints reject non-admin access and invalid IDs', async () => {
    const unauthorized = await request(app).get('/api/admin/subscription/digital-purchases');
    const forbidden = await request(app).get('/api/admin/subscription/digital-purchases')
      .set('Authorization', `Bearer ${userToken}`);
    const invalidDetails = await request(app).get('/api/admin/subscription/digital-purchases/not-an-object-id')
      .set('Authorization', `Bearer ${adminToken}`);
    const invalidReconcile = await request(app).post('/api/admin/subscription/digital-purchases/not-an-object-id/reconcile')
      .set('Authorization', `Bearer ${adminToken}`).send({});
    assert.equal(unauthorized.status, 401);
    assert.equal(forbidden.status, 403);
    assert.equal(invalidDetails.status, 400);
    assert.equal(invalidReconcile.status, 400);
  });
});

test('purchase proof AES-256-GCM encryption round trips and rejects tampering', () => {
  const proofCrypto = require('../src/modules/subscription/purchase/purchaseProofCrypto');
  const proof = 'synthetic-purchase-proof-never-a-real-store-token';
  const encrypted = proofCrypto.encryptPurchaseProof(proof);
  assert.notEqual(encrypted, proof);
  assert.equal(proofCrypto.decryptPurchaseProof(encrypted), proof);
  const parts = encrypted.split(':');
  parts[3] = Buffer.from('tampered').toString('base64');
  assert.throws(() => proofCrypto.decryptPurchaseProof(parts.join(':')));
});
