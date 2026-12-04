const { createQueue } = require('../core/base.queue');

const QUEUE_NAME = 'fc-voice-transcription';
const queue = createQueue(QUEUE_NAME, { attempts: 3 });

const enqueueVoiceTranscription = async (messageId, attempt = 1) => queue.add(
  'transcribe-voice-message',
  { messageId: messageId.toString() },
  { jobId: `fc-voice-${messageId}-${attempt}` }
);

module.exports = { QUEUE_NAME, queue, enqueueVoiceTranscription };
