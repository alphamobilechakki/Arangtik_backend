const ApiError = require('../../../utils/apiError');
const { CAMPAIGN_AUDIENCES } = require('../campaign.model');

const validateUpdateTemplate = (req, res, next) => {
  const { languages, fcmConfig, channels, isActive, bypassQuietHours } = req.body || {};

  if (languages !== undefined) {
    if (typeof languages !== 'object' || languages === null) {
      return next(new ApiError(400, 'languages must be an object'));
    }
    for (const [langCode, content] of Object.entries(languages)) {
      if (!['en', 'hi'].includes(langCode)) {
        return next(new ApiError(400, `Unsupported language code: ${langCode}`));
      }
      if (content && typeof content === 'object') {
        if (content.title !== undefined && (typeof content.title !== 'string' || !content.title.trim())) {
          return next(new ApiError(400, `Title for "${langCode}" must be a non-empty string`));
        }
        if (content.body !== undefined && (typeof content.body !== 'string' || !content.body.trim())) {
          return next(new ApiError(400, `Body for "${langCode}" must be a non-empty string`));
        }
      }
    }
  }

  if (fcmConfig !== undefined) {
    if (typeof fcmConfig !== 'object' || fcmConfig === null) {
      return next(new ApiError(400, 'fcmConfig must be an object'));
    }
    if (fcmConfig.priority !== undefined && !['high', 'normal'].includes(fcmConfig.priority)) {
      return next(new ApiError(400, 'fcmConfig.priority must be "high" or "normal"'));
    }
    if (fcmConfig.ttlSeconds !== undefined && (typeof fcmConfig.ttlSeconds !== 'number' || fcmConfig.ttlSeconds < 0)) {
      return next(new ApiError(400, 'fcmConfig.ttlSeconds must be a non-negative number'));
    }
  }

  if (channels !== undefined && (typeof channels !== 'object' || channels === null)) {
    return next(new ApiError(400, 'channels must be an object'));
  }

  if (isActive !== undefined && typeof isActive !== 'boolean') {
    return next(new ApiError(400, 'isActive must be a boolean'));
  }

  if (bypassQuietHours !== undefined && typeof bypassQuietHours !== 'boolean') {
    return next(new ApiError(400, 'bypassQuietHours must be a boolean'));
  }

  next();
};

const validateTestNotification = (req, res, next) => {
  const { templateKey, title, body, targetToken, userId } = req.body || {};

  if (!targetToken && !userId) {
    return next(new ApiError(400, 'Either targetToken or userId is required for a test send'));
  }

  if (!templateKey && (!title || !body)) {
    return next(new ApiError(400, 'Provide either templateKey or both title and body'));
  }

  next();
};

const validateCreateCampaign = (req, res, next) => {
  const { title, body, targetAudience, targetUserIds, scheduledAt } = req.body || {};

  if (!title || typeof title !== 'string' || !title.trim()) {
    return next(new ApiError(400, 'Campaign title is required'));
  }

  if (!body || typeof body !== 'string' || !body.trim()) {
    return next(new ApiError(400, 'Campaign body is required'));
  }

  if (targetAudience && !CAMPAIGN_AUDIENCES.includes(targetAudience)) {
    return next(new ApiError(400, `Invalid targetAudience. Allowed: ${CAMPAIGN_AUDIENCES.join(', ')}`));
  }

  if (targetAudience === 'SPECIFIC_USERS' && (!Array.isArray(targetUserIds) || targetUserIds.length === 0)) {
    return next(new ApiError(400, 'targetUserIds array is required when targetAudience is SPECIFIC_USERS'));
  }

  if (scheduledAt && Number.isNaN(new Date(scheduledAt).getTime())) {
    return next(new ApiError(400, 'Invalid scheduledAt date format'));
  }

  next();
};

module.exports = {
  validateUpdateTemplate,
  validateTestNotification,
  validateCreateCampaign,
};
