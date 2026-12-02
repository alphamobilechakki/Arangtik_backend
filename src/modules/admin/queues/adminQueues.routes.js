const express = require('express');
const router = express.Router();
const adminQueuesController = require('./adminQueues.controller');
const { protectAdmin } = require('../../../middlewares/auth.middleware');

router.use(protectAdmin);

router.get('/', adminQueuesController.getQueuesSnapshot);
router.post('/:queueName/jobs/:jobId/retry', adminQueuesController.retryJob);
router.delete('/:queueName/jobs/:jobId', adminQueuesController.removeJob);

module.exports = router;
