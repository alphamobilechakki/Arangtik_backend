process.env.NODE_ENV = 'test';
process.env.PURCHASE_PROOF_ENCRYPTION_KEY = Buffer.alloc(32, 23).toString('base64');
process.env.GOOGLE_PLAY_BILLING_ENABLED = 'true';
process.env.GOOGLE_PLAY_PACKAGE_NAME = 'com.example.arangtik';
process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_BASE64 = 'synthetic-service-account';
process.env.INDIA_USER_CHOICE_BILLING_ENABLED = 'true';
process.env.INDIA_SUBSCRIPTION_GST_RATE_PERCENT = '18';
process.env.RAZORPAY_KEY_ID = 'rzp_test_synthetic';
process.env.RAZORPAY_KEY_SECRET = 'synthetic-razorpay-secret';

const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const app = require('../src/app');
const { JWT_SECRET } = require('../src/config/env.config');
const { closeQueuesAndWorkers } = require('../src/queues');
const razorpayConfig = require('../src/config/razorpay.config');
const SubscriptionPlan = require('../src/modules/subscription/plan.model');
const UserSubscription = require('../src/modules/subscription/userSubscription.model');
const purchaseService = require('../src/modules/subscription/purchase/purchase.service');
const googleProvider = require('../src/modules/subscription/purchase/providers/google.provider');
const indiaAlternativeBillingService = require('../src/modules/subscription/purchase/indiaAlternativeBilling.service');
const DigitalPurchase = require('../src/modules/subscription/purchase/purchase.model');
const proofCrypto = require('../src/modules/subscription/purchase/purchaseProofCrypto');

after(async () => {
  await closeQueuesAndWorkers();
  await mongoose.disconnect();
  setTimeout(() => process.exit(process.exitCode || 0), 300);
});

const userId = new mongoose.Types.ObjectId().toString();
const userToken = jwt.sign({ id: userId, role: 'user' }, JWT_SECRET, { expiresIn: '5m' });
const authHeader = { Authorization: `Bearer ${userToken}` };
const externalTransactionToken = 'synthetic_google_external_transaction_token_123';

const restore = (object, methods) => {
  for (const [name, original] of Object.entries(methods)) object[name] = original;
};

