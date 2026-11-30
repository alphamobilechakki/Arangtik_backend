const NotificationTemplate = require('../template.model');
const { getRedisClient, isRedisAvailable } = require('../../../config/redis.config');

const CACHE_PREFIX = 'arangtik:notif:tpl:';
const CACHE_TTL_SECONDS = 3600; // 1 hour

// L1 In-Memory fallback cache when Redis is offline
const memoryCache = new Map();

/**
 * Retrieve a notification template by templateKey.
 * Lookup order: Redis -> In-Memory Map -> MongoDB.
 */
async function getTemplate(templateKey) {
  if (!templateKey || typeof templateKey !== 'string') {
    return null;
  }

  const normalizedKey = templateKey.trim().toUpperCase();
  const cacheKey = `${CACHE_PREFIX}${normalizedKey}`;

  // 1. Try Redis L2 cache
  if (isRedisAvailable()) {
    try {
      const redis = getRedisClient();
      const cached = await redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (err) {
      console.warn('[TemplateCache Redis GET Error]:', err.message);
    }
  } else {
    // 1b. Try In-Memory L1 cache
    const memEntry = memoryCache.get(normalizedKey);
    if (memEntry && memEntry.expiresAt > Date.now()) {
      return memEntry.data;
    }
  }

  // 2. Fallback to MongoDB
  const doc = await NotificationTemplate.findOne({ templateKey: normalizedKey }).lean();
  if (!doc) {
    return null;
  }

  // 3. Populate cache
  if (isRedisAvailable()) {
    try {
      const redis = getRedisClient();
      await redis.set(cacheKey, JSON.stringify(doc), 'EX', CACHE_TTL_SECONDS);
    } catch (err) {
      console.warn('[TemplateCache Redis SET Error]:', err.message);
    }
  } else {
    memoryCache.set(normalizedKey, {
      data: doc,
      expiresAt: Date.now() + CACHE_TTL_SECONDS * 1000,
    });
  }

  return doc;
}

/**
 * Invalidate a specific template from cache (called on Admin update).
 */
async function invalidateTemplate(templateKey) {
  if (!templateKey) return;
  const normalizedKey = templateKey.trim().toUpperCase();
  const cacheKey = `${CACHE_PREFIX}${normalizedKey}`;

  memoryCache.delete(normalizedKey);

  if (isRedisAvailable()) {
    try {
      const redis = getRedisClient();
      await redis.del(cacheKey);
    } catch (err) {
      console.warn('[TemplateCache Redis DEL Error]:', err.message);
    }
  }
}

/**
 * Clear all cached notification templates.
 */
async function invalidateAllTemplates() {
  memoryCache.clear();

  if (isRedisAvailable()) {
    try {
      const redis = getRedisClient();
      const keys = await redis.keys(`${CACHE_PREFIX}*`);
      if (keys.length > 0) {
        await redis.del(...keys);
      }
    } catch (err) {
      console.warn('[TemplateCache Redis Flush Error]:', err.message);
    }
  }
}

module.exports = {
  getTemplate,
  invalidateTemplate,
  invalidateAllTemplates,
};
