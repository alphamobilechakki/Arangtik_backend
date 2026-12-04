const fs = require('fs/promises');
const path = require('path');
const Message = require('./message.model');
const { VOICE_UPLOAD_DIR } = require('../../../middlewares/voiceUpload.middleware');
const { OPENAI_API_KEY } = require('../../../config/env.config');
const ApiError = require('../../../utils/apiError');

class VoiceTranscriptionService {
  async transcribeMessage(messageId) {
    if (!OPENAI_API_KEY) throw new Error('Voice transcription provider is not configured');
    const message = await Message.findById(messageId).select('type voiceUrl').lean();
    if (!message || message.type !== 'VOICE' || !message.voiceUrl) {
      throw new ApiError(404, 'Voice message not found');
    }

    const fileName = path.basename(new URL(message.voiceUrl).pathname);
    if (!fileName) throw new Error('Voice recording file is unavailable');
    const filePath = path.join(VOICE_UPLOAD_DIR, fileName);
    const audio = await fs.readFile(filePath);
    const form = new FormData();
    form.append('file', new Blob([audio]), fileName);
    form.append('model', 'gpt-4o-mini-transcribe');
    form.append('response_format', 'json');

    const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: form,
      signal: AbortSignal.timeout(120000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload.error?.message || `Transcription provider returned ${response.status}`);
    }
    if (!payload.text || typeof payload.text !== 'string') {
      throw new Error('Transcription provider returned no transcript');
    }
    return { text: payload.text.trim(), language: payload.language || '' };
  }
}

module.exports = new VoiceTranscriptionService();
