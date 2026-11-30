const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const connectDB = require('../src/config/db.config');
const adminNotificationService = require('../src/modules/notification/admin/adminNotification.service');
const notificationDispatcher = require('../src/modules/notification/dispatcher/notificationDispatcher');
const templateCache = require('../src/modules/notification/dispatcher/templateCache');
const Notification = require('../src/modules/notification/notification.model');
const NotificationPreference = require('../src/modules/notification/notificationPreference.model');
const { closeAllQueues } = require('../src/queues/core/base.queue');
const { closeRedisConnection } = require('../src/config/redis.config');
// Ensure queue handler is registered
require('../src/queues/notification/notification.queue');

const TEST_USER_ID = new mongoose.Types.ObjectId();
const CREATED_NOTIFICATION_IDS = [];

test('Notification System E2E Suite', async (t) => {
  await connectDB();

  t.after(async () => {
    // Cleanup temporary test data
    if (CREATED_NOTIFICATION_IDS.length > 0) {
      await Notification.deleteMany({ _id: { $in: CREATED_NOTIFICATION_IDS } });
    }
    await Notification.deleteMany({ userId: TEST_USER_ID });
    await NotificationPreference.deleteMany({ userId: TEST_USER_ID });
    await templateCache.invalidateAllTemplates();
    await closeAllQueues();
    await closeRedisConnection();
    await mongoose.disconnect();
  });

  await t.test('Admin can list seeded notification templates', async () => {
    const res = await adminNotificationService.listTemplates({ limit: 50 });
    assert.ok(res.templates.length >= 39, `Expected >= 39 templates, got ${res.templates.length}`);
  });

  await t.test('Admin template update rejects unknown variables via syntax linter', async () => {
    await assert.rejects(
      async () => {
        await adminNotificationService.updateTemplate('ORDER_CREATED', {
          languages: {
            en: {
              title: 'Order #{{orderNumber}}',
              body: 'Invalid variable {{nonExistentHackVar}}',
            },
          },
        });
      },
      (err) => err.statusCode === 400 && /Unknown variable/i.test(err.message)
    );
  });

  await t.test('Admin can update, preview, and rollback a template with cache invalidation', async () => {
    const original = await adminNotificationService.getTemplateByKey('ORDER_CREATED');
    const origVersion = original.version;

    // 1. Update template text
    const updated = await adminNotificationService.updateTemplate('ORDER_CREATED', {
      languages: {
        en: {
          title: 'Custom Admin Title #{{orderNumber}}',
          body: 'Hi {{userName}}, custom body for {{serviceName}}.',
        },
      },
      changeNote: 'E2E Test Update',
    });

    assert.equal(updated.version, origVersion + 1);
    assert.equal(updated.languages.en.title, 'Custom Admin Title #{{orderNumber}}');

    // 2. Preview rendered template
    const previewRes = await adminNotificationService.previewTemplate('ORDER_CREATED', {
      language: 'en',
      variables: { userName: 'Riya', orderNumber: 'ORD-9999', serviceName: 'Dry Clean' },
    });
    assert.equal(previewRes.preview.title, 'Custom Admin Title #ORD-9999');
    assert.equal(previewRes.preview.body, 'Hi Riya, custom body for Dry Clean.');

    // 3. Rollback to original version
    const rolledBack = await adminNotificationService.rollbackTemplate('ORDER_CREATED', origVersion);
    assert.equal(rolledBack.languages.en.title, original.languages.en.title);
    assert.equal(rolledBack.languages.en.body, original.languages.en.body);
  });

  await t.test('Dispatcher sends notification, persists in-app record, and deduplicates retries', async () => {
    // Disable quiet hours for this test user so it dispatches immediately regardless of time of day
    await NotificationPreference.create({
      userId: TEST_USER_ID,
      preferredLanguage: 'en',
      quietHours: { enabled: false },
    });

    const resourceId = `e2e_order_${Date.now()}`;
    const first = await notificationDispatcher.send('ORDER_READY_FOR_DELIVERY', {
      userId: TEST_USER_ID,
      resourceId,
      variables: {
        orderNumber: 'ORD-777',
        agentName: 'Vikram',
        expectedTime: '5:00 PM',
        orderId: resourceId,
      },
      customData: { orderId: resourceId },
    });

    assert.equal(first.dispatched, true);
    assert.equal(first.templateKey, 'ORDER_READY_FOR_DELIVERY');

    // Verify in-app notification was persisted
    const inAppList = await Notification.find({ userId: TEST_USER_ID }).lean();
    assert.equal(inAppList.length, 1);
    assert.match(inAppList[0].body, /ORD-777/);
    CREATED_NOTIFICATION_IDS.push(inAppList[0]._id);

    // Duplicate retry within dedup window must be suppressed
    const second = await notificationDispatcher.send('ORDER_READY_FOR_DELIVERY', {
      userId: TEST_USER_ID,
      resourceId,
      variables: {
        orderNumber: 'ORD-777',
        agentName: 'Vikram',
        expectedTime: '5:00 PM',
        orderId: resourceId,
      },
    });
    assert.equal(second.dispatched, false);
    assert.equal(second.reason, 'DUPLICATE_SUPPRESSED');
  });

  await t.test('Dispatcher respects user category opt-out but always allows SECURITY alerts', async () => {
    await NotificationPreference.findOneAndUpdate(
      { userId: TEST_USER_ID },
      { $set: { 'categories.MARKETING': false } }
    );

    const promoRes = await notificationDispatcher.send('MARKETING_PROMO_BROADCAST', {
      userId: TEST_USER_ID,
      resourceId: `promo_${Date.now()}`,
      variables: {
        promoTitle: 'Sale',
        promoBody: 'Big discount',
        couponCode: 'SAVE20',
        discountPercent: '20',
        campaignId: 'c1',
      },
    });
    assert.equal(promoRes.dispatched, false);
    assert.equal(promoRes.reason, 'USER_OPTED_OUT_CATEGORY');

    const securityRes = await notificationDispatcher.send('AUTH_NEW_DEVICE_LOGIN', {
      userId: TEST_USER_ID,
      resourceId: `sec_${Date.now()}`,
      variables: {
        deviceModel: 'iPhone 16',
        cityName: 'Delhi',
        loginTime: '11:45 AM',
      },
    });
    assert.equal(securityRes.dispatched, true);
  });

  await t.test('Admin analytics returns template and delivery metrics', async () => {
    const analytics = await adminNotificationService.getAnalytics();
    assert.ok(analytics.templates.total >= 39);
    assert.ok(typeof analytics.deliveries.DELIVERED === 'number');
    assert.ok(typeof analytics.deviceTokens.active === 'number');
  });
});
