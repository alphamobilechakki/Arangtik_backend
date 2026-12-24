const ApiError = require('../../../utils/apiError');

const VALID_DAYS = ['1', '7', '30', '90', 'all'];
const VALID_FEATURES = ['all', 'cloth', 'jewellery', 'tryon', 'ai_stylist', 'ai_suggestion', 'wardrobe', 'pantry'];
const VALID_GRANULARITIES = ['daily', 'weekly', 'monthly'];

const parseDateParam = (value, label, endOfDay = false) => {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
  const parsed = new Date(isDateOnly ? `${text}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z` : text);
  if (Number.isNaN(parsed.getTime())) {
    throw new ApiError(400, `${label} must be a valid ISO date`);
  }
  return parsed;
};

const parseUsageFilters = (query = {}) => {
  const {
    days = '30',
    startDate = '',
    endDate = '',
    feature = 'all',
    provider = 'all',
    model = '',
    user = '',
    userId = '',
    requestId = '',
    jobId = '',
    status = '',
    cacheSource = '',
    granularity = 'daily',
    search = '',
  } = query;

  if (!VALID_DAYS.includes(String(days))) {
    throw new ApiError(400, 'days must be one of 1, 7, 30, 90, or all');
  }
  const normalizedFeature = String(feature || 'all').trim().toLowerCase();
  if (!VALID_FEATURES.includes(normalizedFeature)) {
    throw new ApiError(400, 'feature must be one of all, cloth, jewellery, tryon, ai_stylist, ai_suggestion, wardrobe, or pantry');
  }
  const normalizedGranularity = String(granularity || 'daily').trim().toLowerCase();
  if (!VALID_GRANULARITIES.includes(normalizedGranularity)) {
    throw new ApiError(400, 'granularity must be daily, weekly, or monthly');
  }

  const start = parseDateParam(startDate, 'startDate', false);
  const end = parseDateParam(endDate, 'endDate', true);
  if (start && end && start > end) {
    throw new ApiError(400, 'startDate must be before or equal to endDate');
  }

  return {
    days: String(days),
    startDate: start ? start.toISOString() : '',
    endDate: end ? end.toISOString() : '',
    feature: normalizedFeature,
    provider: String(provider || 'all').trim().toLowerCase(),
    model: String(model || '').trim(),
    user: String(user || userId || '').trim(),
    requestId: String(requestId || '').trim(),
    jobId: String(jobId || '').trim(),
    status: String(status || '').trim().toLowerCase(),
    cacheSource: String(cacheSource || '').trim().toLowerCase(),
    granularity: normalizedGranularity,
    search: String(search || '').trim(),
  };
};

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
  req.usageQuery = parseUsageFilters(req.query);
  req.query.days = req.usageQuery.days;
  next();
};

const validateUsageRequests = (req, res, next) => {
  const filters = parseUsageFilters(req.query);
  const { page = '1', limit = '20', sortBy = 'createdAt', sortOrder = 'desc' } = req.query;
  const parsedPage = Number(page);
  const parsedLimit = Number(limit);
  if (!Number.isInteger(parsedPage) || parsedPage < 1) {
    throw new ApiError(400, 'page must be a positive integer');
  }
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    throw new ApiError(400, 'limit must be an integer between 1 and 100');
  }
  req.usageRequestsQuery = {
    ...filters,
    page: parsedPage,
    limit: parsedLimit,
    sortBy: String(sortBy || 'createdAt'),
    sortOrder: String(sortOrder || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc',
  };
  next();
};

const validateImageUsage = (req, res, next) => {
  const { days = '30', feature = 'all', page = '1', limit = '10', includeRecords = 'true', startDate = '', endDate = '' } = req.query;
  const parsedPage = Number(page);
  const parsedLimit = Number(limit);
  if (!VALID_DAYS.includes(String(days))) {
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
  const start = parseDateParam(startDate, 'startDate', false);
  const end = parseDateParam(endDate, 'endDate', true);
  if (start && end && start > end) {
    throw new ApiError(400, 'startDate must be before or equal to endDate');
  }
  req.imageUsageQuery = {
    days: String(days),
    startDate: start ? start.toISOString() : '',
    endDate: end ? end.toISOString() : '',
    feature: String(feature),
    page: parsedPage,
    limit: parsedLimit,
    includeRecords: String(includeRecords) === 'true',
  };
  next();
};

module.exports = {
  validatePagination,
  validateUsageRange,
  validateUsageRequests,
  validateImageUsage,
  parseUsageFilters,
};
