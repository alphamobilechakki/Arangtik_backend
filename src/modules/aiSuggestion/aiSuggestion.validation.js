const mongoose = require('mongoose');
const ApiError = require('../../utils/apiError');

const VALID_SEASONS = ['SUMMER', 'WINTER', 'MONSOON', 'SPRING', 'AUTUMN', 'ALL_SEASON'];
const VALID_TIME_OF_DAY = ['DAY', 'EVENING', 'NIGHT'];

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const validateCreateSuggestion = (req, res, next) => {
  const { wardrobeId, eventType, season, timeOfDay, customPrompt } = req.body || {};

  if (wardrobeId !== undefined && wardrobeId !== null && wardrobeId !== '' && !isValidObjectId(wardrobeId)) {
    throw new ApiError(400, 'Invalid wardrobeId');
  }

  if (eventType !== undefined && (typeof eventType !== 'string' || eventType.trim().length > 60)) {
    throw new ApiError(400, 'eventType must be a string up to 60 characters');
  }

  if (season !== undefined && season !== '') {
    const normalizedSeason = String(season).trim().toUpperCase();
    if (!VALID_SEASONS.includes(normalizedSeason)) {
      throw new ApiError(400, `season must be one of: ${VALID_SEASONS.join(', ')}`);
    }
  }

  if (timeOfDay !== undefined && timeOfDay !== '') {
    const normalizedTime = String(timeOfDay).trim().toUpperCase();
    if (!VALID_TIME_OF_DAY.includes(normalizedTime)) {
      throw new ApiError(400, `timeOfDay must be one of: ${VALID_TIME_OF_DAY.join(', ')}`);
    }
  }

  if (customPrompt !== undefined && (typeof customPrompt !== 'string' || customPrompt.trim().length > 300)) {
    throw new ApiError(400, 'customPrompt must be a string up to 300 characters');
  }

  next();
};

const validateSelectionFields = (req, res, next) => {
  const { combinationIndex, topWearId, bottomWearId, outerwearId, jewelleryIds } = req.body || {};

  if (combinationIndex !== undefined) {
    const idx = Number(combinationIndex);
    if (!Number.isInteger(idx) || idx < 0) {
      throw new ApiError(400, 'combinationIndex must be a non-negative integer');
    }
  }

  if (topWearId !== undefined && topWearId !== null && !isValidObjectId(topWearId)) {
    throw new ApiError(400, 'Invalid topWearId');
  }

  if (bottomWearId !== undefined && bottomWearId !== null && !isValidObjectId(bottomWearId)) {
    throw new ApiError(400, 'Invalid bottomWearId');
  }

  if (outerwearId !== undefined && outerwearId !== null && !isValidObjectId(outerwearId)) {
    throw new ApiError(400, 'Invalid outerwearId');
  }

  if (jewelleryIds !== undefined) {
    if (!Array.isArray(jewelleryIds) || jewelleryIds.some((id) => !isValidObjectId(id))) {
      throw new ApiError(400, 'jewelleryIds must be an array of valid IDs');
    }
    if (jewelleryIds.length > 4) {
      throw new ApiError(400, 'You can select up to 4 jewellery items');
    }
  }

  next();
};

const validateSuggestionIdParam = (req, res, next) => {
  if (!isValidObjectId(req.params.id)) {
    throw new ApiError(400, 'Invalid AI Suggestion ID');
  }
  next();
};

module.exports = {
  validateCreateSuggestion,
  validateSelectionFields,
  validateSuggestionIdParam,
};
