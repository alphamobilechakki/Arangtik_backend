const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/apiResponse');
const aiSuggestionService = require('./aiSuggestion.service');

const createSuggestion = asyncHandler(async (req, res) => {
  const result = await aiSuggestionService.suggestCombinations(req.user.id || req.user._id, req.body);
  return ApiResponse.success(res, result, 'AI outfit combinations suggested successfully', 201);
});

const refreshSuggestion = asyncHandler(async (req, res) => {
  const result = await aiSuggestionService.refreshCombinations(
    req.user.id || req.user._id,
    req.params.id
  );
  return ApiResponse.success(res, result, 'AI outfit combinations refreshed successfully');
});

const getAlternatives = asyncHandler(async (req, res) => {
  const alternatives = await aiSuggestionService.getAlternatives(
    req.user.id || req.user._id,
    req.params.id,
    req.query.slot
  );
  return ApiResponse.success(res, alternatives, 'Replacement items fetched successfully');
});

const updateSelection = asyncHandler(async (req, res) => {
  const suggestion = await aiSuggestionService.updateSelection(
    req.user.id || req.user._id,
    req.params.id,
    req.body
  );
  return ApiResponse.success(res, suggestion, 'Outfit selection updated successfully');
});

const generateLook = asyncHandler(async (req, res) => {
  const idempotencyKey = (req.get?.('idempotency-key') || req.headers?.['idempotency-key'] || req.body?.idempotencyKey || '').trim() || undefined;
  const result = await aiSuggestionService.generateSuggestionLook(
    req.user.id || req.user._id,
    req.params.id,
    {
      ...req.body,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }
  );
  return ApiResponse.success(res, result, 'AI suggestion try-on generation started', 202);
});

const markAsWorn = asyncHandler(async (req, res) => {
  const suggestion = await aiSuggestionService.markAsWorn(
    req.user.id || req.user._id,
    req.params.id
  );
  return ApiResponse.success(res, suggestion, 'Outfit marked as worn');
});

const toggleFavorite = asyncHandler(async (req, res) => {
  const result = await aiSuggestionService.toggleFavorite(
    req.user.id || req.user._id,
    req.params.id
  );
  return ApiResponse.success(res, result, 'Suggestion favorite status updated');
});

const getSuggestions = asyncHandler(async (req, res) => {
  const result = await aiSuggestionService.getSuggestions(req.user.id || req.user._id, req.query);
  return ApiResponse.success(res, result, 'AI suggestions fetched successfully');
});

const getSuggestionById = asyncHandler(async (req, res) => {
  const suggestion = await aiSuggestionService.getSuggestionById(
    req.user.id || req.user._id,
    req.params.id
  );
  return ApiResponse.success(res, suggestion, 'AI suggestion fetched successfully');
});

const deleteSuggestion = asyncHandler(async (req, res) => {
  await aiSuggestionService.softDeleteSuggestion(req.user.id || req.user._id, req.params.id);
  return ApiResponse.success(res, null, 'AI suggestion deleted successfully');
});

module.exports = {
  createSuggestion,
  refreshSuggestion,
  getAlternatives,
  updateSelection,
  generateLook,
  markAsWorn,
  toggleFavorite,
  getSuggestions,
  getSuggestionById,
  deleteSuggestion,
};
