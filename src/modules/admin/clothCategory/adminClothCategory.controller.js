const asyncHandler = require('../../../utils/asyncHandler');
const ApiResponse = require('../../../utils/apiResponse');
const service = require('./clothCategory.service');

const list = asyncHandler(async (req, res) => ApiResponse.success(res, await service.list(req.query), 'Cloth categories fetched'));
const create = asyncHandler(async (req, res) => ApiResponse.success(res, await service.create(req.body), 'Cloth category created', 201));
const update = asyncHandler(async (req, res) => ApiResponse.success(res, await service.update(req.params.id, req.body), 'Cloth category updated'));
const deactivate = asyncHandler(async (req, res) => ApiResponse.success(res, await service.deactivate(req.params.id), 'Cloth category deactivated'));
const listUnmatched = asyncHandler(async (req, res) => ApiResponse.success(res, await service.listUnmatchedItems(req.query), 'Unmatched garments fetched'));
const assignItem = asyncHandler(async (req, res) => ApiResponse.success(res, await service.assignItem(req.params.itemId, req.body.clothCategoryId), 'Cloth category assigned'));

module.exports = { list, create, update, deactivate, listUnmatched, assignItem };
