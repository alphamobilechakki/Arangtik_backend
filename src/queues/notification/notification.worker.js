const { createWorker } = require('../core/base.worker');
const DeviceToken = require('../../modules/notification/deviceToken.model');
const Notification = require('../../modules/notification/notification.model');
const NotificationCampaign = require('../../modules/notification/campaign.model');
const User = require('../../modules/auth/user.model');
const { getMessaging, isFirebaseReady } = require('../../config/firebase.config');
const { FCM_DEV_MODE } = require('../../config/env.config');
const { getIO } = require('../../config/socket.config');
const { sanitizeFcmDataPayload } = require('../../modules/notification/dispatcher/payloadSanitizer');

const NOTIFICATION_QUEUE_NAME = 'notifications';
const FCM_MULTICAST_BATCH_SIZE = 500; // FCM HTTP v1 limit per sendEachForMulticast call

const UNREGISTERED_TOKEN_ERRORS = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/mismatched-credential',
]);

/**
 * Safely emit real-time in-app notification event via Socket.IO if initialized
 */
function emitSocketNotification(userId, notificationDoc) {
  if (!userId || !notificationDoc) return;
  try {
    const io = getIO();
    io.to(String(userId)).emit('notification:new', {
      id: notificationDoc._id,
      title: notificationDoc.title,
      body: notificationDoc.body,
      type: notificationDoc.type,
      data: notificationDoc.data,
      createdAt: notificationDoc.createdAt,
    });
  } catch {
    // Socket.IO not initialized (e.g. standalone worker or unit tests) — safe to ignore
  }
}

/**
 * Deactivate invalid/unregistered FCM tokens
 */
async function deactivateInvalidTokens(tokens = []) {
  if (!Array.isArray(tokens) || tokens.length === 0) return 0;
  try {
    const res = await DeviceToken.updateMany(
      { token: { $in: tokens } },
      { $set: { isActive: false } }
    );
    return res.modifiedCount || 0;
  } catch (err) {
    console.error('[NotificationWorker]: Failed to deactivate invalid tokens:', err.message);
    return 0;
  }
}

/**
 * Build FCM HTTP v1 multicast payload
 */
function buildMulticastMessage({ tokens, title, body, imageUrl, data, fcmConfig = {} }) {
  const priority = fcmConfig.priority === 'normal' ? 'normal' : 'high';
  const ttlMs = (fcmConfig.ttlSeconds ?? 86400) * 1000;

  const message = {
    tokens,
    notification: {
      title,
      body,
      ...(imageUrl ? { imageUrl } : {}),
    },
    data: sanitizeFcmDataPayload(data),
    android: {
      priority,
      ttl: ttlMs,
      ...(fcmConfig.collapseKey ? { collapseKey: fcmConfig.collapseKey } : {}),
      notification: {
        sound: fcmConfig.sound || 'default',
        channelId: fcmConfig.channelId || 'arangtik_orders',
        clickAction: 'FLUTTER_NOTIFICATION_CLICK',
        ...(imageUrl ? { imageUrl } : {}),
      },
    },
    apns: {
      headers: {
        'apns-priority': priority === 'high' ? '10' : '5',
      },
      payload: {
        aps: {
          sound: fcmConfig.sound && fcmConfig.sound !== 'default' ? fcmConfig.sound : 'default',
          badge: 1,
          'mutable-content': 1,
        },
      },
      ...(imageUrl ? { fcmOptions: { imageUrl } } : {}),
    },
  };

  return message;
}

/**
 * Process a single user notification job
 */
