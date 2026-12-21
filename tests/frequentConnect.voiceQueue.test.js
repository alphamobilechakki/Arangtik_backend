const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const { JWT_SECRET, MONGODB_URI } = require('../src/config/env.config');
const User = require('../src/modules/auth/user.model');
const Conversation = require('../src/modules/frequentConnect/conversation/conversation.model');
const Message = require('../src/modules/frequentConnect/message/message.model');
const FCAuditLog = require('../src/modules/frequentConnect/audit/fcAuditLog.model');
const messageService = require('../src/modules/frequentConnect/message/message.service');

describe('Frequent Connect voice queue API', () => {
  let sender;
  let recipient;
  let otherUser;
  let conversation;
  let queueIds;
  let seenId;
  let playedId;
  let otherRecipientId;
  let expiredId;

  const auth = (user) => ({
    Authorization: `Bearer ${jwt.sign({ id: user._id.toString(), phone: user.phone, role: 'user' }, JWT_SECRET)}`,
  });

  before(async () => {
    await mongoose.connect(MONGODB_URI, { dbName: 'arangtik' });
    const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    [sender, recipient, otherUser] = await User.create([
      { name: `Queue Sender ${suffix}`, phone: `91${suffix.slice(-9)}1` },
      { name: `Queue Recipient ${suffix}`, phone: `91${suffix.slice(-9)}2` },
      { name: `Queue Other ${suffix}`, phone: `91${suffix.slice(-9)}3` },
    ]);
    conversation = await Conversation.create({
      type: 'DIRECT',
      participants: [sender._id, recipient._id],
    });

    const baseDate = new Date(Date.now() - 60_000);
    const queueMessages = await Message.create([
      {
        conversationId: conversation._id,
        senderId: sender._id,
        type: 'VOICE',
        voiceUrl: '/uploads/voice/queue-first.m4a',
        createdAt: baseDate,
        recipientStatuses: [{ userId: recipient._id, status: 'SENT', seenAt: null, playedAt: null }],
      },
      {
        conversationId: conversation._id,
        senderId: sender._id,
        type: 'VOICE',
        voiceUrl: '/uploads/voice/queue-second.m4a',
        createdAt: new Date(baseDate.getTime() + 1000),
        recipientStatuses: [{ userId: recipient._id, status: 'DELIVERED', seenAt: null, playedAt: null }],
      },
    ]);
    queueIds = queueMessages.map((message) => message._id.toString());

    const [seenMessage, playedMessage, otherRecipientMessage, expiredMessage] = await Message.create([
      {
        conversationId: conversation._id,
        senderId: sender._id,
        type: 'VOICE',
        voiceUrl: '/uploads/voice/already-seen.m4a',
        recipientStatuses: [{ userId: recipient._id, status: 'SEEN', seenAt: new Date(), playedAt: null }],
      },
      {
        conversationId: conversation._id,
        senderId: sender._id,
        type: 'VOICE',
        voiceUrl: '/uploads/voice/already-played.m4a',
        recipientStatuses: [{ userId: recipient._id, status: 'PLAYED', seenAt: new Date(), playedAt: new Date() }],
      },
      {
        conversationId: conversation._id,
        senderId: sender._id,
        type: 'VOICE',
        voiceUrl: '/uploads/voice/other-recipient.m4a',
        recipientStatuses: [{ userId: otherUser._id, status: 'SENT', seenAt: null, playedAt: null }],
      },
      {
        conversationId: conversation._id,
        senderId: sender._id,
        type: 'VOICE',
        voiceUrl: '/uploads/voice/expired.m4a',
        expiresAt: new Date(Date.now() - 1000),
        recipientStatuses: [{ userId: recipient._id, status: 'SENT', seenAt: null, playedAt: null }],
      },
    ]);
    [seenId, playedId, otherRecipientId, expiredId] = [seenMessage, playedMessage, otherRecipientMessage, expiredMessage]
      .map((message) => message._id.toString());
  });

  after(async () => {
    if (conversation) {
      await Message.deleteMany({ conversationId: conversation._id });
      await Conversation.deleteOne({ _id: conversation._id });
    }
    if (sender) {
      await FCAuditLog.deleteMany({ actorId: sender._id, action: 'MESSAGE_DELETED_FOR_EVERYONE' });
    }
    const userIds = [sender, recipient, otherUser].filter(Boolean).map((user) => user._id);
    if (userIds.length) await User.deleteMany({ _id: { $in: userIds } });
    await require('../src/queues/core/base.queue').closeAllQueues();
    await mongoose.disconnect();
  });

  it('returns only the caller’s unseen and unplayed voice notes in FIFO order with sender username', async () => {
    const response = await request(app)
      .get('/api/fc/messages/voice-queue')
      .set(auth(recipient));

    assert.equal(response.status, 200);
    assert.equal(response.body.data.count, 2);
    assert.deepEqual(response.body.data.messages.map((message) => message._id), queueIds);
    assert.equal(response.body.data.messages[0].senderId.username, sender.name);
    assert.equal(response.body.data.messages[0].voiceUrl, '/uploads/voice/queue-first.m4a');
    const returnedIds = response.body.data.messages.map((message) => message._id);
    assert.equal(returnedIds.includes(seenId), false);
    assert.equal(returnedIds.includes(playedId), false);
    assert.equal(returnedIds.includes(otherRecipientId), false);
    assert.equal(returnedIds.includes(expiredId), false);
  });

  it('marks only the caller’s submitted voice notes seen and rejects invalid or unauthorized IDs', async () => {
    const response = await request(app)
      .post('/api/fc/messages/voice-queue/seen')
      .set(auth(recipient))
      .send({ messageIds: queueIds });

    assert.equal(response.status, 200);
    assert.equal(response.body.data.updatedCount, 2);
    const updated = await Message.find({ _id: { $in: queueIds } }).lean();
    assert.ok(updated.every((message) => {
      const status = message.recipientStatuses.find((entry) => entry.userId.toString() === recipient._id.toString());
      return status.status === 'SEEN' && status.seenAt;
    }));

    const unauthorized = await request(app)
      .post('/api/fc/messages/voice-queue/seen')
      .set(auth(recipient))
      .send({ messageIds: [otherRecipientId] });
    assert.equal(unauthorized.status, 403);

    const invalid = await request(app)
      .post('/api/fc/messages/voice-queue/seen')
      .set(auth(recipient))
      .send({ messageIds: ['not-an-object-id'] });
    assert.equal(invalid.status, 400);
  });

  it('repeats opted-in voice alerts, records successful sends, and stops after seen', async () => {
    const repeatMessage = await Message.create({
      conversationId: conversation._id,
      senderId: sender._id,
      type: 'VOICE',
      voiceUrl: '/uploads/voice/repeating.m4a',
      recipientStatuses: [{ userId: recipient._id, status: 'SENT', seenAt: null }],
    });
    const queue = require('../src/queues/notification/notification.queue');
    const notificationService = require('../src/modules/notification/notification.service');
    const originalEnqueue = queue.enqueueVoiceRepeatJob;
    const originalSend = notificationService.sendToUser;
    const scheduled = [];
    try {
      queue.enqueueVoiceRepeatJob = async (payload, options) => {
        scheduled.push({ payload, options });
        return { id: options.jobId };
      };

      const defaultConversation = await request(app)
        .get(`/api/fc/conversations/${conversation._id}`)
        .set(auth(recipient));
      assert.equal(defaultConversation.status, 200);
      assert.equal(defaultConversation.body.data.repeatVoiceNotifications, false);

      const preference = await request(app)
        .patch(`/api/fc/conversations/${conversation._id}/preferences`)
        .set(auth(recipient))
        .send({ repeatVoiceNotifications: true, voiceNotificationRepeatMinutes: 10 });
      assert.equal(preference.status, 200);
      assert.equal(preference.body.data.repeatVoiceNotifications, true);
      assert.equal(preference.body.data.voiceNotificationRepeatMinutes, 10);
      assert.equal(scheduled.length, 1);
      assert.equal(scheduled[0].payload.messageId, repeatMessage._id.toString());
      assert.equal(scheduled[0].payload.sequence, 1);
      assert.equal(scheduled[0].options.delay, 10 * 60 * 1000);

      notificationService.sendToUser = async () => ({ success: true, sentCount: 1 });
      const sent = await messageService.sendVoiceRepeatNotification({
        messageId: repeatMessage._id.toString(), userId: recipient._id.toString(), sequence: 1,
      });
      assert.deepEqual(sent, { sent: true, count: 1 });
      const recorded = await Message.findById(repeatMessage._id).lean();
      assert.equal(recorded.recipientStatuses[0].voiceNotificationRepeatCount, 1);
      assert.ok(recorded.recipientStatuses[0].voiceNotificationRepeatSentAt);
      assert.equal(scheduled.at(-1).payload.sequence, 2);

      await messageService.updateMessageStatus(repeatMessage._id, recipient._id, 'SEEN');
      const stopped = await messageService.sendVoiceRepeatNotification({
        messageId: repeatMessage._id.toString(), userId: recipient._id.toString(), sequence: 2,
      });
      assert.equal(stopped.skipped, true);
      const afterSeen = await Message.findById(repeatMessage._id).lean();
      assert.equal(afterSeen.recipientStatuses[0].voiceNotificationRepeatCount, 1);
    } finally {
      queue.enqueueVoiceRepeatJob = originalEnqueue;
      notificationService.sendToUser = originalSend;
      await Message.deleteOne({ _id: repeatMessage._id });
      await Conversation.updateOne({ _id: conversation._id }, { $pull: { userPreferences: { userId: recipient._id } } });
    }
  });

  it('deletes selected sender-owned messages for everyone and preserves tombstones', async () => {
    const filename = `voice-queue-delete-${Date.now()}.m4a`;
    const voiceDir = path.resolve(process.cwd(), 'uploads/voice');
    fs.mkdirSync(voiceDir, { recursive: true });
    const voicePath = path.join(voiceDir, filename);
    fs.writeFileSync(voicePath, 'test audio bytes');

    const [voiceMessage, textMessage, otherSenderMessage, expiredMessage] = await Message.create([
      {
        conversationId: conversation._id,
        senderId: sender._id,
        type: 'VOICE',
        content: 'voice caption',
        voiceUrl: `/uploads/voice/${filename}`,
        voiceDuration: 4,
        transcription: { status: 'COMPLETED', text: 'private transcript' },
        recipientStatuses: [{ userId: recipient._id, status: 'SENT' }],
      },
      {
        conversationId: conversation._id,
        senderId: sender._id,
        type: 'TEXT',
        content: 'A text message',
        recipientStatuses: [{ userId: recipient._id, status: 'SENT' }],
      },
      {
        conversationId: conversation._id,
        senderId: otherUser._id,
        type: 'VOICE',
        voiceUrl: '/uploads/voice/other-sender.m4a',
        recipientStatuses: [{ userId: recipient._id, status: 'SENT' }],
      },
      {
        conversationId: conversation._id,
        senderId: sender._id,
        type: 'TEXT',
        content: 'Expired message',
        expiresAt: new Date(Date.now() - 1000),
        recipientStatuses: [{ userId: recipient._id, status: 'SEEN', seenAt: new Date() }],
      },
    ]);

    try {
      const response = await request(app)
        .post('/api/fc/messages/delete-for-everyone')
        .set(auth(sender))
        .send({ messageIds: [voiceMessage._id.toString(), textMessage._id.toString(), otherSenderMessage._id.toString(), expiredMessage._id.toString()] });

      assert.equal(response.status, 200);
      assert.equal(response.body.data.updatedCount, 2);
      assert.deepEqual(response.body.data.results.map((result) => result.status), [
        'DELETED',
        'DELETED',
        'NOT_FOUND_OR_NOT_AUTHORIZED',
        'AUTO_DELETE_ELAPSED',
      ]);
      assert.equal(fs.existsSync(voicePath), false);

      const tombstone = await Message.findById(voiceMessage._id).lean();
      assert.equal(tombstone.deletedForEveryone, true);
      assert.equal(tombstone.content, 'This message was deleted.');
      assert.equal(tombstone.voiceUrl, '');
      assert.equal(tombstone.voiceDuration, 0);
      assert.equal(tombstone.transcription.text, '');

      const history = await request(app)
        .get(`/api/fc/conversations/${conversation._id}/messages`)
        .set(auth(recipient));
      assert.equal(history.status, 200);
      const visibleTombstone = history.body.data.messages.find((message) => message._id === voiceMessage._id.toString());
      assert.equal(visibleTombstone.deletedForEveryone, true);
      assert.equal(visibleTombstone.content, 'This message was deleted.');

      const queue = await request(app).get('/api/fc/messages/voice-queue').set(auth(recipient));
      assert.equal(queue.status, 200);
      assert.equal(queue.body.data.messages.some((message) => message._id === voiceMessage._id.toString()), false);
    } finally {
      if (fs.existsSync(voicePath)) fs.unlinkSync(voicePath);
    }
  });
});
