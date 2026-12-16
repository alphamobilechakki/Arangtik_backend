const express = require('express');
const { protectAdmin } = require('../../../middlewares/auth.middleware');
const controller = require('./adminPrompt.controller');
const { validatePagination, validateUsageRange } = require('./adminPrompt.validation');

const router = express.Router();
router.use(protectAdmin);

router.get('/analytics', controller.getAnalytics);
router.get('/usage', validateUsageRange, controller.getUsageAnalytics);
router.get('/cloth', validatePagination, controller.getClothPrompts);
router.get('/jewellery', validatePagination, controller.getJewelleryPrompts);
router.get('/tryon', validatePagination, controller.getTryonPrompts);

module.exports = router;
