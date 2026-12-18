process.env.NODE_ENV = 'test';
process.env.APPLE_BUNDLE_ID ||= 'com.example.arangtik';
process.env.APPLE_APP_ID ||= '123456789';
process.env.APPLE_IAP_KEY_ID ||= 'SYNTHETICKEY';
process.env.APPLE_IAP_ISSUER_ID ||= 'synthetic-issuer-id';
process.env.APPLE_IAP_PRIVATE_KEY ||= 'synthetic-private-key';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const appleService = require('../src/modules/subscription/purchase/apple.service');

test('Apple coin package accepts consumable and non-consumable one-time products', () => {
  assert.doesNotThrow(() => appleService.assertTransactionProductType('coin_pack', 'CONSUMABLE'));
  assert.doesNotThrow(() => appleService.assertTransactionProductType('coin_pack', 'Consumable'));
  assert.doesNotThrow(() => appleService.assertTransactionProductType('coin_pack', 'NON_CONSUMABLE'));
  assert.doesNotThrow(() => appleService.assertTransactionProductType('coin_pack', 'Non-Consumable'));
});

test('Apple subscription still requires an auto-renewable product', () => {
  assert.doesNotThrow(() => appleService.assertTransactionProductType('subscription', 'AUTO_RENEWABLE'));
  assert.doesNotThrow(() => appleService.assertTransactionProductType('subscription', 'Auto-Renewable Subscription'));
  assert.throws(
    () => appleService.assertTransactionProductType('subscription', 'NON_CONSUMABLE'),
    /product type does not match/
  );
});
