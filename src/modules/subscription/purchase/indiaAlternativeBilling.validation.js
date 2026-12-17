const ApiError = require('../../../utils/apiError');

const ADMINISTRATIVE_AREAS = new Set([
  'ANDAMAN AND NICOBAR ISLANDS', 'ANDHRA PRADESH', 'ARUNACHAL PRADESH', 'ASSAM', 'BIHAR',
  'CHANDIGARH', 'CHHATTISGARH', 'DADRA AND NAGAR HAVELI AND DAMAN AND DIU', 'DELHI', 'GOA',
  'GUJARAT', 'HARYANA', 'HIMACHAL PRADESH', 'JAMMU AND KASHMIR', 'JHARKHAND', 'KARNATAKA',
  'KERALA', 'LADAKH', 'LAKSHADWEEP', 'MADHYA PRADESH', 'MAHARASHTRA', 'MANIPUR', 'MEGHALAYA',
  'MIZORAM', 'NAGALAND', 'ODISHA', 'PUDUCHERRY', 'PUNJAB', 'RAJASTHAN', 'SIKKIM',
  'TAMIL NADU', 'TELANGANA', 'TRIPURA', 'UTTAR PRADESH', 'UTTARAKHAND', 'WEST BENGAL',
]);

const validateCreateIndiaAlternativeOrder = (req, res, next) => {
  const { planCode, planId, durationMonths, externalTransactionToken, administrativeArea } = req.body || {};
  if ((!planCode && !planId) || ![1, 3, 6, 12].includes(Number(durationMonths))) {
    return next(new ApiError(400, 'An active plan and duration of 1, 3, 6, or 12 months are required'));
  }
  if (planCode !== undefined && (typeof planCode !== 'string' || planCode.length > 100)) {
    return next(new ApiError(400, 'planCode must be a string of at most 100 characters'));
  }
  if (planId !== undefined && (typeof planId !== 'string' || !/^[a-f\d]{24}$/i.test(planId))) {
    return next(new ApiError(400, 'planId must be a valid ID'));
  }
  if (typeof externalTransactionToken !== 'string' || externalTransactionToken.length < 10 || externalTransactionToken.length > 5000) {
    return next(new ApiError(400, 'A valid Google Play externalTransactionToken is required'));
  }
  const normalizedArea = typeof administrativeArea === 'string' ? administrativeArea.trim().toUpperCase() : '';
  if (!ADMINISTRATIVE_AREAS.has(normalizedArea)) {
    return next(new ApiError(400, 'A valid Indian administrativeArea (state or union territory) is required'));
  }
  req.body.administrativeArea = normalizedArea;
  return next();
};

const validateVerifyIndiaAlternativeOrder = (req, res, next) => {
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body || {};
  for (const [field, value, maxLength] of [
    ['razorpayOrderId', razorpayOrderId, 100],
    ['razorpayPaymentId', razorpayPaymentId, 100],
    ['razorpaySignature', razorpaySignature, 256],
  ]) {
    if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
      return next(new ApiError(400, `A valid ${field} is required`));
    }
  }
  return next();
};

module.exports = { validateCreateIndiaAlternativeOrder, validateVerifyIndiaAlternativeOrder };
