const ApiError = require('../../../utils/apiError');
const mongoose = require('mongoose');

const validateDeleteMessagesForEveryone = (body = {}) => {
  const { messageIds } = body;
  if (
    !Array.isArray(messageIds) ||
    messageIds.length === 0 ||
    messageIds.length > 100 ||
    messageIds.some((id) => typeof id !== 'string' || !mongoose.isValidObjectId(id))
  ) {
    throw new ApiError(400, 'messageIds must contain between 1 and 100 valid message IDs');
  }
};

/**
 * Validate direct conversation creation payload
 */
const validateCreateConversation = (body) => {
  const { participantId } = body;
  if (!participantId || typeof participantId !== 'string') {
    throw new ApiError(400, 'participantId is required');
  }
};

/**
 * Validate sending a message
 */
const validateSendMessage = (body) => {
  const { content, type } = body;
  const messageType = type ? String(type).toUpperCase() : 'TEXT';

  if (messageType === 'TEXT') {
    if (!content || typeof content !== 'string' || !content.trim()) {
      throw new ApiError(400, 'Message content cannot be empty');
    }
    if (content.length > 5000) {
      throw new ApiError(400, 'Message cannot exceed 5000 characters');
    }
  }

  const validTypes = ['TEXT', 'VOICE', 'WALKIE_TALKIE'];
  if (!validTypes.includes(messageType)) {
    throw new ApiError(400, `Invalid message type: ${type}. Must be one of: ${validTypes.join(', ')}`);
  }
};

/**
 * Validate updating message status
 */
const validateUpdateStatus = (body) => {
  const { status } = body;
  const validStatuses = ['DELIVERED', 'SEEN', 'PLAYED'];
  if (!status || !validStatuses.includes(String(status).toUpperCase())) {
    throw new ApiError(400, `Invalid status. Must be one of: ${validStatuses.join(', ')}`);
  }
};

/**
 * Validate conversation auto-delete timer settings
 */
const validateAutoDeleteSettings = (body = {}) => {
  const { autoDelete, autoDeleteMinutes, autoDeleteMode } = body;

  if (autoDelete !== undefined && typeof autoDelete !== 'boolean') {
    throw new ApiError(400, 'autoDelete must be a boolean');
  }

  if (autoDeleteMode !== undefined) {
    const validModes = ['INHERIT', 'CUSTOM', 'OFF'];
    if (!validModes.includes(String(autoDeleteMode).toUpperCase())) {
      throw new ApiError(
        400,
        `autoDeleteMode must be one of: ${validModes.join(', ')}`
      );
    }
  }

  if (autoDeleteMinutes !== undefined) {
    const mins = Number(autoDeleteMinutes);
    if (!Number.isInteger(mins) || mins < 0 || mins > 43200) {
      throw new ApiError(
        400,
        'autoDeleteMinutes must be an integer between 0 (Off) and 43200 (30 days)'
      );
    }
  }
};

/**
 * Sanitize text against common injection / script injection
 */
const sanitizeMessageContent = (text) => {
  if (typeof text !== 'string') return '';
  return text
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .trim();
};

module.exports = {
  validateCreateConversation,
  validateSendMessage,
  validateUpdateStatus,
  validateDeleteMessagesForEveryone,
  validateAutoDeleteSettings,
  sanitizeMessageContent,
};
