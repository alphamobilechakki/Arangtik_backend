const express = require('express');
const router = express.Router();
const { protect } = require('../../../middlewares/auth.middleware');
const messageController = require('./message.controller');

// All message routes require authentication
router.use(protect);

// Status updates (DELIVERED, SEEN, PLAYED)
router.get('/voice-queue', messageController.getVoiceQueue);
router.post('/voice-queue/seen', messageController.markVoiceQueueSeen);
router.post('/delete-for-everyone', messageController.deleteMessagesForEveryone);
router.patch('/:id/status', messageController.updateStatus);
router.post('/:id/transcription/retry', messageController.retryTranscription);

module.exports = router;
