const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const { JWT_SECRET, MONGODB_URI } = require('../src/config/env.config');
const User = require('../src/modules/auth/user.model');
const Conversation = require('../src/modules/frequentConnect/conversation/conversation.model');
const Message = require('../src/modules/frequentConnect/message/message.model');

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
});
