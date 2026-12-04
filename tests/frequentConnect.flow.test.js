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
const Cluster = require('../src/modules/frequentConnect/cluster/cluster.model');
const Conversation = require('../src/modules/frequentConnect/conversation/conversation.model');
const Message = require('../src/modules/frequentConnect/message/message.model');
const Contact = require('../src/modules/frequentConnect/contact/contact.model');

describe('Frequent Connect consolidated API flow', () => {
  let owner, member, invitee, ownerToken, memberToken, inviteeToken;
  let clusterId, conversationId, inviteMemberId;
  const auth = (token) => ({ Authorization: `Bearer ${token}` });
  const makeToken = (user) => jwt.sign({ id: user._id.toString(), phone: user.phone, role: 'user' }, JWT_SECRET);

  before(async () => {
    await mongoose.connect(MONGODB_URI);
    const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    owner = await User.create({ name: 'FC Flow Owner', phone: `910${suffix}`.slice(-12), role: 'user' });
    member = await User.create({ name: 'FC Flow Member', phone: `911${suffix}`.slice(-12), role: 'user' });
    invitee = await User.create({ name: 'FC Flow Invitee', phone: `912${suffix}`.slice(-12), role: 'user' });
    ownerToken = makeToken(owner);
    memberToken = makeToken(member);
    inviteeToken = makeToken(invitee);
  });

  after(async () => {
    if (clusterId) await Cluster.deleteOne({ _id: clusterId });
    if (conversationId) await Conversation.deleteOne({ _id: conversationId });
    await Message.deleteMany({ conversationId });
    await Contact.deleteMany({ ownerId: { $in: [owner?._id, member?._id, invitee?._id] } });
    await User.deleteMany({ _id: { $in: [owner?._id, member?._id, invitee?._id] } });
    await mongoose.disconnect();
  });

  it('runs cluster, membership, invitation, chat, preferences, home, search and contact APIs', async () => {
    const health = await request(app).get('/api/fc/health');
    assert.equal(health.status, 200);

    const created = await request(app).post('/api/fc/clusters').set(auth(ownerToken)).send({ name: 'FC Flow Circle' });
    assert.equal(created.status, 201);
    clusterId = created.body.data._id;

    const added = await request(app).post(`/api/fc/clusters/${clusterId}/members`).set(auth(ownerToken))
      .send({ members: [{ phone: member.phone }, { phone: '919991234567' }] });
    assert.equal(added.status, 200);
    assert.equal(added.body.data.added.length, 1);
    assert.equal(added.body.data.invited.length, 1);
    inviteMemberId = added.body.data.invited[0].memberId;

    const defaultMembers = await request(app).get(`/api/fc/clusters/${clusterId}/members`).set(auth(ownerToken));
    assert.equal(defaultMembers.status, 200);
    assert.equal(defaultMembers.body.data.some((m) => m.status === 'INVITED'), false);
    const allMembers = await request(app).get(`/api/fc/clusters/${clusterId}/members?includeInvitations=true`).set(auth(ownerToken));
    assert.equal(allMembers.body.data.some((m) => m.status === 'INVITED'), true);

    const inviteList = await request(app).get('/api/fc/invitations').set(auth(ownerToken));
    assert.equal(inviteList.status, 200);

    // Exercise acceptance for the invitee matching the pending phone.
    const pending = await Cluster.findById(clusterId);
    const target = pending.members.find((m) => m._id.toString() === inviteMemberId.toString());
    target.phone = invitee.phone;
    await pending.save();
    const accepted = await request(app).post(`/api/fc/invitations/${target.inviteCode}/accept`).set(auth(inviteeToken));
    assert.equal(accepted.status, 200);

    const direct = await request(app).post('/api/fc/conversations').set(auth(ownerToken)).send({ participantId: member._id });
    assert.equal(direct.status, 200);
    conversationId = direct.body.data._id;
    const sent = await request(app).post(`/api/fc/conversations/${conversationId}/messages`).set(auth(ownerToken)).send({ content: 'Flow test message' });
    assert.equal(sent.status, 201);
    assert.equal((await request(app).get(`/api/fc/conversations/${conversationId}/messages`).set(auth(memberToken))).status, 200);

    const prefs = await request(app).patch(`/api/fc/conversations/${conversationId}/preferences`).set(auth(ownerToken)).send({ pinned: true, muted: true });
    assert.equal(prefs.status, 200);
    assert.equal(prefs.body.data.isPinned ?? prefs.body.data.pinned, true);
    const home = await request(app).get('/api/fc/home').set(auth(ownerToken));
    assert.equal(home.status, 200);
    assert.ok(Array.isArray(home.body.data.recentConversations));
    const search = await request(app).get('/api/fc/search?q=Flow&scope=all').set(auth(ownerToken));
    assert.equal(search.status, 200);

    const contactSync = await request(app).post('/api/fc/contacts/sync').set(auth(ownerToken)).send({ contacts: [{ phone: member.phone, name: 'Flow Member' }] });
    assert.equal(contactSync.status, 200);
    assert.equal((await request(app).get('/api/fc/contacts').set(auth(ownerToken))).status, 200);
    const saved = await request(app).put('/api/fc/contacts').set(auth(ownerToken)).send({ phone: member.phone, savedName: 'Flow Friend' });
    assert.equal(saved.status, 200);
    assert.equal((await request(app).delete(`/api/fc/contacts/${encodeURIComponent(member.phone)}`).set(auth(ownerToken))).status, 200);

    const left = await request(app).post(`/api/fc/clusters/${clusterId}/leave`).set(auth(memberToken));
    assert.equal(left.status, 200);
    const removed = await request(app).delete(`/api/fc/clusters/${clusterId}/members/${inviteMemberId}`).set(auth(ownerToken));
    assert.equal(removed.status, 200);
    const updated = await request(app).put(`/api/fc/clusters/${clusterId}`).set(auth(ownerToken)).send({ name: 'FC Flow Updated' });
    assert.equal(updated.status, 200);
    const listed = await request(app).get('/api/fc/clusters').set(auth(ownerToken));
    assert.equal(listed.status, 200);
  });
});
