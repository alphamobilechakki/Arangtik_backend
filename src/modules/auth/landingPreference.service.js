const User = require('./user.model');
const ApiError = require('../../utils/apiError');

const FEATURES = ['wardrobe', 'tiniTini', 'jewellery'];
const FALLBACK_FEATURE = 'wardrobe';
const HALF_LIFE_DAYS = 7;
const PERSONALIZATION_MIN_SCORE = 5;
const SWITCH_MARGIN = 0.15;
const EVENT_POINTS = { feature_open: 1, meaningful_action: 3 };
const MAX_EVENTS_PER_BATCH = 100;
const MAX_EVENT_COUNT = 20;

const emptyScores = () => Object.fromEntries(FEATURES.map((feature) => [feature, 0]));

function calculateScores(scores = {}, lastUpdatedAt, events = [], now = new Date()) {
  const previous = emptyScores();
  for (const feature of FEATURES) {
    previous[feature] = Math.max(0, Number(scores[feature]) || 0);
  }

  const elapsedDays = lastUpdatedAt ? Math.max(0, (now - new Date(lastUpdatedAt)) / 86400000) : 0;
  const decay = Math.pow(0.5, elapsedDays / HALF_LIFE_DAYS);
  const nextScores = Object.fromEntries(FEATURES.map((feature) => [feature, previous[feature] * decay]));

  for (const event of events) {
    nextScores[event.feature] += EVENT_POINTS[event.eventType] * (event.count || 1);
  }
  return nextScores;
}

function chooseDefault(scores, currentDefault = FALLBACK_FEATURE) {
  const leader = FEATURES.reduce((best, feature) => scores[feature] > scores[best] ? feature : best, FEATURES[0]);
  const total = FEATURES.reduce((sum, feature) => sum + scores[feature], 0);
  if (total < PERSONALIZATION_MIN_SCORE) return FALLBACK_FEATURE;
  if (leader === currentDefault) return currentDefault;
  const currentScore = scores[currentDefault] || 0;
  if (currentScore === 0 || scores[leader] >= currentScore * (1 + SWITCH_MARGIN)) return leader;
  return currentDefault;
}

function serializePreference(preference) {
  const scores = Object.fromEntries(FEATURES.map((feature) => [feature, Number(preference?.scores?.[feature]) || 0]));
  const defaultFeature = FEATURES.includes(preference?.defaultFeature) ? preference.defaultFeature : FALLBACK_FEATURE;
  const manualOverride = ['AUTO', ...FEATURES].includes(preference?.manualOverride) ? preference.manualOverride : 'AUTO';
  return {
    scores,
    defaultFeature,
    manualOverride,
    effectiveFeature: manualOverride === 'AUTO' ? defaultFeature : manualOverride,
    lastUpdatedAt: preference?.lastUpdatedAt || null,
  };
}

class LandingPreferenceService {
  async get(userId) {
    const user = await User.findById(userId).select('landingPreference');
    if (!user) throw new ApiError(404, 'User not found');
    return serializePreference(user.landingPreference);
  }

  async updateOverride(userId, manualOverride) {
    if (!['AUTO', ...FEATURES].includes(manualOverride)) throw new ApiError(400, 'Invalid landing screen preference');
    const user = await User.findById(userId).select('landingPreference');
    if (!user) throw new ApiError(404, 'User not found');
    user.landingPreference = user.landingPreference || {};
    user.landingPreference.manualOverride = manualOverride;
    await user.save();
    return serializePreference(user.landingPreference);
  }

  async recordUsage(userId, events) {
    if (!Array.isArray(events) || events.length < 1 || events.length > MAX_EVENTS_PER_BATCH) {
      throw new ApiError(400, `events must contain between 1 and ${MAX_EVENTS_PER_BATCH} entries`);
    }
    for (const event of events) {
      if (!event || !FEATURES.includes(event.feature) || !Object.hasOwn(EVENT_POINTS, event.eventType)) {
        throw new ApiError(400, 'Each event must include a valid feature and eventType');
      }
      if (event.count !== undefined && (!Number.isInteger(event.count) || event.count < 1 || event.count > MAX_EVENT_COUNT)) {
        throw new ApiError(400, `Event count must be an integer between 1 and ${MAX_EVENT_COUNT}`);
      }
    }

    const user = await User.findById(userId).select('landingPreference');
    if (!user) throw new ApiError(404, 'User not found');
    const preference = user.landingPreference || {};
    const scores = calculateScores(preference.scores, preference.lastUpdatedAt, events);
    const defaultFeature = chooseDefault(scores, preference.defaultFeature || FALLBACK_FEATURE);

    user.landingPreference = {
      scores,
      defaultFeature,
      manualOverride: preference.manualOverride || 'AUTO',
      lastUpdatedAt: new Date(),
    };
    await user.save();
    return serializePreference(user.landingPreference);
  }
}

module.exports = {
  LandingPreferenceService,
  FEATURES,
  EVENT_POINTS,
  calculateScores,
  chooseDefault,
  serializePreference,
};
