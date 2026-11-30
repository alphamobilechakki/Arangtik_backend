const { createQueue } = require('../core/base.queue');
const { isRedisAvailable } = require('../../config/redis.config');
const {
  NOTIFICATION_QUEUE_NAME,
  processNotificationJob,
  processBroadcastJob,
} = require('./notification.worker');
const notificationDispatcher = require('../../modules/notification/dispatcher/notificationDispatcher');

const notificationQueue = createQueue(NOTIFICATION_QUEUE_NAME, {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 3000, // 3s, 6s, 12s
  },
});

/**
 * Enqueue a single user notification job into BullMQ (with in-memory fallback when Redis is offline)
 */
const enqueueNotificationJob = async (payload, options = {}) => {
  const delay = Math.max(0, options.delay || 0);

  if (isRedisAvailable()) {
    return notificationQueue.add('dispatch-notification', payload, {
      delay,
      priority: payload?.fcmConfig?.priority === 'high' ? 1 : 5,
    });
  }

  // Graceful in-memory fallback when Redis is offline in local dev
  if (delay > 0) {
    setTimeout(() => {
      processNotificationJob({ data: payload }).catch((err) =>
        console.error('[Notification In-Memory Fallback Error]:', err.message)
      );
    }, Math.min(delay, 60000));
    return { id: `mem_${Date.now()}`, deferred: true };
  }

  const result = await processNotificationJob({ data: payload });
  return { id: `mem_${Date.now()}`, result };
};

/**
 * Enqueue an Admin Broadcast Campaign job into BullMQ
 */
const enqueueBroadcastJob = async (campaignId, options = {}) => {
  const delay = Math.max(0, options.delay || 0);

  if (isRedisAvailable()) {
    return notificationQueue.add(
      'dispatch-broadcast',
      { campaignId: String(campaignId) },
      { delay }
    );
  }

  const result = await processBroadcastJob({ data: { campaignId: String(campaignId) } });
  return { id: `mem_camp_${Date.now()}`, result };
};

// Wire queue producer into the Central Notification Dispatcher
notificationDispatcher.registerQueueHandler(enqueueNotificationJob);

module.exports = {
  notificationQueue,
  enqueueNotificationJob,
  enqueueBroadcastJob,
};