test('India alternative billing API flow uses Razorpay and reports the external transaction', async (t) => {
  await t.test('order endpoint validates auth and checkout billing details', async () => {
    const unauthorized = await request(app).post('/api/subscription/india-alternative/create-order').send({});
    const invalidState = await request(app).post('/api/subscription/india-alternative/create-order')
      .set(authHeader)
      .send({ planCode: 'plus', durationMonths: 1, externalTransactionToken, administrativeArea: 'Atlantis' });
    assert.equal(unauthorized.status, 401);
    assert.equal(invalidState.status, 400);
  });

  await t.test('creates an Android Razorpay order without increasing the GST-inclusive package price', async (t) => {
    const originalPlanFindOne = SubscriptionPlan.findOne;
    const originalSubscriptionCreate = UserSubscription.create;
    const originalPurchaseCreate = purchaseService.createPending;
    const originalRazorpay = razorpayConfig.getRazorpayInstance();
    let ledgerData;
    let orderRequest;
    const planId = new mongoose.Types.ObjectId();
    const plan = {
      _id: planId,
      code: 'plus',
      name: 'Plus',
      isActive: true,
      pricing: [{ durationMonths: 1, platforms: { android: { price: 118, currency: 'INR', productId: 'plus_monthly' } } }],
      limits: { wardrobes: 5, coins: 0 },
    };
    SubscriptionPlan.findOne = async () => plan;
    UserSubscription.create = async (data) => ({ ...data, _id: new mongoose.Types.ObjectId() });
    purchaseService.createPending = async (data) => { ledgerData = data; return { _id: new mongoose.Types.ObjectId() }; };
    razorpayConfig.setRazorpayInstance({
      orders: { create: async (data) => { orderRequest = data; return { id: 'order_alt_001', amount: data.amount, currency: data.currency }; } },
    });

    t.after(() => {
      SubscriptionPlan.findOne = originalPlanFindOne;
      UserSubscription.create = originalSubscriptionCreate;
      purchaseService.createPending = originalPurchaseCreate;
      razorpayConfig.setRazorpayInstance(originalRazorpay);
    });

    const response = await request(app).post('/api/subscription/india-alternative/create-order')
      .set(authHeader)
      .send({ planCode: 'plus', durationMonths: 1, externalTransactionToken, administrativeArea: 'Maharashtra' });

    assert.equal(response.status, 201);
    assert.equal(response.body.data.amount, 11800);
    assert.deepEqual(response.body.data.tax, {
      includedInPrice: true,
      ratePercent: 18,
      preTaxAmountPaise: 10000,
      taxAmountPaise: 1800,
      totalAmountPaise: 11800,
    });
    assert.equal(orderRequest.amount, 11800);
    assert.equal(ledgerData.platform, 'android');
    assert.equal(ledgerData.indiaAlternativeBilling.administrativeArea, 'MAHARASHTRA');
    assert.notEqual(ledgerData.indiaAlternativeBilling.externalTransactionTokenEncrypted, externalTransactionToken);
    assert.equal(proofCrypto.decryptPurchaseProof(ledgerData.indiaAlternativeBilling.externalTransactionTokenEncrypted), externalTransactionToken);
  });

  await t.test('verify rejects bad signatures and uncaptured or mismatched Razorpay payments', async (t) => {
    const originals = {
      getByOrder: purchaseService.getByOrder,
      razorpay: razorpayConfig.getRazorpayInstance(),
    };
    const orderId = 'order_alt_002';
    const paymentId = 'pay_alt_002';
    purchaseService.getByOrder = async () => ({
      _id: new mongoose.Types.ObjectId(),
      userId,
      platform: 'android',
      amountPaid: 118,
      indiaAlternativeBilling: { program: 'user_choice' },
    });
    razorpayConfig.setRazorpayInstance({ payments: { fetch: async () => ({ status: 'authorized', order_id: orderId, amount: 11800, currency: 'INR' }) } });
    t.after(() => {
      purchaseService.getByOrder = originals.getByOrder;
      razorpayConfig.setRazorpayInstance(originals.razorpay);
    });

    const signature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${paymentId}`).digest('hex');
    const forged = await request(app).post('/api/subscription/india-alternative/verify')
      .set(authHeader).send({ razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: 'forged' });
    const uncaptured = await request(app).post('/api/subscription/india-alternative/verify')
      .set(authHeader).send({ razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: signature });

    assert.equal(forged.status, 400);
    assert.equal(uncaptured.status, 409);
  });

  await t.test('captured payment activates the subscription and reports Google transaction fields', async (t) => {
    const originals = {
      getByOrder: purchaseService.getByOrder,
      markVerified: purchaseService.markVerified,
      fulfillOnce: purchaseService.fulfillOnce,
      subscriptionFindOne: UserSubscription.findOne,
      subscriptionFindOneAndUpdate: UserSubscription.findOneAndUpdate,
      razorpay: razorpayConfig.getRazorpayInstance(),
      reportPurchase: indiaAlternativeBillingService.reportPurchase,
    };
    const orderId = 'order_alt_003';
    const paymentId = 'pay_alt_003';
    const subscriptionId = new mongoose.Types.ObjectId();
    const purchase = {
      _id: new mongoose.Types.ObjectId(),
      userId,
      platform: 'android',
      providerOrderId: orderId,
      amountPaid: 118,
      linkedSubscriptionId: subscriptionId,
      indiaAlternativeBilling: { program: 'user_choice' },
    };
    const pendingSubscription = {
      _id: subscriptionId,
      userId,
      planId: new mongoose.Types.ObjectId(),
      planCode: 'plus',
      planName: 'Plus',
      durationMonths: 1,
      status: 'pending',
      planSnapshot: { limits: { wardrobes: 5, coins: 0 } },
      limitsSnapshot: { coins: 0 },
    };
    const activeSubscription = { ...pendingSubscription, status: 'active', expiresAt: new Date(Date.now() + 86400000) };
    let reportCalled = false;
    purchaseService.getByOrder = async () => purchase;
    purchaseService.markVerified = async () => purchase;
    purchaseService.fulfillOnce = async (_id, fulfill) => ({
      fulfillmentResult: await fulfill(purchase),
      alreadyProcessed: false,
      inProgress: false,
    });
    UserSubscription.findOne = async () => pendingSubscription;
    UserSubscription.findOneAndUpdate = async () => activeSubscription;
    UserSubscription.findById = async () => activeSubscription;
    razorpayConfig.setRazorpayInstance({
      payments: { fetch: async () => ({ status: 'captured', order_id: orderId, amount: 11800, currency: 'INR', created_at: 1700000000 }) },
    });
    indiaAlternativeBillingService.reportPurchase = async () => {
      reportCalled = true;
      return { status: 'reported', externalTransactionId: 'ar_synthetic' };
    };
    t.after(() => {
      purchaseService.getByOrder = originals.getByOrder;
      purchaseService.markVerified = originals.markVerified;
      purchaseService.fulfillOnce = originals.fulfillOnce;
      UserSubscription.findOne = originals.subscriptionFindOne;
      UserSubscription.findOneAndUpdate = originals.subscriptionFindOneAndUpdate;
      razorpayConfig.setRazorpayInstance(originals.razorpay);
      indiaAlternativeBillingService.reportPurchase = originals.reportPurchase;
    });

    const signature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${paymentId}`).digest('hex');
    const response = await request(app).post('/api/subscription/india-alternative/verify')
      .set(authHeader)
      .send({ razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: signature });

    assert.equal(response.status, 200);
    assert.equal(response.body.data.subscription.status, 'active');
    assert.equal(response.body.data.googleReporting.status, 'reported');
    assert.equal(reportCalled, true);
  });
});

