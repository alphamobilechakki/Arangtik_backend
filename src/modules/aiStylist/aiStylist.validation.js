const mongoose = require('mongoose');
const ApiError = require('../../utils/apiError');

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

/**
 * Validate POST /api/ai-stylist/generate request body
 */
const validateGenerateLook = (req, res, next) => {
  const { topWearId, bottomWearId, jewelleryIds, eventId, maxCombinations } = req.body;

  if (!topWearId && !bottomWearId) {
    throw new ApiError(400, 'Please select at least a Top Wear or Bottom Wear garment');
  }

  if (topWearId && !isValidObjectId(topWearId)) {
    throw new ApiError(400, 'Invalid topWearId');
  }

  if (bottomWearId && !isValidObjectId(bottomWearId)) {
    throw new ApiError(400, 'Invalid bottomWearId');
  }

  if (eventId && !isValidObjectId(eventId)) {
    throw new ApiError(400, 'Invalid eventId');
  }

  if (jewelleryIds !== undefined) {
    if (!Array.isArray(jewelleryIds) || jewelleryIds.some((id) => !isValidObjectId(id))) {
      throw new ApiError(400, 'jewelleryIds must be an array of valid IDs');
    }
  }

  if (maxCombinations !== undefined) {
    const num = Number(maxCombinations);
    if (!Number.isInteger(num) || num < 1 || num > 4) {
      throw new ApiError(400, 'maxCombinations must be an integer between 1 and 4');
    }
  }

  const enumFields = [
    ['photographyStyle', ['auto', 'premium_studio', 'editorial_lookbook', 'natural_casual', 'traditional_royal', 'streetwear_lifestyle']],
    ['posePreference', ['auto', 'relaxed_casual', 'confident_executive', 'traditional_graceful', 'classic_catalog']],
    ['quality', ['auto', 'high', 'ultra', 'standard']],
  ];
  for (const [field, allowed] of enumFields) {
    const value = req.body[field] ?? req.body[field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)];
    if (value !== undefined && !allowed.includes(String(value))) {
      throw new ApiError(400, `${field} must be one of: ${allowed.join(', ')}`);
    }
  }

  const customPrompt = req.body.customPrompt ?? req.body.custom_prompt;
  if (customPrompt !== undefined && (typeof customPrompt !== 'string' || customPrompt.length > 1000)) {
    throw new ApiError(400, 'customPrompt must be a string of at most 1000 characters');
  }
  if (req.body.seed !== undefined && !Number.isInteger(Number(req.body.seed))) {
    throw new ApiError(400, 'seed must be an integer');
  }

  next();
};

/**
 * Validate :id route parameter as a MongoDB ObjectId
 */
const validateLookIdParam = (req, res, next) => {
  if (!isValidObjectId(req.params.id)) {
    throw new ApiError(400, 'Invalid AI Look ID');
  }
  next();
};

module.exports = {
  validateGenerateLook,
  validateLookIdParam,
};
