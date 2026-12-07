const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const app = require('../src/app');
const { JWT_SECRET, MONGODB_URI } = require('../src/config/env.config');
const User = require('../src/modules/auth/user.model');
const Cluster = require('../src/modules/frequentConnect/cluster/cluster.model');
const Conversation = require('../src/modules/frequentConnect/conversation/conversation.model');
const Message = require('../src/modules/frequentConnect/message/message.model');
const Notification = require('../src/modules/notification/notification.model');

describe('Frequent Connect group and direct-message requests', () => {
  let owner;
  let groupInvitee;
  let groupDecliner;
  let directRecipient;
  let voiceRecipient;
  let tokens = {};
  let clusterId;
  const conversationIds = [];

  const auth = (user) => ({ Authorization: `Bearer ${tokens[user._id.toString()]}` });
  const makeToken = (user) => jwt.sign(
    { id: user._id.toString(), phone: user.phone, role: 'user' },
    JWT_SECRET,
    { expiresIn: '1d' }
  );

  before(async () => {
    await mongoose.connect(MONGODB_URI, { dbName: 'arangtik' });
    const suffix = Date.now().toString().slice(-8);
    const users = await User.create([
      { name: `Request Owner ${suffix}`, phone: `91${suffix}01` },
      { name: `Group Invitee ${suffix}`, phone: `91${suffix}02` },
      { name: `Group Decliner ${suffix}`, phone: `91${suffix}03` },
      { name: `Direct Recipient ${suffix}`, phone: `91${suffix}04` },
      { name: `Voice Recipient ${suffix}`, phone: `91${suffix}05` },
    ]);
    [owner, groupInvitee, groupDecliner, directRecipient, voiceRecipient] = users;
    for (const user of users) tokens[user._id.toString()] = makeToken(user);
  });

  after(async () => {
    if (clusterId) {
      const cluster = await Cluster.findById(clusterId).select('conversationId').lean();
      if (cluster?.conversationId) conversationIds.push(cluster.conversationId);
      await Cluster.deleteOne({ _id: clusterId });
    }
    if (conversationIds.length) {
      await Message.deleteMany({ conversationId: { $in: conversationIds } });
      await Conversation.deleteMany({ _id: { $in: conversationIds } });
    }
    const userIds = [owner, groupInvitee, groupDecliner, directRecipient, voiceRecipient]
      .filter(Boolean)
      .map((user) => user._id);
    if (userIds.length) {
      await Notification.deleteMany({ userId: { $in: userIds } });
      await User.deleteMany({ _id: { $in: userIds } });
    }
    await require('../src/queues/core/base.queue').closeAllQueues();
    await mongoose.disconnect();
  });

  it('requires group acceptance and keeps direct requests out of normal chats until accepted', async () => {
    const created = await request(app)
      .post('/api/fc/clusters')
      .set(auth(owner))
      .send({
        name: `Request Test ${Date.now()}`,
        members: [
          { phone: groupInvitee.phone },
          { phone: groupDecliner.phone },
        ],
      });
    assert.equal(created.status, 201);
    clusterId = created.body.data._id;

    let cluster = await Cluster.findById(clusterId);
    const pending = cluster.members.filter((member) => member.status === 'INVITED');
    assert.equal(pending.length, 2);
    assert.equal(cluster.memberCount, 1);
    assert.equal(cluster.members.find((member) => member.userId?.equals(owner._id)).status, 'ACTIVE');
    const pendingConversation = await Conversation.findById(cluster.conversationId).lean();
    assert.equal(pendingConversation.participants.length, 1);

    const incoming = await request(app)
      .get('/api/fc/invitations/incoming')
      .set(auth(groupInvitee));
    assert.equal(incoming.status, 200);
    assert.equal(incoming.body.data.length, 1);
    const groupInviteId = incoming.body.data[0].invitationId;

    const hiddenCluster = await request(app).get('/api/fc/clusters').set(auth(groupInvitee));
    assert.equal(hiddenCluster.status, 200);
    assert.equal(hiddenCluster.body.data.some((item) => item._id === clusterId), false);

    const acceptedGroup = await request(app)
      .post(`/api/fc/invitations/${groupInviteId}/respond`)
      .set(auth(groupInvitee))
      .send({ action: 'ACCEPT' });
    assert.equal(acceptedGroup.status, 200);
    assert.equal(acceptedGroup.body.data.status, 'ACTIVE');

    cluster = await Cluster.findById(clusterId);
    assert.equal(cluster.memberCount, 2);
    const clusterConversation = await Conversation.findById(cluster.conversationId).lean();
    assert.equal(clusterConversation.participants.some((id) => id.equals(groupInvitee._id)), true);

    const declineInvite = cluster.members.find((member) => member.phone === groupDecliner.phone);
    const declinedGroup = await request(app)
      .post(`/api/fc/invitations/${declineInvite._id}/respond`)
      .set(auth(groupDecliner))
      .send({ action: 'DECLINE' });
    assert.equal(declinedGroup.status, 200);
    assert.equal(declinedGroup.body.data.status, 'DECLINED');

    const direct = await request(app)
      .post('/api/fc/conversations/direct')
      .set(auth(owner))
      .send({ participantId: directRecipient._id.toString() });
    assert.equal(direct.status, 200);
    const directConversationId = direct.body.data._id;
    conversationIds.push(directConversationId);

    const firstMessage = await request(app)
      .post(`/api/fc/conversations/${directConversationId}/messages`)
      .set(auth(owner))
      .send({ content: 'Hello from a request' });
    assert.equal(firstMessage.status, 201);

    const recipientChats = await request(app)
      .get('/api/fc/conversations')
      .set(auth(directRecipient));
    assert.equal(recipientChats.status, 200);
    assert.equal(recipientChats.body.data.some((item) => item._id === directConversationId), false);

    const requestList = await request(app)
      .get('/api/fc/conversations/requests')
      .set(auth(directRecipient));
    assert.equal(requestList.status, 200);
    assert.equal(requestList.body.data.results.length, 1);
    assert.equal(requestList.body.data.results[0].directRequest.status, 'PENDING');

    const wrongUserResponse = await request(app)
      .post(`/api/fc/conversations/${directConversationId}/request-response`)
      .set(auth(groupDecliner))
      .send({ action: 'ACCEPT' });
    assert.equal(wrongUserResponse.status, 403);

    const reply = await request(app)
      .post(`/api/fc/conversations/${directConversationId}/messages`)
      .set(auth(directRecipient))
      .send({ content: 'I accept by replying' });
    assert.equal(reply.status, 201);
    const acceptedDirect = await Conversation.findById(directConversationId).lean();
    assert.equal(acceptedDirect.directRequest.status, 'ACCEPTED');

    const visibleChats = await request(app)
      .get('/api/fc/conversations')
      .set(auth(directRecipient));
    assert.equal(visibleChats.body.data.some((item) => item._id === directConversationId), true);

    const declineConversation = await request(app)
      .post('/api/fc/conversations/direct')
      .set(auth(owner))
      .send({ participantId: groupDecliner._id.toString() });
    assert.equal(declineConversation.status, 200);
    const declineConversationId = declineConversation.body.data._id;
    conversationIds.push(declineConversationId);
    const declineMessage = await request(app)
      .post(`/api/fc/conversations/${declineConversationId}/messages`)
      .set(auth(owner))
      .send({ content: 'Please chat with me' });
    assert.equal(declineMessage.status, 201);

    const declinedResponse = await request(app)
      .post(`/api/fc/conversations/${declineConversationId}/request-response`)
      .set(auth(groupDecliner))
      .send({ action: 'DECLINE' });
    assert.equal(declinedResponse.status, 200);
    assert.equal(declinedResponse.body.data.status, 'DECLINED');

    const declinedRequestList = await request(app)
      .get('/api/fc/conversations/requests')
      .set(auth(groupDecliner));
    assert.equal(declinedRequestList.body.data.results.some(
      (item) => item._id === declineConversationId && item.directRequest.status === 'DECLINED'
    ), true);
    const chatsAfterDecline = await request(app)
      .get('/api/fc/conversations')
      .set(auth(groupDecliner));
    assert.equal(chatsAfterDecline.body.data.some((item) => item._id === declineConversationId), false);

    const blockedMessage = await request(app)
      .post(`/api/fc/conversations/${declineConversationId}/messages`)
      .set(auth(owner))
      .send({ content: 'Following up' });
    assert.equal(blockedMessage.status, 403);

    const explicitConversation = await request(app)
      .post('/api/fc/conversations/direct')
      .set(auth(owner))
      .send({ participantId: groupInvitee._id.toString() });
    assert.equal(explicitConversation.status, 200);
    const explicitConversationId = explicitConversation.body.data._id;
    conversationIds.push(explicitConversationId);
    const explicitMessage = await request(app)
      .post(`/api/fc/conversations/${explicitConversationId}/messages`)
      .set(auth(owner))
      .send({ content: 'Please accept this request' });
    assert.equal(explicitMessage.status, 201);
    const explicitAccept = await request(app)
      .post(`/api/fc/conversations/${explicitConversationId}/request-response`)
      .set(auth(groupInvitee))
      .send({ action: 'ACCEPT' });
    assert.equal(explicitAccept.status, 200);
    assert.equal(explicitAccept.body.data.status, 'ACCEPTED');

    const voiceConversation = await request(app)
      .post('/api/fc/conversations/direct')
      .set(auth(owner))
      .send({ participantId: voiceRecipient._id.toString() });
    assert.equal(voiceConversation.status, 200);
    const voiceConversationId = voiceConversation.body.data._id;
    conversationIds.push(voiceConversationId);
    const voiceMessage = await Message.create({
      conversationId: voiceConversationId,
      senderId: owner._id,
      type: 'VOICE',
      voiceUrl: 'https://example.com/request-voice.m4a',
      status: 'SENT',
      recipientStatuses: [{ userId: voiceRecipient._id, status: 'SENT' }],
    });
    await Conversation.findByIdAndUpdate(voiceConversationId, {
      lastMessage: {
        messageId: voiceMessage._id,
        content: '[VOICE]',
        senderId: owner._id,
        type: 'VOICE',
        sentAt: voiceMessage.createdAt,
      },
    });

    const played = await request(app)
      .patch(`/api/fc/messages/${voiceMessage._id}/status`)
      .set(auth(voiceRecipient))
      .send({ status: 'PLAYED' });
    assert.equal(played.status, 200);
    const acceptedVoiceRequest = await Conversation.findById(voiceConversationId).lean();
    assert.equal(acceptedVoiceRequest.directRequest.status, 'ACCEPTED');
  });
});
