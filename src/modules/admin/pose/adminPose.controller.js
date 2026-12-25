const asyncHandler = require('../../../utils/asyncHandler');
const ApiResponse = require('../../../utils/apiResponse');
const ApiError = require('../../../utils/apiError');
const poseService = require('./adminPose.service');

const create = asyncHandler(async (req, res) => {
  const file = req.file;
  if (!file) throw new ApiError(400, 'Pose image is required');
  const pose = await poseService.create(file, req.body);
  return ApiResponse.success(res, pose, 'Pose analyzed and saved successfully', 201);
});
const list = asyncHandler(async (req, res) => ApiResponse.success(res, await poseService.list(req.query), 'Poses fetched successfully'));
const update = asyncHandler(async (req, res) => ApiResponse.success(res, await poseService.update(req.params.id, req.body), 'Pose updated successfully'));
const remove = asyncHandler(async (req, res) => ApiResponse.success(res, await poseService.remove(req.params.id), 'Pose deactivated successfully'));
const coverage = asyncHandler(async (req, res) => ApiResponse.success(res, await poseService.getCoverage(), 'Pose coverage fetched successfully'));
const backfillPreview = asyncHandler(async (req, res) => ApiResponse.success(res, await poseService.getBackfillPreview(), 'Pose backfill dry-run generated successfully'));
module.exports = { create, list, update, remove, coverage, backfillPreview };