async function processNotificationJob(job) {
  const payload = job?.data || job;
  const {
    userId,
    templateKey,
    title,
    body,
    imageUrl = null,
    data = {},
    channels = { fcm: true, inApp: true },
    fcmConfig = {},
  } = payload;

  if (!userId || !title || !body) {
    return { skipped: true, reason: 'INVALID_JOB_PAYLOAD' };
  }

  // 1. Persist in-app notification record & emit Socket.IO update
  let notificationDoc = null;
  if (channels.inApp !== false) {
    try {
      notificationDoc = await Notification.create({
        userId,
        title,
        body,
        data,
        type: 'OTHER', // Kept compatible with existing enum; exact eventKey stored in data.eventKey
        status: 'PENDING',
      });
      emitSocketNotification(userId, notificationDoc);
    } catch (dbErr) {
      console.error('[NotificationWorker DB Error]:', dbErr.message);
    }
  }

  if (channels.fcm === false) {
    if (notificationDoc) {
      notificationDoc.status = 'DELIVERED';
      await notificationDoc.save().catch(() => {});
    }
    return { success: true, fcmSkipped: true, notificationId: notificationDoc?._id };
  }

  // 2. Fetch active FCM device tokens (up to 5 most recently used devices per user)
  const activeDevices = await DeviceToken.find({ userId, isActive: true })
    .sort({ lastUsedAt: -1, createdAt: -1 })
    .limit(5)
    .select('token')
    .lean();

  if (!activeDevices || activeDevices.length === 0) {
    if (notificationDoc) {
      notificationDoc.status = 'DELIVERED';
      await notificationDoc.save().catch(() => {});
    }
    return {
      success: true,
      sentCount: 0,
      reason: 'NO_ACTIVE_TOKENS',
      notificationId: notificationDoc?._id,
    };
  }

  const tokens = activeDevices.map((d) => d.token);
  const messaging = getMessaging();
  const isMock = FCM_DEV_MODE || !isFirebaseReady() || !messaging;

  // 3. Mock / Dry-Run Mode
  if (isMock) {
    console.log(
      `[FCM Mock Worker]: "${title}" -> User ${userId} (${tokens.length} device(s), event: ${templateKey})`
    );
    if (notificationDoc) {
      notificationDoc.status = 'DELIVERED';
      await notificationDoc.save().catch(() => {});
    }
    return {
      success: true,
      mock: true,
      sentCount: tokens.length,
      notificationId: notificationDoc?._id,
    };
  }

  // 4. Live FCM HTTP v1 Multicast
  const message = buildMulticastMessage({
    tokens,
    title,
    body,
    imageUrl,
    data: {
      ...data,
      notificationId: notificationDoc ? notificationDoc._id.toString() : '',
    },
    fcmConfig,
  });

  const response = await messaging.sendEachForMulticast(message);
  const invalidTokens = [];

  if (response.failureCount > 0) {
    response.responses.forEach((resp, idx) => {
      if (!resp.success && UNREGISTERED_TOKEN_ERRORS.has(resp.error?.code)) {
        invalidTokens.push(tokens[idx]);
      }
    });
    if (invalidTokens.length > 0) {
      await deactivateInvalidTokens(invalidTokens);
    }
  }

  if (notificationDoc) {
    notificationDoc.status = response.successCount > 0 ? 'DELIVERED' : 'FAILED';
    if (response.failureCount > 0 && response.successCount === 0) {
      notificationDoc.failureReason = 'All target device tokens failed delivery';
    }
    await notificationDoc.save().catch(() => {});
  }

  return {
    success: response.successCount > 0,
    sentCount: response.successCount,
    failureCount: response.failureCount,
    invalidTokensCleaned: invalidTokens.length,
    notificationId: notificationDoc?._id,
  };
}

/**
 * Process an Admin Broadcast Campaign job in batches of 500 FCM tokens
 */
