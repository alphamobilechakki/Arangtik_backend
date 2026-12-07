const express = require('express');
const router = express.Router();
const { protect } = require('../../../middlewares/auth.middleware');
const conversationController = require('./conversation.controller');
const messageController = require('../message/message.controller');

// All conversation routes require authentication
router.use(protect);

// router.post('/', conversationController.createOrGetDirectConversation);
router.post('/direct', conversationController.createOrGetDirectConversation);
router.get('/auto-delete-presets', conversationController.getAutoDeletePresets);
router.get('/requests', conversationController.getDirectMessageRequests);
router.get('/', conversationController.getUserConversations);
router.post('/:id/request-response', conversationController.respondToDirectMessageRequest);
router.get('/:id', conversationController.getConversationById);
router.patch('/:id/auto-delete', conversationController.toggleAutoDelete);
router.patch('/:id/preferences', conversationController.updatePreferences);
router.post('/:id/seen', conversationController.markConversationSeen);

const { uploadVoice } = require('../../../middlewares/voiceUpload.middleware');
const { rateLimitMessages } = require('../../../middlewares/fcRateLimit.middleware');

// Nested message endpoints under conversation (with 40 msg/min rate limit)
router.post('/:id/messages', rateLimitMessages(40), messageController.sendMessage);
router.post('/:id/voice', rateLimitMessages(20), uploadVoice.single('audio'), messageController.sendVoiceMessage);
router.get('/:id/messages', messageController.getMessages);
router.get('/:id/history', conversationController.getConversationHistory);

module.exports = router;
