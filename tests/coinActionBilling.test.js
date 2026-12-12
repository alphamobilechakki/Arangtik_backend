const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');

const { JWT_SECRET, RAZORPAY_KEY_SECRET } = require('../src/config/env.config');
const { errorHandler } = require('../src/middlewares/error.middleware');
const CoinActionPrice = require('../src/modules/subscription/coins/coinActionPrice.model');
const coinService = require('../src/modules/subscription/coins/coin.service');
const User = require('../src/modules/auth/user.model');
const UserSubscription = require('../src/modules/subscription/userSubscription.model');
const SubscriptionPlan = require('../src/modules/subscription/plan.model');
const CoinTransaction = require('../src/modules/subscription/coins/coinTransaction.model');
const coinRoutes = require('../src/modules/subscription/coins/coin.routes');
const subscriptionRoutes = require('../src/modules/subscription/subscription.routes');
const adminSubscriptionRoutes = require('../src/modules/admin/subscription/adminSubscription.routes');

const app = express();
app.use(express.json());
app.use('/api/coins', coinRoutes);
app.use('/api/subscription', subscriptionRoutes);
app.use('/api/admin/subscription', adminSubscriptionRoutes);
app.use(errorHandler);

const userId = new mongoose.Types.ObjectId();
const userToken = jwt.sign({ id: userId.toString(), role: 'user' }, JWT_SECRET, { expiresIn: '1h' });
const adminToken = jwt.sign({ id: new mongoose.Types.ObjectId().toString(), role: 'admin' }, JWT_SECRET, { expiresIn: '1h' });

const originals = {
  priceUpdateOne: CoinActionPrice.updateOne,
  priceFind: CoinActionPrice.find,
  priceFindOneAndUpdate: CoinActionPrice.findOneAndUpdate,
  userFindOneAndUpdate: User.findOneAndUpdate,
  userFindById: User.findById,
  userFindByIdAndUpdate: User.findByIdAndUpdate,
  transactionCreate: CoinTransaction.create,
  subscriptionFindOne: UserSubscription.findOne,
  planFindById: SubscriptionPlan.findById,
  creditCoins: coinService.creditCoins,
};

const prices = {};
let wallet = 10;
const transactions = [];
const grants = [];
let activeSubscription;

