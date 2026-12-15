const ApiError = require('../../../utils/apiError');
const { APPLE_IAP_ENABLED, GOOGLE_PLAY_BILLING_ENABLED } = require('../../../config/env.config');

const platformEnabled = (platform) => platform === 'ios' ? APPLE_IAP_ENABLED : GOOGLE_PLAY_BILLING_ENABLED;

const normalizePlatform = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const platform = String(value).trim().toLowerCase();
  if (!['android', 'ios'].includes(platform)) {
    throw new ApiError(400, 'platform must be android or ios');
  }
  return platform;
};

const selectPlanPlatform = (plan, platform) => {
  if (!platform) return plan;
  if (!platformEnabled(platform)) return null;
  const value = plan.toObject ? plan.toObject() : { ...plan };
  value.pricing = (value.pricing || []).flatMap((tier) => {
    const mapping = tier.platforms?.[platform];
    if (!mapping?.productId) return [];
    return [{
      ...tier,
      price: mapping.price ?? tier.price,
      platforms: { [platform]: mapping },
    }];
  });
  return value.pricing.length ? value : null;
};

const selectCoinPackagePlatform = (coinPackage, platform) => {
  if (!platform) return coinPackage;
  if (!platformEnabled(platform)) return null;
  const value = coinPackage.toObject ? coinPackage.toObject() : { ...coinPackage };
  const mapping = value.platforms?.[platform];
  if (!mapping?.productId) return null;
  value.price = mapping.price ?? value.price ?? null;
  value.currency = mapping.currency || value.currency || 'INR';
  value.platforms = { [platform]: mapping };
  return value;
};

module.exports = { normalizePlatform, selectCoinPackagePlatform, selectPlanPlatform };
