const asyncHandler = require('../../../utils/asyncHandler');
const ApiResponse = require('../../../utils/apiResponse');
const service = require('./adminAiStylist.service');

const getLookTraces = asyncHandler(async (req, res) => {
  const result = await service.getLookTraces(req.query);
  return ApiResponse.success(res, result, 'Try-on traces fetched successfully');
});

module.exports = { getLookTraces };
