const express = require('express');
const router = express.Router();
const notificationController = require('./notification.controller');
const { protect } = require('../../middlewares/auth.middleware');
const {
  validateRegisterToken,
  validateRemoveToken,
  validateUpdatePreferences,
} = require('./notification.validation');

// Token management endpoints
router.post(
  '/device-token',
  protect,
  validateRegisterToken,
  notificationController.registerDeviceToken
);

router.delete(
  '/device-token',
  protect,
  validateRemoveToken,
  notificationController.removeDeviceToken
);

// User notification preferences endpoints
router.get('/preferences', protect, notificationController.getPreferences);
router.put(
  '/preferences',
  protect,
  validateUpdatePreferences,
  notificationController.updatePreferences
);

// In-app notifications inbox endpoints
router.get('/', protect, notificationController.getNotifications);
router.patch('/read-all', protect, notificationController.markAllAsRead);
router.patch('/:id/read', protect, notificationController.markAsRead);

module.exports = router;
