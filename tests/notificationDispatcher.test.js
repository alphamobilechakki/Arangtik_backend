const test = require('node:test');
const assert = require('node:assert/strict');

const {
  interpolate,
  resolveLocalizedContent,
  validateTemplateSyntax,
} = require('../src/modules/notification/dispatcher/templateEngine');
const {
  sanitizeFcmDataPayload,
  MAX_DATA_PAYLOAD_BYTES,
} = require('../src/modules/notification/dispatcher/payloadSanitizer');
const {
  isDuplicateEvent,
  calculateQuietHoursDelayMs,
} = require('../src/modules/notification/dispatcher/notificationDispatcher');

test('templateEngine.interpolate replaces placeholders and handles missing keys safely', () => {
  const result = interpolate('Hi {{userName}}, order #{{orderNumber}} costs ₹{{amount}}. {{missing}}', {
    userName: 'Aarav',
    orderNumber: 1042,
    amount: 350,
  });
  assert.equal(result, 'Hi Aarav, order #1042 costs ₹350. ');
});

test('templateEngine.resolveLocalizedContent resolves Hindi and falls back to English', () => {
  const tpl = {
    languages: {
      en: { title: 'Order #{{orderNumber}}', body: 'Hello {{userName}}' },
      hi: { title: 'ऑर्डर #{{orderNumber}}', body: 'नमस्ते {{userName}}' },
    },
    fcmConfig: {
      deepLink: 'arangtik://orders/{{orderId}}',
      collapseKeyPrefix: 'order_',
      actions: [{ id: 'view', title: 'View #{{orderNumber}}', deepLink: 'arangtik://orders/{{orderId}}' }],
    },
  };

  const hiRes = resolveLocalizedContent(tpl, 'hi', { orderNumber: '101', userName: 'Aarav', orderId: 'abc' });
  assert.equal(hiRes.language, 'hi');
  assert.equal(hiRes.title, 'ऑर्डर #101');
  assert.equal(hiRes.deepLink, 'arangtik://orders/abc');
  assert.equal(hiRes.collapseKey, 'order_abc');
  assert.equal(hiRes.actions[0].title, 'View #101');

  const frFallback = resolveLocalizedContent(tpl, 'fr', { orderNumber: '101', userName: 'Aarav', orderId: 'abc' });
  assert.equal(frFallback.language, 'en');
  assert.equal(frFallback.title, 'Order #101');
});

test('templateEngine.validateTemplateSyntax catches unclosed braces, empty braces, and unknown vars', () => {
  assert.equal(validateTemplateSyntax('Hi {{userName}}', ['userName']).valid, true);
  assert.equal(validateTemplateSyntax('Hi {{}}', ['userName']).valid, false);
  assert.equal(validateTemplateSyntax('Hi {{userName', ['userName']).valid, false);
  assert.equal(validateTemplateSyntax('Hi {{hackerVar}}', ['userName']).valid, false);
});

test('payloadSanitizer converts all values to strings and enforces 4KB limit', () => {
  const largeText = 'x'.repeat(4500);
  const sanitized = sanitizeFcmDataPayload({
    eventKey: 'ORDER_CREATED',
    count: 5,
    isUrgent: true,
    meta: { a: 1 },
    hugeField: largeText,
  });

  assert.equal(typeof sanitized.count, 'string');
  assert.equal(sanitized.count, '5');
  assert.equal(sanitized.isUrgent, 'true');
  assert.equal(sanitized.meta, '{"a":1}');
  assert.ok(Buffer.byteLength(JSON.stringify(sanitized), 'utf8') <= MAX_DATA_PAYLOAD_BYTES);
});

test('notificationDispatcher.isDuplicateEvent blocks duplicate keys within TTL window', async () => {
  const uniqueKey = `test_dedup_${Date.now()}_${Math.random()}`;
  const first = await isDuplicateEvent(uniqueKey, 10);
  const second = await isDuplicateEvent(uniqueKey, 10);
  assert.equal(first, false);
  assert.equal(second, true);
});

test('notificationDispatcher.calculateQuietHoursDelayMs returns 0 when disabled', () => {
  const delay = calculateQuietHoursDelayMs({ enabled: false, startHour: 22, endHour: 8 }, 'Asia/Kolkata');
  assert.equal(delay, 0);
});
