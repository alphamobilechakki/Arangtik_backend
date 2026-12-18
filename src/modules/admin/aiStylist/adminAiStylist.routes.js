const express = require('express');
const router = express.Router();
const { protectAdmin } = require('../../../middlewares/auth.middleware');
const controller = require('./adminAiStylist.controller');

router.use(protectAdmin);
router.get('/looks', controller.getLookTraces);

module.exports = router;
