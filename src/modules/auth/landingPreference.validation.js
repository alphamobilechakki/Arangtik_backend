const ApiError = require('../../utils/apiError');
const { FEATURES, EVENT_POINTS } = require('./landingPreference.service');

const validateOverride = (req, res, next) => {
  const { manualOverride } = req.body || {};
  if (typeof manualOverride !== 'string' || !['AUTO', ...FEATURES].includes(manualOverride)) {
    return next(new ApiError(400, `manualOverride must be AUTO or one of: ${FEATURES.join(', ')}`));
  }
  return next();
};

const validateUsageBatch = (req, res, next) => {
  const { events } = req.body || {};
  if (!Array.isArray(events) || events.length < 1 || events.length > 100) {
    return next(new ApiError(400, 'events must be an array containing between 1 and 100 entries'));
  }
  const invalid = events.find((event) => (
    !event ||
    !FEATURES.includes(event.feature) ||
    !Object.hasOwn(EVENT_POINTS, event.eventType) ||
    (event.count !== undefined && (!Number.isInteger(event.count) || event.count < 1 || event.count > 20))
  ));
  if (invalid) return next(new ApiError(400, 'Each event needs a valid feature, eventType, and optional count from 1 to 20'));
  return next();
};

module.exports = { validateOverride, validateUsageBatch };