async function processBroadcastJob(job) {
  const { campaignId } = job?.data || job;
  const campaign = await NotificationCampaign.findById(campaignId);

  if (!campaign) {
    return { skipped: true, reason: 'CAMPAIGN_NOT_FOUND' };
  }

  campaign.status = 'PROCESSING';
  campaign.startedAt = new Date();
  await campaign.save();

  try {
    // 1. Resolve target user IDs based on audience segment
    let userFilter = { isActive: { $ne: false } };
    if (campaign.targetAudience === 'CUSTOMERS') {
      userFilter.role = 'USER';
    } else if (campaign.targetAudience === 'VENDORS') {
      userFilter.role = 'VENDOR';
    } else if (campaign.targetAudience === 'SPECIFIC_USERS' && campaign.targetUserIds?.length > 0) {
      userFilter._id = { $in: campaign.targetUserIds };
    }

    const users = await User.find(userFilter).select('_id').lean();
    const userIds = users.map((u) => u._id);

    const devices = await DeviceToken.find({
      userId: { $in: userIds },
      isActive: true,
    })
      .select('token')
      .lean();

    const allTokens = [...new Set(devices.map((d) => d.token))];
    campaign.stats.totalRecipients = allTokens.length;

    const messaging = getMessaging();
    const isMock = FCM_DEV_MODE || !isFirebaseReady() || !messaging;

    let sentCount = 0;
    let failedCount = 0;
    let invalidCleaned = 0;

    for (let i = 0; i < allTokens.length; i += FCM_MULTICAST_BATCH_SIZE) {
      const batchTokens = allTokens.slice(i, i + FCM_MULTICAST_BATCH_SIZE);

      if (isMock) {
        sentCount += batchTokens.length;
        continue;
      }

      const message = buildMulticastMessage({
        tokens: batchTokens,
        title: campaign.title,
        body: campaign.body,
        imageUrl: campaign.imageUrl || null,
        data: {
          ...campaign.data,
          campaignId: campaign._id.toString(),
          deepLink: campaign.deepLink || '',
          eventKey: 'MARKETING_PROMO_BROADCAST',
        },
        fcmConfig: campaign.fcmConfig,
      });

      const resp = await messaging.sendEachForMulticast(message);
      sentCount += resp.successCount;
      failedCount += resp.failureCount;

      const invalidTokens = [];
      if (resp.failureCount > 0) {
        resp.responses.forEach((r, idx) => {
          if (!r.success && UNREGISTERED_TOKEN_ERRORS.has(r.error?.code)) {
            invalidTokens.push(batchTokens[idx]);
          }
        });
        if (invalidTokens.length > 0) {
          invalidCleaned += await deactivateInvalidTokens(invalidTokens);
        }
      }
    }

    campaign.stats.sentCount = sentCount;
    campaign.stats.failedCount = failedCount;
    campaign.stats.invalidTokensCleaned = invalidCleaned;
    campaign.status = 'SENT';
    campaign.completedAt = new Date();
    await campaign.save();

    return {
      success: true,
      campaignId,
      stats: campaign.stats,
      mock: isMock,
    };
  } catch (err) {
    campaign.status = 'FAILED';
    campaign.failureReason = err.message;
    campaign.completedAt = new Date();
    await campaign.save().catch(() => {});
    throw err;
  }
}

async function processVoiceRepeatJob(job) {
  const payload = job?.data || job;
  const messageService = require('../../modules/frequentConnect/message/message.service');
  return messageService.sendVoiceRepeatNotification(payload);
}

/**
 * Initialize BullMQ Notification Worker
 */
const initNotificationWorker = () => {
  return createWorker(
    NOTIFICATION_QUEUE_NAME,
    async (job) => {
      if (job.name === 'dispatch-broadcast') {
        return processBroadcastJob(job);
      }
      if (job.name === 'dispatch-voice-repeat') {
        return processVoiceRepeatJob(job);
      }
      return processNotificationJob(job);
    },
    {
      concurrency: 5,
      lockDuration: 60000,
    }
  );
};

module.exports = {
  NOTIFICATION_QUEUE_NAME,
  initNotificationWorker,
  processNotificationJob,
  processBroadcastJob,
  processVoiceRepeatJob,
  buildMulticastMessage,
};