test('coin pricing APIs, AI wallet charges, and plan coin grants work end to end with isolated model mocks', async (t) => {
  const planLimitPaths = Object.keys(SubscriptionPlan.schema.path('limits').schema.paths).filter((key) => key !== '_id').sort();
  assert.deepEqual(planLimitPaths, [
    'clothingItems', 'coins', 'jewelleryCollections', 'jewelleryItems', 'laundryOrders', 'wardrobes',
  ]);

  CoinActionPrice.updateOne = async ({ action }, update) => {
    if (!prices[action]) prices[action] = { ...update.$setOnInsert };
    return { acknowledged: true };
  };
  CoinActionPrice.find = () => ({
    select() { return this; },
    lean: async () => Object.values(prices).filter((price) => price.isActive),
  });
  CoinActionPrice.findOneAndUpdate = (filter, update) => {
    const action = filter.action;
    if (!prices[action]) prices[action] = { action, coins: 1, isActive: true };
    prices[action] = { ...prices[action], ...(update.$set || {}) };
    const document = prices[action];
    return {
      lean: async () => document,
      then: (resolve, reject) => Promise.resolve(document).then(resolve, reject),
    };
  };

  User.findOneAndUpdate = async (_filter, update) => {
    const debit = -update.$inc.wallet;
    if (wallet < debit) return null;
    wallet += update.$inc.wallet;
    return { _id: userId, wallet };
  };
  User.findById = () => ({ select: async () => ({ wallet }) });
  User.findByIdAndUpdate = async (_id, update) => {
    wallet += update.$inc.wallet;
    return { _id: userId, wallet };
  };
  CoinTransaction.create = async (transaction) => {
    const stored = { _id: new mongoose.Types.ObjectId(), ...transaction };
    transactions.push(stored);
    return stored;
  };

  const subDoc = {
    _id: new mongoose.Types.ObjectId(),
    userId,
    planId: new mongoose.Types.ObjectId(),
    planCode: 'basic',
    planName: 'Basic',
    durationMonths: 1,
    status: 'pending',
    limitsSnapshot: {},
    async save() { activeSubscription = this; return this; },
  };
  UserSubscription.findOne = async () => activeSubscription || subDoc;
  SubscriptionPlan.findById = async () => ({
    code: 'basic', name: 'Basic', description: '', displayOrder: 1,
    isPopular: false, pricing: [], isActive: true,
    limits: { wardrobes: 2, clothingItems: 30, laundryOrders: 2, coins: 7, jewelleryCollections: 1, jewelleryItems: 10 },
  });
  coinService.creditCoins = async (_id, payload) => {
    const prior = grants.find((grant) => grant.idempotencyKey === payload.idempotencyKey);
    if (prior) return { success: true, alreadyProcessed: true };
    grants.push(payload);
    wallet += payload.amount;
    return { success: true, currentBalance: wallet };
  };

  t.after(() => {
    CoinActionPrice.updateOne = originals.priceUpdateOne;
    CoinActionPrice.find = originals.priceFind;
    CoinActionPrice.findOneAndUpdate = originals.priceFindOneAndUpdate;
    User.findOneAndUpdate = originals.userFindOneAndUpdate;
    User.findById = originals.userFindById;
    User.findByIdAndUpdate = originals.userFindByIdAndUpdate;
    CoinTransaction.create = originals.transactionCreate;
    UserSubscription.findOne = originals.subscriptionFindOne;
    SubscriptionPlan.findById = originals.planFindById;
    coinService.creditCoins = originals.creditCoins;
  });

  const publicPrices = await request(app).get('/api/coins/action-prices');
  assert.equal(publicPrices.status, 200);
  assert.deepEqual(publicPrices.body.data, { suggestion: 1, tryOnImage: 1 });

  const unauthorizedAdmin = await request(app)
    .put('/api/admin/subscription/coin-action-prices/suggestion')
    .send({ coins: 2 });
  assert.equal(unauthorizedAdmin.status, 401);

  const deniedUser = await request(app)
    .put('/api/admin/subscription/coin-action-prices/suggestion')
    .set('Authorization', `Bearer ${userToken}`)
    .send({ coins: 2 });
  assert.equal(deniedUser.status, 403);

  const invalidCost = await request(app)
    .put('/api/admin/subscription/coin-action-prices/suggestion')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ coins: -1 });
  assert.equal(invalidCost.status, 400);

  const updatedCost = await request(app)
    .put('/api/admin/subscription/coin-action-prices/suggestion')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ coins: 3 });
  assert.equal(updatedCost.status, 200);
  assert.equal(updatedCost.body.data.coins, 3);

  const walletBeforeDebit = wallet;
  const debit = await coinService.chargeAction(userId, { action: 'suggestion', referenceId: 'suggestion-test' });
  assert.equal(debit.debitedAmount, 3);
  assert.equal(wallet, walletBeforeDebit - 3);
  assert.equal(transactions.at(-1).type, 'debit');
  assert.equal(transactions.at(-1).metadata.action, 'suggestion');
  assert.equal(transactions.at(-1).metadata.balanceAfter, wallet);

  prices.tryOnImage.coins = wallet + 1;
  const walletBeforeRejectedDebit = wallet;
  await assert.rejects(
    coinService.chargeAction(userId, { action: 'tryOnImage', referenceId: 'tryon-test' }),
    (error) => error.statusCode === 400 && /Insufficient coin balance/.test(error.message)
  );
  assert.equal(wallet, walletBeforeRejectedDebit, 'insufficient balance must leave the wallet unchanged');
  assert.equal(transactions.length, 1, 'failed debits must not create a ledger transaction');

  const paymentOrderId = 'test-order-coin-grant';
  const paymentId = 'test-payment-coin-grant';
  const signature = crypto.createHmac('sha256', RAZORPAY_KEY_SECRET)
    .update(`${paymentOrderId}|${paymentId}`)
    .digest('hex');
  const activation = await request(app)
    .post('/api/subscription/verify')
    .set('Authorization', `Bearer ${userToken}`)
    .send({ razorpayOrderId: paymentOrderId, razorpayPaymentId: paymentId, razorpaySignature: signature });

  assert.equal(activation.status, 200);
  assert.equal(activeSubscription.status, 'active');
  assert.equal(activeSubscription.limitsSnapshot.coins, 7);
  assert.equal(grants.length, 1);
  assert.equal(grants[0].amount, 7);
  assert.equal(grants[0].idempotencyKey, `subscription-coins:${subDoc._id}`);

  // A repeated verified payment follows the already-active path and reuses the same idempotency key.
  const repeatedActivation = await request(app)
    .post('/api/subscription/verify')
    .set('Authorization', `Bearer ${userToken}`)
    .send({ razorpayOrderId: paymentOrderId, razorpayPaymentId: paymentId, razorpaySignature: signature });
  assert.equal(repeatedActivation.status, 200);
  assert.equal(grants.length, 1);
});
