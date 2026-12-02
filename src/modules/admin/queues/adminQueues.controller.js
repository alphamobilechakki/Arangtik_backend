const asyncHandler = require('../../../utils/asyncHandler');
const ApiResponse = require('../../../utils/apiResponse');
const adminQueuesService = require('./adminQueues.service');

/**
 * @desc    Get BullMQ queue counts & normalized job list for Admin Queue Monitor
 * @route   GET /api/admin/queues
 * @access  Private (Admin)
 */
const getQueuesSnapshot = asyncHandler(async (req, res) => {
  const { queue, state, search, limit } = req.query;
  const data = await adminQueuesService.getQueuesSnapshot({ queue, state, search, limit });
  return ApiResponse.success(res, data, 'Queue snapshot fetched successfully');
});

/**
 * @desc    Retry a failed BullMQ job
 * @route   POST /api/admin/queues/:queueName/jobs/:jobId/retry
 * @access  Private (Admin)
 */
const retryJob = asyncHandler(async (req, res) => {
  const { queueName, jobId } = req.params;
  const result = await adminQueuesService.retryJob(queueName, jobId);
  return ApiResponse.success(res, result, 'Job queued for retry');
});

/**
 * @desc    Remove a non-active BullMQ job
 * @route   DELETE /api/admin/queues/:queueName/jobs/:jobId
 * @access  Private (Admin)
 */
const removeJob = asyncHandler(async (req, res) => {
  const { queueName, jobId } = req.params;
  const result = await adminQueuesService.removeJob(queueName, jobId);
  return ApiResponse.success(res, result, 'Job removed from queue');
});

module.exports = {
  getQueuesSnapshot,
  retryJob,
  removeJob,
};
