const mongoose = require('mongoose');
const ApiError = require('../../../../utils/apiError');

const validatePlatforms = (platforms) => {
  if (platforms === undefined) return null;
  if (!platforms || typeof platforms !== 'object' || Array.isArray(platforms)) {
    return 'platforms must be an object';
  }
  for (const platform of ['android', 'ios']) {
    const mapping = platforms[platform];
    if (mapping === undefined) continue;
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
      return `${platform} mapping must be an object`;
    }
    if (mapping.price !== undefined && (!Number.isFinite(Number(mapping.price)) || Number(mapping.price) < 0)) {
      return `${platform} price must be a non-negative number`;
    }
    if (mapping.currency !== undefined && !/^[A-Za-z]{3}$/.test(String(mapping.currency))) {
      return `${platform} currency must be a three-letter currency code`;
    }
    if (mapping.productId !== undefined && typeof mapping.productId !== 'string') {
      return `${platform} product ID must be a string`;
    }
  }
  return null;
};

const validateCreateCoinPackage = (req, res, next) => {
  const { name, coins, bonusCoins } = req.body;

  if (!name || typeof name !== 'string' || !name.trim()) {
    return next(new ApiError(400, 'Package name is required'));
  }

  if (coins === undefined || coins === null) {
    return next(new ApiError(400, 'Coins amount is required'));
  }
  if (!Number.isInteger(Number(coins)) || Number(coins) < 1) {
    return next(new ApiError(400, 'Coins must be a positive integer'));
  }

  if (bonusCoins !== undefined && bonusCoins !== null) {
    if (!Number.isInteger(Number(bonusCoins)) || Number(bonusCoins) < 0) {
      return next(new ApiError(400, 'Bonus coins must be a non-negative integer'));
    }
  }

  const platformError = validatePlatforms(req.body.platforms);
  if (platformError) return next(new ApiError(400, platformError));

  next();
};

const validateUpdateCoinPackage = (req, res, next) => {
  const { name, coins, bonusCoins } = req.body;

  if (name !== undefined) {
    if (typeof name !== 'string' || !name.trim()) {
      return next(new ApiError(400, 'Package name cannot be empty'));
    }
  }

  if (coins !== undefined) {
    if (!Number.isInteger(Number(coins)) || Number(coins) < 1) {
      return next(new ApiError(400, 'Coins must be a positive integer'));
    }
  }

  if (bonusCoins !== undefined && bonusCoins !== null) {
    if (!Number.isInteger(Number(bonusCoins)) || Number(bonusCoins) < 0) {
      return next(new ApiError(400, 'Bonus coins must be a non-negative integer'));
    }
  }

  const platformError = validatePlatforms(req.body.platforms);
  if (platformError) return next(new ApiError(400, platformError));

  next();
};

const validateCoinPackageId = (req, res, next) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return next(new ApiError(400, 'Invalid coin package ID'));
  }
  next();
};

const validateStatusUpdate = (req, res, next) => {
  const { isActive } = req.body;

  if (isActive === undefined || isActive === null || typeof isActive !== 'boolean') {
    return next(new ApiError(400, 'isActive must be a boolean value'));
  }

  next();
};

module.exports = {
  validateCreateCoinPackage,
  validateUpdateCoinPackage,
  validateCoinPackageId,
  validateStatusUpdate,
};

