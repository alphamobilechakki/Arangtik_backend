const fs = require('fs/promises');
const path = require('path');
const Message = require('./message.model');
const User = require('../../auth/user.model');
const NotificationPreference = require('../../notification/notificationPreference.model');
const { VOICE_UPLOAD_DIR } = require('../../../middlewares/voiceUpload.middleware');
const { OPENAI_API_KEY } = require('../../../config/env.config');
const ApiError = require('../../../utils/apiError');

const LANGUAGE_NAME_TO_ISO = {
  english: 'en',
  hindi: 'hi',
  gujarati: 'gu',
  marathi: 'mr',
  tamil: 'ta',
  telugu: 'te',
  kannada: 'kn',
  malayalam: 'ml',
  bengali: 'bn',
  punjabi: 'pa',
  urdu: 'ur',
  french: 'fr',
  spanish: 'es',
  german: 'de',
  arabic: 'ar',
};

// Script-anchoring prompts prevent models like gpt-4o-mini-transcribe from drifting
// between mutually intelligible spoken languages (e.g. Hindi -> Urdu/Punjabi scripts).
const LANGUAGE_TRANSCRIPTION_PROMPTS = {
  hi: 'यह हिंदी भाषा की बातचीत है। कृपया केवल देवनागरी लिपि में लिखें।',
};

const getTranscriptionPrompt = (isoLanguage) =>
  (isoLanguage && LANGUAGE_TRANSCRIPTION_PROMPTS[isoLanguage]) || null;

/**
 * Convert stored language value (e.g. 'en', 'en-IN', 'English') to a 2-letter ISO-639-1 hint
 * for OpenAI audio transcriptions, or null if not a valid ISO-639-1 code.
 */
const toIsoLanguageCode = (rawLanguage) => {
  if (!rawLanguage || typeof rawLanguage !== 'string') return null;
  const trimmed = rawLanguage.trim().toLowerCase();
  if (!trimmed) return null;
  if (LANGUAGE_NAME_TO_ISO[trimmed]) return LANGUAGE_NAME_TO_ISO[trimmed];

  const primaryTag = trimmed.split(/[-_]/)[0];
  return /^[a-z]{2}$/.test(primaryTag) ? primaryTag : null;
};

const resolveUserPreferredLanguage = async (userId, fallback = 'en') => {
  if (!userId) return fallback;
  const sender = await User.findById(userId).select('preferredLanguage').lean();
  const userLang = sender?.preferredLanguage?.trim();
  if (userLang && userLang.toLowerCase() !== 'en') {
    return userLang;
  }

  // Fallback to NotificationPreference if User.preferredLanguage is still the default 'en'
  const notifPref = await NotificationPreference.findOne({ userId })
    .select('preferredLanguage')
    .lean();
  const notifLang = notifPref?.preferredLanguage?.trim();
  if (notifLang && notifLang.toLowerCase() !== 'en') {
    return notifLang;
  }

  return userLang || fallback;
};

class VoiceTranscriptionService {
  async transcribeMessage(messageId) {
    if (!OPENAI_API_KEY) throw new Error('Voice transcription provider is not configured');
    const message = await Message.findById(messageId)
      .select('type voiceUrl senderId transcription.language')
      .lean();
    if (!message || message.type !== 'VOICE' || !message.voiceUrl) {
      throw new ApiError(404, 'Voice message not found');
    }

    const messageLang = message.transcription?.language?.trim() || 'en';
    const resolvedLanguage = await resolveUserPreferredLanguage(message.senderId, messageLang);
    const isoLanguage = toIsoLanguageCode(resolvedLanguage);
    const prompt = getTranscriptionPrompt(isoLanguage);

    const fileName = path.basename(new URL(message.voiceUrl).pathname);
    if (!fileName) throw new Error('Voice recording file is unavailable');
    const filePath = path.join(VOICE_UPLOAD_DIR, fileName);
    const audio = await fs.readFile(filePath);
    const form = new FormData();
    form.append('file', new Blob([audio]), fileName);
    form.append('model', 'gpt-4o-mini-transcribe');
    form.append('response_format', 'json');
    if (isoLanguage) {
      form.append('language', isoLanguage);
    }
    if (prompt) {
      form.append('prompt', prompt);
    }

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
    return {
      text: payload.text.trim(),
      language: (typeof payload.language === 'string' && payload.language.trim()) || resolvedLanguage,
    };
  }
}

module.exports = new VoiceTranscriptionService();
module.exports.toIsoLanguageCode = toIsoLanguageCode;
module.exports.getTranscriptionPrompt = getTranscriptionPrompt;
module.exports.resolveUserPreferredLanguage = resolveUserPreferredLanguage;
