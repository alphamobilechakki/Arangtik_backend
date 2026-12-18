process.env.NODE_ENV = 'test';
process.env.APPLE_BUNDLE_ID = 'com.example.arangtik';
process.env.APPLE_APP_ID = '123456789';
process.env.APPLE_IAP_KEY_ID = 'SYNTHETICKEY';
process.env.APPLE_IAP_ISSUER_ID = 'synthetic-issuer-id';
process.env.APPLE_IAP_PRIVATE_KEY = 'synthetic-private-key';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SignedDataVerifier, AppStoreServerAPIClient } = require('@apple/app-store-server-library');
const appleProvider = require('../src/modules/subscription/purchase/providers/apple.provider');

test('sandbox purchase verification relies on verified signed transaction and skips Server API lookup', async (t) => {
  const originalVerify = SignedDataVerifier.prototype.verifyAndDecodeTransaction;
  const originalGetTransactionInfo = AppStoreServerAPIClient.prototype.getTransactionInfo;
  let serverApiCalls = 0;
  const transaction = {
    transactionId: 'synthetic-sandbox-transaction',
    productId: 'coins_500',
    bundleId: process.env.APPLE_BUNDLE_ID,
    environment: 'Sandbox',
  };
  SignedDataVerifier.prototype.verifyAndDecodeTransaction = async () => transaction;
  AppStoreServerAPIClient.prototype.getTransactionInfo = async () => {
    serverApiCalls += 1;
    throw new Error('synthetic Apple sandbox API failure');
  };
  t.after(() => {
    SignedDataVerifier.prototype.verifyAndDecodeTransaction = originalVerify;
    AppStoreServerAPIClient.prototype.getTransactionInfo = originalGetTransactionInfo;
  });

  const signedTransactionInfo = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ environment: 'Sandbox' })).toString('base64url')}.synthetic`;
  const result = await appleProvider.verifyTransaction(signedTransactionInfo);

  assert.equal(result.environment, appleProvider.Environment.SANDBOX);
  assert.equal(result.transaction.transactionId, transaction.transactionId);
  assert.equal(serverApiCalls, 0);
});
