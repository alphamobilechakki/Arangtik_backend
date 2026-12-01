const ApiError = require('../../utils/apiError');

const validateRegisterToken = (req, res, next) => {
  const { token, platform } = req.body || {};

  if (!token || typeof token !== 'string' || !token.trim()) {
    return next(new ApiError(400, 'Device token is required and must be a non-empty string'));
  }

  if (platform) {
    const cleanPlatform = String(platform).trim().toUpperCase();
    if (!['ANDROID', 'IOS', 'WEB', 'OTHER'].includes(cleanPlatform)) {
      return next(
        new ApiError(400, 'Invalid platform. Allowed values: ANDROID, IOS, WEB, OTHER')
      );
    }
  }

  next();
};

const validateRemoveToken = (req, res, next) => {
  const token = req.body?.token || req.query?.token;

  if (!token || typeof token !== 'string' || !token.trim()) {
    return next(new ApiError(400, 'Device token is required to remove'));
  }

  next();
};

const ALLOWED_PREF_CATEGORIES = [
  'ORDERS',
  'PAYMENTS',
  'SUBSCRIPTIONS',
  'FREQUENT_CONNECT',
  'HARDWARE',
  'AI_STYLIST',
  'JEWELLERY',
  'MARKETING',
];

const ALLOWED_PREF_CHANNELS = ['fcm', 'inApp', 'sms', 'whatsapp'];

const validateUpdatePreferences = (req, res, next) => {
  const { preferredLanguage, categories, channels } = req.body || {};

  if (preferredLanguage !== undefined && !['en', 'hi'].includes(preferredLanguage)) {
    return next(new ApiError(400, 'preferredLanguage must be "en" or "hi"'));
  }

  if (categories !== undefined) {
    if (typeof categories !== 'object' || categories === null || Array.isArray(categories)) {
      return next(new ApiError(400, 'categories must be an object'));
    }
    for (const [key, val] of Object.entries(categories)) {
      if (!ALLOWED_PREF_CATEGORIES.includes(key)) {
        return next(
          new ApiError(400, `Invalid category "${key}". Allowed: ${ALLOWED_PREF_CATEGORIES.join(', ')}`)
        );
      }
      if (typeof val !== 'boolean') {
        return next(new ApiError(400, `Category "${key}" must be a boolean`));
      }
    }
  }

  if (channels !== undefined) {
    if (typeof channels !== 'object' || channels === null || Array.isArray(channels)) {
      return next(new ApiError(400, 'channels must be an object'));
    }
    for (const [key, val] of Object.entries(channels)) {
      if (!ALLOWED_PREF_CHANNELS.includes(key)) {
        return next(
          new ApiError(400, `Invalid channel "${key}". Allowed: ${ALLOWED_PREF_CHANNELS.join(', ')}`)
        );
      }
      if (typeof val !== 'boolean') {
        return next(new ApiError(400, `Channel "${key}" must be a boolean`));
      }
    }
  }

  next();
};

module.exports = {
  validateRegisterToken,
  validateRemoveToken,
  validateUpdatePreferences,
  ALLOWED_PREF_CATEGORIES,
  ALLOWED_PREF_CHANNELS,
};