test('Google external transaction report sends the stored GST split and state', async (t) => {
  const originals = {
    findOneAndUpdate: DigitalPurchase.findOneAndUpdate,
    findById: DigitalPurchase.findById,
    updateOne: DigitalPurchase.updateOne,
    createExternalTransaction: googleProvider.createExternalTransaction,
    getExternalTransaction: googleProvider.getExternalTransaction,
  };
  const purchase = {
    _id: 'syntheticpurchaseid123',
    status: 'fulfilled',
    currency: 'INR',
    purchasedAt: new Date('2026-01-02T03:04:05.000Z'),
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    indiaAlternativeBilling: {
      program: 'user_choice',
      reportingStatus: 'pending',
      externalTransactionTokenEncrypted: proofCrypto.encryptPurchaseProof(externalTransactionToken),
      preTaxAmountPaise: 10000,
      taxAmountPaise: 1800,
      administrativeArea: 'MAHARASHTRA',
      reportingAttempts: 0,
    },
  };
  let reported;
  DigitalPurchase.findOneAndUpdate = () => ({ select: async () => purchase });
  DigitalPurchase.findById = async () => purchase;
  DigitalPurchase.updateOne = async () => ({ modifiedCount: 1 });
  googleProvider.createExternalTransaction = async (id, payload) => { reported = { id, payload }; return {}; };
  googleProvider.getExternalTransaction = async () => null;
  t.after(() => {
    restore(DigitalPurchase, {
      findOneAndUpdate: originals.findOneAndUpdate,
      findById: originals.findById,
      updateOne: originals.updateOne,
    });
    restore(googleProvider, {
      createExternalTransaction: originals.createExternalTransaction,
      getExternalTransaction: originals.getExternalTransaction,
    });
  });

  const result = await indiaAlternativeBillingService.reportPurchase(purchase._id);
  assert.equal(result.status, 'reported');
  assert.equal(reported.payload.originalPreTaxAmount.priceMicros, '100000000');
  assert.equal(reported.payload.originalTaxAmount.priceMicros, '18000000');
  assert.equal(reported.payload.recurringTransaction.externalTransactionToken, externalTransactionToken);
  assert.equal(reported.payload.recurringTransaction.externalSubscription.subscriptionType, 'PREPAID');
  assert.deepEqual(reported.payload.userTaxAddress, { regionCode: 'IN', administrativeArea: 'MAHARASHTRA' });
});
