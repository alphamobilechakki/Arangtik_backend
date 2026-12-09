const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

test('Tini Tini VOICE message FCM payload includes APNs background wake + voiceUrl in data', async () => {
  let capturedMulticastMessage = null;

  // Stub firebase.config before requiring notification.service
  const firebaseConfigPath = require.resolve('../src/config/firebase.config');
  require.cache[firebaseConfigPath] = {
    id: firebaseConfigPath,
    filename: firebaseConfigPath,
    loaded: true,
    exports: {
      isFirebaseReady: () => true,
      getMessaging: () => ({
        sendEachForMulticast: async (msg) => {
          capturedMulticastMessage = msg;
          return { successCount: 1, failureCount: 0, responses: [{ success: true }] };
        },
      }),
    },
  };

  // Ensure FCM_DEV_MODE is false
  const envConfigPath = require.resolve('../src/config/env.config');
  const realEnv = require(envConfigPath);
  require.cache[envConfigPath] = {
    id: envConfigPath,
    filename: envConfigPath,
    loaded: true,
    exports: { ...realEnv, FCM_DEV_MODE: false },
  };

  const DeviceToken = require('../src/modules/notification/deviceToken.model');
  const Notification = require('../src/modules/notification/notification.model');
  const origTokenFind = DeviceToken.find;
  const origNotifCreate = Notification.create;

  DeviceToken.find = () => ({
    sort: () => ({
      select: async () => [{ token: 'test_fcm_token_ios_123', platform: 'IOS', createdAt: new Date() }],
    }),
  });
  Notification.create = async (doc) => ({
    _id: new mongoose.Types.ObjectId(),
    ...doc,
    save: async () => {},
  });

  // Stub socket.config & frequentConnect.socket so messageService.sendMessage triggers offline FCM
  const socketConfigPath = require.resolve('../src/config/socket.config');
  require.cache[socketConfigPath] = {
    id: socketConfigPath,
    filename: socketConfigPath,
    loaded: true,
    exports: {
      getIO: () => ({
        of: () => ({
          to: () => ({ emit: () => {} }),
        }),
      }),
    },
  };

  const fcSocketPath = require.resolve('../src/modules/frequentConnect/frequentConnect.socket');
  require.cache[fcSocketPath] = {
    id: fcSocketPath,
    filename: fcSocketPath,
    loaded: true,
    exports: {
      isUserOnline: () => false,
    },
  };

  // Stub Conversation, Message, User, NotificationPreference models for fast isolated verification
  const Conversation = require('../src/modules/frequentConnect/conversation/conversation.model');
  const Message = require('../src/modules/frequentConnect/message/message.model');
  const User = require('../src/modules/auth/user.model');
  const NotificationPreference = require('../src/modules/notification/notificationPreference.model');
  const origConvFindById = Conversation.findById;
  const origConvFindOneAndUpdate = Conversation.findOneAndUpdate;
  const origMsgCreate = Message.create;
  const origMsgFindById = Message.findById;
  const origMsgFindByIdAndUpdate = Message.findByIdAndUpdate;
  const origUserFindById = User.findById;
  const origNotifPrefFindOne = NotificationPreference.findOne;

  // Stub transcription queue to avoid Redis connection delay
  const fcQueuePath = require.resolve('../src/queues/fcTranscription/fcTranscription.queue');
  require.cache[fcQueuePath] = {
    id: fcQueuePath,
    filename: fcQueuePath,
    loaded: true,
    exports: { enqueueVoiceTranscription: async () => {} },
  };

  User.findById = () => ({
    select: () => ({ lean: async () => ({ preferredLanguage: 'en' }) }),
  });
  NotificationPreference.findOne = () => ({
    select: () => ({ lean: async () => null }),
  });

  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  const clusterId = new mongoose.Types.ObjectId();
  const messageId = new mongoose.Types.ObjectId();

  const mockConvDoc = {
    _id: conversationId,
    participants: [senderId, recipientId],
    clusterId: { _id: clusterId, name: 'Family Group' },
    userPreferences: [],
    autoDelete: false,
    autoDeleteMode: 'OFF',
  };
  const convQuery = {
    populate: () => convQuery,
    lean: async () => mockConvDoc,
    then: (resolve, reject) => Promise.resolve(mockConvDoc).then(resolve, reject),
  };
  Conversation.findById = () => convQuery;
  Conversation.findOneAndUpdate = async () => ({});

  const createdMsg = {
    _id: messageId,
    conversationId,
    senderId,
    type: 'VOICE',
    content: '',
    voiceUrl: 'https://api.arangtik.com/uploads/voice/voice_note.m4a',
    voiceDuration: 5,
    transcription: { status: 'PENDING', attempt: 1, language: 'en' },
  };
  Message.create = async () => createdMsg;
  Message.findByIdAndUpdate = async () => createdMsg;
  Message.findById = () => ({
    populate: () => ({
      lean: async () => ({
        ...createdMsg,
        senderId: { _id: senderId, name: 'Aarav', phone: '919999999999', profileImage: '' },
      }),
    }),
  });

  // Clear cached notification & message services so they pick up stubs
  delete require.cache[require.resolve('../src/modules/notification/notification.service')];
  delete require.cache[require.resolve('../src/modules/frequentConnect/message/message.service')];
  const messageService = require('../src/modules/frequentConnect/message/message.service');

  try {
    await messageService.sendMessage(conversationId, senderId, {
      type: 'VOICE',
      voiceUrl: 'https://api.arangtik.com/uploads/voice/voice_note.m4a',
      voiceDuration: 5,
    });

    // Allow microtask/promise chain for notificationService.sendToUser to complete
    await new Promise((r) => setTimeout(r, 50));

    assert.ok(capturedMulticastMessage, 'Expected FCM sendEachForMulticast to be called');
    assert.deepEqual(capturedMulticastMessage.tokens, ['test_fcm_token_ios_123']);
    assert.equal(capturedMulticastMessage.notification.title, 'Aarav in Family Group');
    assert.equal(capturedMulticastMessage.notification.body, 'Sent a voice note');

    // Verify all 3 required APNs & data fields
    assert.equal(capturedMulticastMessage.apns.headers['apns-priority'], '10');
    assert.equal(capturedMulticastMessage.apns.payload.aps['content-available'], 1);
    assert.equal(capturedMulticastMessage.apns.payload.aps['mutable-content'], 1);
    assert.equal(capturedMulticastMessage.apns.payload.aps.sound, 'tini_incoming.wav');

    const data = capturedMulticastMessage.data;
    assert.equal(data.type, 'VOICE');
    assert.equal(data.messageId, messageId.toString());
    assert.equal(data.conversationId, conversationId.toString());
    assert.equal(data.clusterId, clusterId.toString());
    assert.equal(data.voiceUrl, 'https://api.arangtik.com/uploads/voice/voice_note.m4a');
    assert.equal(data.senderName, 'Aarav');
    assert.equal(data.senderId, senderId.toString());
    for (const [k, v] of Object.entries(data)) {
      assert.equal(typeof v, 'string', `Expected data.${k} to be a string`);
    }
  } finally {
    DeviceToken.find = origTokenFind;
    Notification.create = origNotifCreate;
    Conversation.findById = origConvFindById;
    Conversation.findOneAndUpdate = origConvFindOneAndUpdate;
    Message.create = origMsgCreate;
    Message.findById = origMsgFindById;
    Message.findByIdAndUpdate = origMsgFindByIdAndUpdate;
    User.findById = origUserFindById;
    NotificationPreference.findOne = origNotifPrefFindOne;
  }
});
