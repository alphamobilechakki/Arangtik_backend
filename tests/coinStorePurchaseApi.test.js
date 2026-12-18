process.env.NODE_ENV = 'test';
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
const CoinPackage = require('../src/modules/subscription/coins/coinPackage.model');
const coinService = require('../src/modules/subscription/coins/coin.service');
const applePurchaseService = require('../src/modules/subscription/purchase/apple.service');
const googlePurchaseService = require('../src/modules/subscription/purchase/google.service');

after(async () => {
  await closeQueuesAndWorkers();
  await mongoose.disconnect();
  setTimeout(() => process.exit(process.exitCode || 0), 300);
});

const userId = new mongoose.Types.ObjectId().toString();
const token = jwt.sign({ id: userId, role: 'user' }, JWT_SECRET, { expiresIn: '5m' });
const auth = { Authorization: `Bearer ${token}` };
const packages = [{
  _id: 'coin_package_500',
  name: '500 Coins',
  coins: 500,
  isActive: true,
  platforms: {
    ios: { productId: 'coins.500', price: 149, currency: 'INR' },
    android: { productId: 'coins_500', price: 129, currency: 'INR' },
  },
}];

const withMockedPackageCatalog = async (run) => {
  const originalFind = CoinPackage.find;
  CoinPackage.find = () => ({ sort: async () => packages });
  try {
    await run();
  } finally {
    CoinPackage.find = originalFind;
  }
};

const verifyWallet = async () => {
  const originalGetWallet = coinService.getWallet;
  let requestedUserId;
  coinService.getWallet = async (id) => {
    requestedUserId = id;
    return { balance: 500, recentTransactions: [] };
  };
  try {
    const response = await request(app).get('/api/coins/wallet').set(auth);
    assert.equal(response.status, 200);
    assert.equal(requestedUserId, userId);
    assert.equal(response.body.data.balance, 500);
    assert.deepEqual(response.body.data.recentTransactions, []);
  } finally {
    coinService.getWallet = originalGetWallet;
  }
};

test('Coin package catalog exposes configured iOS and Android products', async () => {
  await withMockedPackageCatalog(async () => {
    const ios = await request(app).get('/api/coins/packages?platform=ios');
    assert.equal(ios.status, 200);
    assert.equal(ios.body.data[0].platforms.ios.productId, 'coins.500');
    assert.equal(ios.body.data[0].price, 149);

    const android = await request(app).get('/api/coins/packages?platform=android');
    assert.equal(android.status, 200);
    assert.equal(android.body.data[0].platforms.android.productId, 'coins_500');
    assert.equal(android.body.data[0].price, 129);
  });
});

test('iOS StoreKit coin purchase API path', async () => {
  const originals = {
    accountToken: applePurchaseService.getOrCreateAccountToken,
    verifyPurchase: applePurchaseService.verifyPurchase,
  };
  let verification;
  applePurchaseService.getOrCreateAccountToken = async (requestedUserId) => {
    assert.equal(requestedUserId, userId);
    return 'synthetic-apple-app-account-token';
  };
  applePurchaseService.verifyPurchase = async (requestedUserId, payload) => {
    verification = { userId: requestedUserId, payload };
    return { success: true, alreadyProcessed: false, fulfillment: { walletBalance: 500, creditedCoins: 500 } };
  };
  try {
    const account = await request(app).get('/api/subscription/apple/account-token').set(auth);
    assert.equal(account.status, 200);
    assert.equal(account.body.data.appAccountToken, 'synthetic-apple-app-account-token');

    const payload = { productType: 'coin_pack', signedTransactionInfo: 'synthetic-signed-apple-transaction-jws' };
    const invalid = await request(app).post('/api/subscription/apple/purchases/verify').set(auth).send({ productType: 'coin_pack' });
    assert.equal(invalid.status, 400);

    const verified = await request(app).post('/api/subscription/apple/purchases/verify').set(auth).send(payload);
    assert.equal(verified.status, 200);
    assert.equal(verification.userId, userId);
    assert.deepEqual(verification.payload, payload);
    assert.equal(verified.body.data.fulfillment.creditedCoins, 500);
    await verifyWallet();
  } finally {
    applePurchaseService.getOrCreateAccountToken = originals.accountToken;
    applePurchaseService.verifyPurchase = originals.verifyPurchase;
  }
});

test('Android Google Play coin purchase API path', async () => {
  const originals = {
    accountId: googlePurchaseService.getOrCreateAccountId,
    verifyPurchase: googlePurchaseService.verifyPurchase,
  };
  let verification;
  googlePurchaseService.getOrCreateAccountId = async (requestedUserId) => {
    assert.equal(requestedUserId, userId);
    return 'synthetic-google-obfuscated-account-id';
  };
  googlePurchaseService.verifyPurchase = async (requestedUserId, payload) => {
    verification = { userId: requestedUserId, payload };
    return { success: true, alreadyProcessed: false, fulfillment: { walletBalance: 500, creditedCoins: 500 } };
  };
  try {
    const account = await request(app).get('/api/subscription/google/account-id').set(auth);
    assert.equal(account.status, 200);
    assert.equal(account.body.data.obfuscatedAccountId, 'synthetic-google-obfuscated-account-id');

    const payload = { productType: 'coin_pack', productId: 'coins_500', purchaseToken: 'synthetic-google-purchase-token-123456' };
    const invalid = await request(app).post('/api/subscription/google/purchases/verify').set(auth).send({ productType: 'coin_pack', productId: 'coins_500' });
    assert.equal(invalid.status, 400);

    const verified = await request(app).post('/api/subscription/google/purchases/verify').set(auth).send(payload);
    assert.equal(verified.status, 200);
    assert.equal(verification.userId, userId);
    assert.deepEqual(verification.payload, payload);
    assert.equal(verified.body.data.fulfillment.creditedCoins, 500);
    await verifyWallet();
  } finally {
    googlePurchaseService.getOrCreateAccountId = originals.accountId;
    googlePurchaseService.verifyPurchase = originals.verifyPurchase;
  }
});
