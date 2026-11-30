const templateCache = require('./templateCache');
const { resolveLocalizedContent } = require('./templateEngine');
const { sanitizeFcmDataPayload } = require('./payloadSanitizer');
const NotificationPreference = require('../notificationPreference.model');
const { getRedisClient, isRedisAvailable } = require('../../../config/redis.config');

const DEDUP_PREFIX = 'arangtik:notif:dedup:';
const DEFAULT_DEDUP_TTL_SECONDS = 300; // 5 minutes
const ALWAYS_ALLOWED_CATEGORIES = new Set(['SECURITY', 'SYSTEM']);

// L1 In-memory dedup fallback when Redis is unavailable
const memoryDedupMap = new Map();

// Pluggable queue enqueue function (registered by notification.queue.js in Phase 3)
let queueEnqueueFn = null;

/**
 * Register BullMQ enqueue handler (called during queue initialization).
 */
function registerQueueHandler(fn) {
  queueEnqueueFn = fn;
}

/**
 * Check and set idempotency deduplication lock.
 * Returns true if this event is a duplicate within the dedup window.
 */
async function isDuplicateEvent(dedupKey, ttlSeconds = DEFAULT_DEDUP_TTL_SECONDS) {
  if (!dedupKey) return false;

  const fullKey = `${DEDUP_PREFIX}${dedupKey}`;

  if (isRedisAvailable()) {
    try {
      const redis = getRedisClient();
      const result = await redis.set(fullKey, '1', 'EX', ttlSeconds, 'NX');
      return result !== 'OK'; // If null, key already existed -> duplicate
    } catch (err) {
      console.warn('[Dispatcher Dedup Redis Error]:', err.message);
    }
  }

  // Fallback in-memory check
  const now = Date.now();
  const expiresAt = memoryDedupMap.get(fullKey);
  if (expiresAt && expiresAt > now) {
    return true;
  }
  memoryDedupMap.set(fullKey, now + ttlSeconds * 1000);
  return false;
}

/**
 * Compute current hour (0-23) and minute in the user's timezone.
 */
function getUserLocalHour(timezone = 'Asia/Kolkata') {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    });
    const parts = formatter.formatToParts(new Date());
    const hourPart = parts.find((p) => p.type === 'hour');
    const minutePart = parts.find((p) => p.type === 'minute');
    const hour = parseInt(hourPart?.value || '12', 10) % 24;
    const minute = parseInt(minutePart?.value || '0', 10);
    return { hour, minute };
  } catch {
    // Fallback to IST (+05:30) if invalid timezone string
    const nowUtc = new Date();
    const istMinutes = nowUtc.getUTCHours() * 60 + nowUtc.getUTCMinutes() + 330;
    const hour = Math.floor((istMinutes / 60) % 24);
    const minute = istMinutes % 60;
    return { hour, minute };
  }
}

/**
 * Calculate delay in milliseconds if current local time falls inside quiet hours.
 * Returns 0 if notification should be sent immediately.
 */
function calculateQuietHoursDelayMs(quietHours, timezone = 'Asia/Kolkata') {
  if (!quietHours || !quietHours.enabled) {
    return 0;
  }

  const start = quietHours.startHour ?? 22; // 10 PM
  const end = quietHours.endHour ?? 8;      // 8 AM
  const { hour, minute } = getUserLocalHour(timezone);

  const inQuietHours =
    start > end
      ? hour >= start || hour < end // Wraps midnight (e.g. 22 -> 08)
      : hour >= start && hour < end;

  if (!inQuietHours) {
    return 0;
  }

  // Compute hours remaining until endHour:05
  let hoursUntilEnd = end - hour;
  if (hoursUntilEnd <= 0) {
    hoursUntilEnd += 24;
  }
  const minutesUntilEnd = hoursUntilEnd * 60 - minute + 5; // +5 min buffer past endHour
  return Math.max(60000, minutesUntilEnd * 60 * 1000);
}

/**
 * Central Notification Dispatcher Facade
 *
 * Usage:
 *   await notificationDispatcher.send('ORDER_READY_FOR_DELIVERY', {
 *     userId: order.customerId,
 *     resourceId: order._id.toString(),
 *     variables: { userName: 'Aarav', orderNumber: 'ORD-1042', ... },
 *     customData: { orderId: order._id.toString() }
 *   });
 */
