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

module.exports = { validatePagination };
