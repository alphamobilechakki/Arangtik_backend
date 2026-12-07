const conversationService = require('./conversation.service');
const asyncHandler = require('../../../utils/asyncHandler');
const ApiResponse = require('../../../utils/apiResponse');
const { validateCreateConversation, validateAutoDeleteSettings } = require('../message/message.validation');

/**
 * POST /api/fc/conversations – Create or fetch direct 1:1 conversation
 */
const createOrGetDirectConversation = asyncHandler(async (req, res) => {
  validateCreateConversation(req.body);
  const conversation = await conversationService.getOrCreateDirectConversation(
    req.user.id,
    req.body.participantId
  );
  return ApiResponse.success(res, conversation, 'Conversation retrieved successfully');
});

/**
 * GET /api/fc/conversations – List all conversations for the user
 */
const getUserConversations = asyncHandler(async (req, res) => {
  const conversations = await conversationService.getUserConversations(req.user.id);
  return ApiResponse.success(res, conversations, 'User conversations retrieved successfully');
});

const getDirectMessageRequests = asyncHandler(async (req, res) => {
  const result = await conversationService.getDirectMessageRequests(req.user.id, req.query);
  return ApiResponse.success(res, result, 'Direct message requests retrieved successfully');
});

const respondToDirectMessageRequest = asyncHandler(async (req, res) => {
  const result = await conversationService.respondToDirectMessageRequest(
    req.params.id,
    req.user.id,
    req.body?.action
  );
  return ApiResponse.success(res, result, 'Direct message request response saved');
});

/**
 * GET /api/fc/conversations/:id – Get details of a single conversation
 */
const getConversationById = asyncHandler(async (req, res) => {
  const conversation = await conversationService.getConversationById(
    req.params.id,
    req.user.id
  );
  return ApiResponse.success(res, conversation, 'Conversation details retrieved successfully');
});

/**
 * GET /api/fc/conversations/:id/history – Get full paginated conversation history
 */
const getConversationHistory = asyncHandler(async (req, res) => {
  const messageService = require('../message/message.service');
  const result = await messageService.getMessages(
    req.params.id,
    req.user.id,
    req.query
  );
  return ApiResponse.success(res, result, 'Conversation history retrieved successfully');
});

/**
 * GET /api/fc/conversations/auto-delete-presets – Get preset auto-delete timer options
 */
const getAutoDeletePresets = asyncHandler(async (req, res) => {
  const presets = conversationService.getAutoDeletePresets();
  return ApiResponse.success(res, presets, 'Auto-delete presets retrieved successfully');
});

/**
 * PATCH /api/fc/conversations/:id/auto-delete – Update conversation-level auto-delete timer (default: 15 min after seen)
 */
const toggleAutoDelete = asyncHandler(async (req, res) => {
  validateAutoDeleteSettings(req.body || {});
  const { autoDelete, autoDeleteMinutes, autoDeleteMode } = req.body || {};
  const result = await conversationService.toggleAutoDelete(req.params.id, req.user.id, {
    autoDelete,
    autoDeleteMinutes: autoDeleteMinutes !== undefined ? Number(autoDeleteMinutes) : undefined,
    autoDeleteMode: autoDeleteMode ? String(autoDeleteMode).toUpperCase() : undefined,
  });
  return ApiResponse.success(
    res,
    result,
    result.autoDelete
      ? `Conversation auto-delete enabled (messages delete ${result.autoDeleteMinutes}m after seen)`
      : 'Conversation auto-delete disabled (chats will be saved)'
  );
});

/**
 * POST /api/fc/conversations/:id/seen – Mark all unread messages in conversation as SEEN
 */
const markConversationSeen = asyncHandler(async (req, res) => {
  const messageService = require('../message/message.service');
  const result = await messageService.markConversationAsSeen(req.params.id, req.user.id);
  return ApiResponse.success(res, result, 'Conversation marked as seen');
});

const updatePreferences = asyncHandler(async (req, res) => {
  const result = await conversationService.updateUserPreferences(req.params.id, req.user.id, req.body || {});
  return ApiResponse.success(res, result, 'Conversation preferences updated');
});

module.exports = {
  createOrGetDirectConversation,
  getUserConversations,
  getDirectMessageRequests,
  respondToDirectMessageRequest,
  getConversationById,
  getConversationHistory,
  getAutoDeletePresets,
  toggleAutoDelete,
  markConversationSeen,
  updatePreferences,
};