async function send(eventKey, options = {}) {
  const {
    userId,
    resourceId = null,
    dedupKey = null,
    dedupTtlSeconds = DEFAULT_DEDUP_TTL_SECONDS,
    variables = {},
    customData = {},
    languageOverride = null,
    imageUrl = null,
  } = options;

  if (!eventKey) {
    return { dispatched: false, reason: 'MISSING_EVENT_KEY' };
  }

  if (!userId) {
    return { dispatched: false, reason: 'MISSING_USER_ID' };
  }

  try {
    // 1. Resolve template from cache / DB
    const template = await templateCache.getTemplate(eventKey);
    if (!template) {
      console.warn(`[NotificationDispatcher]: Template "${eventKey}" not found.`);
      return { dispatched: false, reason: 'TEMPLATE_NOT_FOUND' };
    }

    if (!template.isActive) {
      return { dispatched: false, reason: 'TEMPLATE_INACTIVE' };
    }

    // 2. Idempotency / Deduplication check
    const computedDedupKey =
      dedupKey || (resourceId ? `${template.templateKey}:${userId}:${resourceId}` : null);
    if (computedDedupKey) {
      const duplicate = await isDuplicateEvent(computedDedupKey, dedupTtlSeconds);
      if (duplicate) {
        return { dispatched: false, reason: 'DUPLICATE_SUPPRESSED', dedupKey: computedDedupKey };
      }
    }

    // 3. Load User Notification Preferences
    const pref = await NotificationPreference.findOne({ userId }).lean().catch(() => null);
    const isCritical = ALWAYS_ALLOWED_CATEGORIES.has(template.category);

    if (pref && !isCritical) {
      if (pref.categories && pref.categories[template.category] === false) {
        return { dispatched: false, reason: 'USER_OPTED_OUT_CATEGORY' };
      }
    }

    // 4. Event-based notifications dispatch immediately (no quiet hours deferral)
    const delayMs = 0;

    // 5. Render localized title, body, deepLink & actions
    const language = languageOverride || pref?.preferredLanguage || 'en';
    const rendered = resolveLocalizedContent(template, language, variables);

    if (!rendered.title || !rendered.body) {
      return { dispatched: false, reason: 'EMPTY_RENDERED_CONTENT' };
    }

    // 6. Sanitize FCM HTTP v1 Data Payload (string-only & <4KB)
    const fcmData = sanitizeFcmDataPayload({
      ...customData,
      eventKey: template.templateKey,
      category: template.category,
      deepLink: rendered.deepLink,
      clickAction: template.fcmConfig?.clickAction || 'FLUTTER_NOTIFICATION_CLICK',
      actions: rendered.actions.length > 0 ? rendered.actions : undefined,
      collapseKey: rendered.collapseKey || undefined,
      timestamp: Date.now(),
    });

    const jobPayload = {
      userId: String(userId),
      templateKey: template.templateKey,
      category: template.category,
      title: rendered.title,
      body: rendered.body,
      imageUrl: imageUrl || template.fcmConfig?.imageUrl || null,
      data: fcmData,
      channels: {
        fcm: template.channels?.fcm !== false && pref?.channels?.fcm !== false,
        inApp: template.channels?.inApp !== false && pref?.channels?.inApp !== false,
      },
      fcmConfig: {
        channelId: template.fcmConfig?.channelId || 'arangtik_orders',
        sound: template.fcmConfig?.sound || 'default',
        priority: template.fcmConfig?.priority || 'high',
        ttlSeconds: template.fcmConfig?.ttlSeconds ?? 86400,
        collapseKey: rendered.collapseKey || undefined,
      },
    };

    // 7. Enqueue into BullMQ (if registered) or fallback to direct execution
    if (typeof queueEnqueueFn === 'function') {
      const job = await queueEnqueueFn(jobPayload, { delay: delayMs });
      return {
        dispatched: true,
        queued: true,
        deferredMs: delayMs,
        jobId: job?.id || null,
        templateKey: template.templateKey,
      };
    }

    // Direct fallback (used when BullMQ queue is not wired or in unit tests)
    const notificationService = require('../notification.service');
    const directResult = await notificationService.sendToUser(userId, {
      title: jobPayload.title,
      body: jobPayload.body,
      data: jobPayload.data,
      type: template.templateKey,
      imageUrl: jobPayload.imageUrl,
    });

    return {
      dispatched: true,
      queued: false,
      deferredMs: delayMs,
      templateKey: template.templateKey,
      result: directResult,
    };
  } catch (err) {
    console.error(`[NotificationDispatcher Error] (${eventKey}):`, err.message);
    return { dispatched: false, reason: 'DISPATCH_ERROR', error: err.message };
  }
}

module.exports = {
  send,
  registerQueueHandler,
  isDuplicateEvent,
  calculateQuietHoursDelayMs,
  getUserLocalHour,
};
