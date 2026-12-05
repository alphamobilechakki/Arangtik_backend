const Message = require('../../modules/frequentConnect/message/message.model');
const { createWorker } = require('../core/base.worker');
const { QUEUE_NAME } = require('./fcTranscription.queue');
const transcriptionService = require('../../modules/frequentConnect/message/transcription.service');

let worker;

const initFCTranscriptionWorker = () => {
  if (worker) return worker;
  worker = createWorker(QUEUE_NAME, async (job) => {
    const messageId = job.data.messageId;
    await Message.findByIdAndUpdate(messageId, {
      $set: { 'transcription.status': 'PROCESSING', 'transcription.error': '' },
    });

    try {
      const transcript = await transcriptionService.transcribeMessage(messageId);
      const updateFields = {
        'transcription.status': 'COMPLETED',
        'transcription.text': transcript.text,
        'transcription.error': '',
        'transcription.completedAt': new Date(),
      };
      if (transcript.language) {
        updateFields['transcription.language'] = transcript.language;
      }
      const message = await Message.findByIdAndUpdate(messageId, {
        $set: updateFields,
      }, { new: true }).select('conversationId transcription').lean();

      if (message) {
        try {
          const { getIO } = require('../../config/socket.config');
          getIO().of('/fc').to(`conversation:${message.conversationId}`).emit('voice-transcription-updated', {
            messageId,
            conversationId: message.conversationId,
            transcription: message.transcription,
          });
        } catch (_) {}
      }
      return transcript;
    } catch (err) {
      const isFinalAttempt = job.attemptsMade + 1 >= (job.opts.attempts || 1);
      await Message.findByIdAndUpdate(messageId, {
        $set: {
          'transcription.status': isFinalAttempt ? 'FAILED' : 'PENDING',
          'transcription.error': isFinalAttempt ? 'Transcription failed. Please try again later.' : '',
        },
      });
      if (isFinalAttempt) {
        const message = await Message.findById(messageId).select('conversationId transcription').lean();
        if (message) {
          try {
            const { getIO } = require('../../config/socket.config');
            getIO().of('/fc').to(`conversation:${message.conversationId}`).emit('voice-transcription-updated', {
              messageId,
              conversationId: message.conversationId,
              transcription: message.transcription,
            });
          } catch (_) {}
        }
      }
      throw err;
    }
  }, { concurrency: 3 });
  return worker;
};

module.exports = { initFCTranscriptionWorker };
