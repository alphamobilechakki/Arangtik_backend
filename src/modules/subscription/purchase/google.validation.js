const ApiError = require('../../../utils/apiError');

const validateGooglePurchase = (req, res, next) => {
  const { productType, productId, purchaseToken } = req.body || {};
  if (!['subscription', 'coin_pack'].includes(productType)) {
    return next(new ApiError(400, 'productType must be subscription or coin_pack'));
  }
  if (typeof productId !== 'string' || !productId.trim() || productId.length > 200) {
    return next(new ApiError(400, 'A valid productId is required'));
  }
  if (typeof purchaseToken !== 'string' || purchaseToken.length < 20 || purchaseToken.length > 5000) {
    return next(new ApiError(400, 'A valid purchaseToken is required'));
  }
  return next();
};

const validateGoogleNotification = (req, res, next) => {
  if (!req.body?.message?.data || typeof req.body.message.data !== 'string') {
    return next(new ApiError(400, 'A valid Google Pub/Sub message is required'));
  }
  return next();
};

module.exports = { validateGooglePurchase, validateGoogleNotification };
