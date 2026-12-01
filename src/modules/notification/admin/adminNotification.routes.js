const express = require('express');
const router = express.Router();
const adminNotificationController = require('./adminNotification.controller');
const { protectAdmin } = require('../../../middlewares/auth.middleware');
const {
  validateUpdateTemplate,
  validateTestNotification,
  validateCreateCampaign,
} = require('./adminNotification.validation');

// All admin notification endpoints require Admin Authorization
router.use(protectAdmin);

// ── Template Management ─────────────────────────────────────
router.get('/templates', adminNotificationController.listTemplates);
router.get('/templates/:key', adminNotificationController.getTemplate);
router.put('/templates/:key', validateUpdateTemplate, adminNotificationController.updateTemplate);
router.post('/templates/:key/preview', adminNotificationController.previewTemplate);
router.post('/templates/:key/rollback/:version', adminNotificationController.rollbackTemplate);

// ── Testing & Broadcasts ────────────────────────────────────
router.post('/test', validateTestNotification, adminNotificationController.sendTestNotification);
router.get('/campaigns', adminNotificationController.listCampaigns);
router.post('/broadcast', validateCreateCampaign, adminNotificationController.createCampaign);
router.patch('/campaigns/:id', adminNotificationController.updateCampaign);
router.post('/campaigns/:id/cancel', adminNotificationController.cancelCampaign);

// ── Analytics & Telemetry ───────────────────────────────────
router.get('/analytics', adminNotificationController.getAnalytics);

module.exports = router;
