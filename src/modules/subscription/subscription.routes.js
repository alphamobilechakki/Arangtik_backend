const express = require('express');
const router = express.Router();
const subscriptionController = require('./subscription.controller');
const { protect } = require('../../middlewares/auth.middleware');
const {
  validateApplePurchase,
  validateAppleRestore,
  validateAppleNotification,
} = require('./purchase/apple.validation');
const { validateGooglePurchase, validateGoogleNotification } = require('./purchase/google.validation');
const {
  validateCreateIndiaAlternativeOrder,
  validateVerifyIndiaAlternativeOrder,
} = require('./purchase/indiaAlternativeBilling.validation');

// Public route to view plans
router.get('/plans', subscriptionController.getPlans);

// Webhook endpoint (Raw body/verification)
router.post('/webhook', subscriptionController.handleWebhook);
router.post('/apple/notifications', validateAppleNotification, subscriptionController.handleAppleNotification);
router.post('/google/notifications', validateGoogleNotification, subscriptionController.handleGooglePlayNotification);


// User-protected subscription endpoints
router.use(protect);
router.get('/my', subscriptionController.getMySubscription);
router.post('/create-order', subscriptionController.createOrder);
router.post('/verify', subscriptionController.verifyPayment);
router.post('/india-alternative/create-order', validateCreateIndiaAlternativeOrder, subscriptionController.createIndiaAlternativeOrder);
router.post('/india-alternative/verify', validateVerifyIndiaAlternativeOrder, subscriptionController.verifyIndiaAlternativePayment);
router.get('/apple/account-token', subscriptionController.getAppleAccountToken);
router.post('/apple/purchases/verify', validateApplePurchase, subscriptionController.verifyApplePurchase);
router.post('/apple/restore', validateAppleRestore, subscriptionController.restoreApplePurchases);
router.get('/google/account-id', subscriptionController.getGooglePlayAccountId);
router.post('/google/purchases/verify', validateGooglePurchase, subscriptionController.verifyGooglePlayPurchase);

module.exports = router;

