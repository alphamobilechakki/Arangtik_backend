const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/apiResponse');
const subscriptionService = require('./subscription.service');
const applePurchaseService = require('./purchase/apple.service');
const googlePurchaseService = require('./purchase/google.service');

class SubscriptionController {
  getPlans = asyncHandler(async (req, res) => {
    const plans = await subscriptionService.getPublicPlans(req.query.platform);
    return ApiResponse.success(res, plans, 'Active plans retrieved successfully');
  });

  createOrder = asyncHandler(async (req, res) => {
    const result = await subscriptionService.createSubscriptionOrder(req.user.id, req.body);
    return ApiResponse.success(res, result, 'Razorpay order created successfully');
  });

  verifyPayment = asyncHandler(async (req, res) => {
    const result = await subscriptionService.verifyAndActivateSubscription(req.user.id, req.body);
    return ApiResponse.success(res, result, 'Subscription activated successfully');
  });

  createIndiaAlternativeOrder = asyncHandler(async (req, res) => {
    const result = await subscriptionService.createIndiaAlternativeSubscriptionOrder(req.user.id, req.body);
    return ApiResponse.created(res, result, 'India alternative billing order created successfully');
  });

  verifyIndiaAlternativePayment = asyncHandler(async (req, res) => {
    const result = await subscriptionService.verifyIndiaAlternativeSubscription(req.user.id, req.body);
    return ApiResponse.success(res, result, 'Alternative payment verified and reported');
  });

  getMySubscription = asyncHandler(async (req, res) => {
    const data = await subscriptionService.getMySubscription(req.user.id);
    return ApiResponse.success(res, data, 'Current subscription retrieved successfully');
  });

  handleWebhook = asyncHandler(async (req, res) => {
    const signature = req.headers['x-razorpay-signature'];
    const result = await subscriptionService.processRazorpayWebhook(req.body, signature);
    return ApiResponse.success(res, result, 'Webhook handled successfully');
  });

  getAppleAccountToken = asyncHandler(async (req, res) => {
    const token = await applePurchaseService.getOrCreateAccountToken(req.user.id);
    return ApiResponse.success(res, { appAccountToken: token }, 'Apple account token retrieved successfully');
  });

  verifyApplePurchase = asyncHandler(async (req, res) => {
    const result = await applePurchaseService.verifyPurchase(req.user.id, req.body);
    return ApiResponse.success(res, result, 'Apple purchase verified successfully');
  });

  restoreApplePurchases = asyncHandler(async (req, res) => {
    const result = await applePurchaseService.restorePurchases(req.user.id, req.body.signedTransactions);
    return ApiResponse.success(res, result, 'Apple purchases restored successfully');
  });

  handleAppleNotification = asyncHandler(async (req, res) => {
    const result = await applePurchaseService.handleNotification(req.body.signedPayload);
    return ApiResponse.success(res, result, 'Apple notification handled successfully');
  });

  getGooglePlayAccountId = asyncHandler(async (req, res) => {
    const obfuscatedAccountId = await googlePurchaseService.getOrCreateAccountId(req.user.id);
    return ApiResponse.success(res, { obfuscatedAccountId }, 'Google Play account ID retrieved successfully');
  });

  verifyGooglePlayPurchase = asyncHandler(async (req, res) => {
    const result = await googlePurchaseService.verifyPurchase(req.user.id, req.body);
    return ApiResponse.success(res, result, 'Google Play purchase verified successfully');
  });

  handleGooglePlayNotification = asyncHandler(async (req, res) => {
    const result = await googlePurchaseService.handleNotification(req.headers.authorization, req.body);
    return ApiResponse.success(res, result, 'Google Play notification handled successfully');
  });
}

module.exports = new SubscriptionController();

