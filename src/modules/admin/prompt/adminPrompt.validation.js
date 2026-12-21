const ApiError = require('../../../utils/apiError');

const validatePagination = (req, res, next) => {
  const { page = '1', limit = '20' } = req.query;
  const parsedPage = Number(page);
  const parsedLimit = Number(limit);

  if (!Number.isInteger(parsedPage) || parsedPage < 1) {
    throw new ApiError(400, 'page must be a positive integer');
  }
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    throw new ApiError(400, 'limit must be an integer between 1 and 100');
  }

  req.pagination = { page: parsedPage, limit: parsedLimit };
  next();
};

const validateUsageRange = (req, res, next) => {
  const { days = '30' } = req.query;
  if (!['1', '7', '30', '90', 'all'].includes(String(days))) {
    throw new ApiError(400, 'days must be one of 1, 7, 30, 90, or all');
  }
  req.query.days = String(days);
  next();
};

const validateImageUsage = (req, res, next) => {
  const { days = '30', feature = 'all', page = '1', limit = '10', includeRecords = 'true' } = req.query;
  const parsedPage = Number(page);
  const parsedLimit = Number(limit);
  if (!['1', '7', '30', '90', 'all'].includes(String(days))) {
    throw new ApiError(400, 'days must be one of 1, 7, 30, 90, or all');
  }
  if (!['all', 'cloth', 'jewellery', 'tryon'].includes(String(feature))) {
    throw new ApiError(400, 'feature must be all, cloth, jewellery, or tryon');
  }
  if (!Number.isInteger(parsedPage) || parsedPage < 1) {
    throw new ApiError(400, 'page must be a positive integer');
  }
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    throw new ApiError(400, 'limit must be an integer between 1 and 100');
  }
  if (!['true', 'false'].includes(String(includeRecords))) {
    throw new ApiError(400, 'includeRecords must be true or false');
  }
  req.imageUsageQuery = { days: String(days), feature: String(feature), page: parsedPage, limit: parsedLimit, includeRecords: String(includeRecords) === 'true' };
  next();
};

module.exports = { validatePagination, validateUsageRange, validateImageUsage };
