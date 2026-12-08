require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
if (!process.env.OPENAI_API_KEY) {
  process.env.OPENAI_API_KEY = 'test-openai-key';
}

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const app = require('../src/app');
const connectDB = require('../src/config/db.config');
const { JWT_SECRET } = require('../src/config/env.config');
const User = require('../src/modules/auth/user.model');
const NotificationPreference = require('../src/modules/notification/notificationPreference.model');
const Conversation = require('../src/modules/frequentConnect/conversation/conversation.model');
const Message = require('../src/modules/frequentConnect/message/message.model');
const transcriptionService = require('../src/modules/frequentConnect/message/transcription.service');
const { toIsoLanguageCode } = require('../src/modules/frequentConnect/message/transcription.service');
const { VOICE_UPLOAD_DIR } = require('../src/middlewares/voiceUpload.middleware');
const { closeQueuesAndWorkers } = require('../src/queues');

test('FC Voice Transcription Language — User.preferredLanguage integration', async (t) => {
  await connectDB();

  const uniqueSuffix = String(Date.now()).slice(-6);
  const userHi = await User.create({
    phone: `919011${uniqueSuffix}`,
    name: 'Hindi Speaker',
    preferredLanguage: 'hi',
  });
  const userDefault = await User.create({
    phone: `919012${uniqueSuffix}`,
    name: 'Default Speaker',
  });

  const tokenHi = jwt.sign(
    { id: userHi._id.toString(), phone: userHi.phone, role: 'user' },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  const tokenDefault = jwt.sign(
    { id: userDefault._id.toString(), phone: userDefault.phone, role: 'user' },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

  const conversation = await Conversation.create({
    type: 'DIRECT',
    participants: [userHi._id, userDefault._id],
  });

  const createdFiles = [];
  let hasFailure = false;
  let hiVoiceMsgId = null;

  const step = async (name, fn) => {
    await t.test(name, async () => {
      try {
        await fn();
      } catch (err) {
        hasFailure = true;
        throw err;
      }
    });
  };

  t.after(async () => {
    for (const filePath of createdFiles) {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }
    await Message.deleteMany({ conversationId: conversation._id });
    await Conversation.deleteOne({ _id: conversation._id });
    await NotificationPreference.deleteMany({ userId: { $in: [userHi._id, userDefault._id] } });
    await User.deleteMany({ _id: { $in: [userHi._id, userDefault._id] } });
    await closeQueuesAndWorkers();
    await mongoose.disconnect();
    setTimeout(() => process.exit(hasFailure ? 1 : 0), 300);
  });

  await step('1. toIsoLanguageCode normalizes ISO codes, locales, and legacy names', async () => {
    assert.equal(toIsoLanguageCode('hi'), 'hi');
    assert.equal(toIsoLanguageCode('en-IN'), 'en');
    assert.equal(toIsoLanguageCode('hi_IN'), 'hi');
    assert.equal(toIsoLanguageCode('English'), 'en');
    assert.equal(toIsoLanguageCode('Hindi'), 'hi');
    assert.equal(toIsoLanguageCode('  fr  '), 'fr');
    assert.equal(toIsoLanguageCode(''), null);
    assert.equal(toIsoLanguageCode(null), null);
  });

  await step('2. FCMessage schema defaults transcription.language to "en"', async () => {
    const textMsg = await Message.create({
      conversationId: conversation._id,
      senderId: userHi._id,
      type: 'TEXT',
      content: 'Hello',
    });
    assert.equal(textMsg.transcription.language, 'en');
  });

  await step('3. POST /api/fc/conversations/:id/voice stores sender preferredLanguage ("hi")', async () => {
    const res = await request(app)
      .post(`/api/fc/conversations/${conversation._id}/voice`)
      .set('Authorization', `Bearer ${tokenHi}`)
      .field('duration', '3.5')
      .attach('audio', Buffer.from('fake-audio-hi'), 'voice-hi.m4a');

    assert.equal(res.status, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.transcription.language, 'hi');

    hiVoiceMsgId = res.body.data._id;
    const saved = await Message.findById(hiVoiceMsgId).lean();
    assert.equal(saved.transcription.language, 'hi');

    const fileName = path.basename(new URL(saved.voiceUrl).pathname);
    createdFiles.push(path.join(VOICE_UPLOAD_DIR, fileName));
  });

  await step('4. POST /api/fc/conversations/:id/voice defaults to "en" when sender has default preferredLanguage', async () => {
    const res = await request(app)
      .post(`/api/fc/conversations/${conversation._id}/voice`)
      .set('Authorization', `Bearer ${tokenDefault}`)
      .field('duration', '2.0')
      .attach('audio', Buffer.from('fake-audio-en'), 'voice-en.m4a');

    assert.equal(res.status, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.transcription.language, 'en');

    const saved = await Message.findById(res.body.data._id).lean();
    assert.equal(saved.transcription.language, 'en');

    const fileName = path.basename(new URL(saved.voiceUrl).pathname);
    createdFiles.push(path.join(VOICE_UPLOAD_DIR, fileName));
  });

  await step('5. transcriptionService.transcribeMessage passes sender preferredLanguage to OpenAI and preserves it', async () => {
    const originalFetch = global.fetch;
    let capturedForm = null;

    global.fetch = async (_url, options) => {
      capturedForm = options.body;
      return {
        ok: true,
        status: 200,
        json: async () => ({ text: 'नमस्ते दुनिया' }),
      };
    };

    try {
      const result = await transcriptionService.transcribeMessage(hiVoiceMsgId);
      assert.equal(result.text, 'नमस्ते दुनिया');
      assert.equal(result.language, 'hi');
      assert.equal(capturedForm.get('language'), 'hi');
      assert.ok(capturedForm.get('prompt').includes('देवनागरी'));

      // Also verify locale tag normalization (e.g. 'en-IN' -> OpenAI hint 'en', preserved 'en-IN', no Hindi prompt)
      await User.findByIdAndUpdate(userHi._id, { preferredLanguage: 'en-IN' });
      const resultLocale = await transcriptionService.transcribeMessage(hiVoiceMsgId);
      assert.equal(capturedForm.get('language'), 'en');
      assert.equal(capturedForm.get('prompt'), null);
      assert.equal(resultLocale.language, 'en-IN');

      // Restore 'hi' for next step
      await User.findByIdAndUpdate(userHi._id, { preferredLanguage: 'hi' });
    } finally {
      global.fetch = originalFetch;
    }
  });

  await step('6. retryVoiceTranscription preserves sender preferredLanguage instead of clearing to ""', async () => {
    await Message.findByIdAndUpdate(hiVoiceMsgId, {
      $set: { 'transcription.status': 'FAILED', 'transcription.language': '' },
    });

    const messageService = require('../src/modules/frequentConnect/message/message.service');
    try {
      await messageService.retryVoiceTranscription(hiVoiceMsgId, userDefault._id);
    } catch (err) {
      // Redis may be offline in local test env, which sets status to FAILED with 503
      assert.equal(err.statusCode, 503);
    }

    const updated = await Message.findById(hiVoiceMsgId).lean();
    assert.equal(updated.transcription.language, 'hi');
  });

  await step('7. fcTranscription.worker persists transcript.text & User.preferredLanguage on completion and preserves language on failure', async () => {
    // Capture the processor registered by initFCTranscriptionWorker without needing a live Redis server
    const baseWorkerPath = require.resolve('../src/queues/core/base.worker');
    const fcWorkerPath = require.resolve('../src/queues/fcTranscription/fcTranscription.worker');
    const originalBaseWorker = require.cache[baseWorkerPath];
    delete require.cache[fcWorkerPath];

    let capturedProcessor = null;
    require.cache[baseWorkerPath] = {
      id: baseWorkerPath,
      filename: baseWorkerPath,
      loaded: true,
      exports: {
        createWorker: (_name, processor) => {
          capturedProcessor = processor;
          return { close: async () => {} };
        },
        getActiveWorkers: () => new Map(),
        closeAllWorkers: async () => {},
      },
    };

    const { initFCTranscriptionWorker } = require('../src/queues/fcTranscription/fcTranscription.worker');
    initFCTranscriptionWorker();
    assert.equal(typeof capturedProcessor, 'function');

    // Restore module cache
    if (originalBaseWorker) {
      require.cache[baseWorkerPath] = originalBaseWorker;
    } else {
      delete require.cache[baseWorkerPath];
    }
    delete require.cache[fcWorkerPath];

    // 7a. Success path: OpenAI omits language in JSON, worker saves sender's preferredLanguage ('hi')
    const originalFetch = global.fetch;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ text: 'वर्कर टेस्ट ट्रांसक्रिप्ट' }),
    });

    try {
      await Message.findByIdAndUpdate(hiVoiceMsgId, {
        $set: { 'transcription.status': 'PENDING', 'transcription.text': '', 'transcription.language': 'hi' },
      });

      const result = await capturedProcessor({
        data: { messageId: hiVoiceMsgId.toString() },
        attemptsMade: 0,
        opts: { attempts: 3 },
      });

      assert.equal(result.text, 'वर्कर टेस्ट ट्रांसक्रिप्ट');
      assert.equal(result.language, 'hi');

      const completedMsg = await Message.findById(hiVoiceMsgId).lean();
      assert.equal(completedMsg.transcription.status, 'COMPLETED');
      assert.equal(completedMsg.transcription.text, 'वर्कर टेस्ट ट्रांसक्रिप्ट');
      assert.equal(completedMsg.transcription.language, 'hi');
      assert.ok(completedMsg.transcription.completedAt);

      // 7b. Final failure path: status becomes FAILED, preferredLanguage ('hi') is preserved
      global.fetch = async () => ({
        ok: false,
        status: 500,
        json: async () => ({ error: { message: 'Upstream error' } }),
      });

      await assert.rejects(
        () =>
          capturedProcessor({
            data: { messageId: hiVoiceMsgId.toString() },
            attemptsMade: 2,
            opts: { attempts: 3 },
          }),
        /Upstream error/
      );

      const failedMsg = await Message.findById(hiVoiceMsgId).lean();
      assert.equal(failedMsg.transcription.status, 'FAILED');
      assert.equal(failedMsg.transcription.language, 'hi');
    } finally {
      global.fetch = originalFetch;
    }
  });

  await step('8. NotificationPreference.preferredLanguage ("hi") is used when User.preferredLanguage is default ("en")', async () => {
    await User.findByIdAndUpdate(userHi._id, { preferredLanguage: 'en' });
    await NotificationPreference.findOneAndUpdate(
      { userId: userHi._id },
      { $set: { preferredLanguage: 'hi' } },
      { upsert: true, new: true }
    );

    const originalFetch = global.fetch;
    let capturedForm = null;
    global.fetch = async (_url, options) => {
      capturedForm = options.body;
      return {
        ok: true,
        status: 200,
        json: async () => ({ text: 'नमस्ते' }),
      };
    };

    try {
      const result = await transcriptionService.transcribeMessage(hiVoiceMsgId);
      assert.equal(capturedForm.get('language'), 'hi');
      assert.ok(capturedForm.get('prompt').includes('देवनागरी'));
      assert.equal(result.language, 'hi');
    } finally {
      global.fetch = originalFetch;
      await User.findByIdAndUpdate(userHi._id, { preferredLanguage: 'hi' });
    }
  });
});
