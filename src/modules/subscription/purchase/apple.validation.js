const ApiError = require('../../../utils/apiError');

const validateApplePurchase = (req, res, next) => {
  const { productType, signedTransactionInfo } = req.body || {};
  if (!['subscription', 'coin_pack'].includes(productType)) {
    return next(new ApiError(400, 'productType must be subscription or coin_pack'));
  }
  if (typeof signedTransactionInfo !== 'string' || signedTransactionInfo.length < 20 || signedTransactionInfo.length > 20000) {
    return next(new ApiError(400, 'A valid signedTransactionInfo is required'));
  }
  return next();
};

const validateAppleRestore = (req, res, next) => {
  const { signedTransactions } = req.body || {};
  if (!Array.isArray(signedTransactions) || signedTransactions.length < 1 || signedTransactions.length > 50) {
    return next(new ApiError(400, 'signedTransactions must contain between 1 and 50 transactions'));
  }
  if (signedTransactions.some((item) => typeof item !== 'string' || item.length < 20 || item.length > 20000)) {
    return next(new ApiError(400, 'Each signed transaction must be a valid signed transaction string'));
  }
  return next();
};

const validateAppleNotification = (req, res, next) => {
  const { signedPayload } = req.body || {};
  if (typeof signedPayload !== 'string' || signedPayload.length < 20 || signedPayload.length > 50000) {
    return next(new ApiError(400, 'A valid signedPayload is required'));
  }
  return next();
};

module.exports = { validateApplePurchase, validateAppleRestore, validateAppleNotification };
