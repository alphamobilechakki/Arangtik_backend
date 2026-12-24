const express = require('express');
const { protectAdmin } = require('../../../middlewares/auth.middleware');
const controller = require('./adminPrompt.controller');
const { validatePagination, validateUsageRange, validateUsageRequests, validateImageUsage } = require('./adminPrompt.validation');

const router = express.Router();
router.use(protectAdmin);

router.get('/analytics', controller.getAnalytics);
router.get('/usage', validateUsageRange, controller.getUsageAnalytics);
router.get('/usage/requests', validateUsageRequests, controller.getUsageRequests);
router.get('/usage/images', validateImageUsage, controller.getImageUsage);
router.get('/usage/openai-per-image', validateUsageRange, controller.getOpenAiPerImageUsage);
router.get('/usage/openai-image-details', controller.getOpenAiImageDetails);
router.get('/cloth', validatePagination, controller.getClothPrompts);
router.get('/jewellery', validatePagination, controller.getJewelleryPrompts);
router.get('/tryon', validatePagination, controller.getTryonPrompts);

module.exports = router;
