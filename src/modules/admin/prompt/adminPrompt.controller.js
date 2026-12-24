const asyncHandler = require('../../../utils/asyncHandler');
const ApiResponse = require('../../../utils/apiResponse');
const adminPromptService = require('./adminPrompt.service');

const listPrompts = (collectionKey, label) => asyncHandler(async (req, res) => {
  const result = await adminPromptService.getPromptRecords(collectionKey, req.pagination);
  return ApiResponse.success(res, result, `${label} prompt records retrieved successfully`);
});

const getAnalytics = asyncHandler(async (req, res) => {
  const result = await adminPromptService.getAnalytics();
  return ApiResponse.success(res, result, 'Prompt analytics retrieved successfully');
});

const getUsageAnalytics = asyncHandler(async (req, res) => {
  const result = await adminPromptService.getUsageAnalytics(req.usageQuery || { days: req.query.days || '30' });
  return ApiResponse.success(res, result, 'OpenAI usage analytics retrieved successfully');
});

const getUsageRequests = asyncHandler(async (req, res) => {
  const result = await adminPromptService.getUsageRequests(req.usageRequestsQuery || req.query);
  return ApiResponse.success(res, result, 'Request-level AI usage retrieved successfully');
});

const getImageUsage = asyncHandler(async (req, res) => {
  const result = await adminPromptService.getImageUsage(req.imageUsageQuery);
  return ApiResponse.success(res, result, 'Generated image usage retrieved successfully');
});

const getOpenAiPerImageUsage = asyncHandler(async (req, res) => {
  const result = await adminPromptService.getOpenAiPerImageUsage(req.usageQuery || { days: req.query.days || '30' });
  return ApiResponse.success(res, result, 'OpenAI per-input-image usage retrieved successfully');
});

const getOpenAiImageDetails = asyncHandler(async (req, res) => {
  const result = await adminPromptService.getOpenAiImageDetails({
    feature: req.query.feature,
    requestId: req.query.requestId,
    sourceImageKey: req.query.sourceImageKey,
  });
  return ApiResponse.success(res, result, 'OpenAI image pipeline details retrieved successfully');
});

module.exports = {
  getClothPrompts: listPrompts('cloth', 'Cloth'),
  getJewelleryPrompts: listPrompts('jewellery', 'Jewellery'),
  getTryonPrompts: listPrompts('tryon', 'Try-on'),
  getAnalytics,
  getUsageAnalytics,
  getUsageRequests,
  getImageUsage,
  getOpenAiPerImageUsage,
  getOpenAiImageDetails,
};
