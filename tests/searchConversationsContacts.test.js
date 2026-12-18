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
const Contact = require('../src/modules/frequentConnect/contact/contact.model');
const Conversation = require('../src/modules/frequentConnect/conversation/conversation.model');

describe('Frequent Connect: Search Conversations & Contacts (On/Off Arangtik)', () => {
  let userA;
  let userB;
  let userC;
  let tokenA;
  const createdConvIds = [];

  before(async () => {
    await mongoose.connect(MONGODB_URI);
    const stamp = `${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 100)}`;
    userA = await User.create({ name: `SearchOwner ${stamp}`, phone: `97110${stamp}`, role: 'user' });
    userB = await User.create({ name: `ExistingPartner ${stamp}`, phone: `97220${stamp}`, role: 'user' });
    userC = await User.create({ name: `NewArangtikUser ${stamp}`, phone: `97330${stamp}`, role: 'user' });
    tokenA = jwt.sign({ id: userA._id.toString(), phone: userA.phone, role: 'user' }, JWT_SECRET);

    // Existing direct conversation between A and B
    const convRes = await request(app)
      .post('/api/fc/conversations/direct')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ participantId: userB._id.toString() });
    assert.equal(convRes.status, 200);
    createdConvIds.push(convRes.body.data._id);

    // Sync contacts for A:
    // - userB (existing conversation) saved as "Alpha Bestie"
    // - userC (on Arangtik, no conversation yet) saved as "Alpha Arangtik"
    // - unregistered phone saved as "Alpha External"
    const syncRes = await request(app)
      .post('/api/fc/contacts/sync')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        contacts: [
          { phone: userB.phone, savedName: 'Alpha Bestie' },
          { phone: userC.phone, savedName: 'Alpha Arangtik' },
          { phone: '9744099887', savedName: 'Alpha External' },
        ],
      });
    assert.equal(syncRes.status, 200);
  });

  after(async () => {
    await Contact.deleteMany({ ownerId: userA._id });
    await Conversation.deleteMany({ _id: { $in: createdConvIds } });
    await User.deleteMany({ _id: { $in: [userA._id, userB._id, userC._id] } });
    await mongoose.disconnect();
  });

  it('returns matching conversations, contactsOnArangtik (VOICE_NOTE), and contactsNotOnArangtik (WHATSAPP_INVITE)', async () => {
    const res = await request(app)
      .get('/api/fc/search/conversations')
      .query({ q: 'Alpha' })
      .set('Authorization', `Bearer ${tokenA}`);

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);

    const { results, contactsOnArangtik, contactsNotOnArangtik } = res.body.data;

    // 1. Existing conversation with userB matched via savedName "Alpha Bestie"
    assert.equal(results.length, 1);
    assert.equal(results[0].title, 'Alpha Bestie');
    assert.equal(results[0].isOnArangtik, true);
    assert.equal(results[0].action, 'VOICE_NOTE');

    // 2. Contact on Arangtik without conversation yet (userC)
    assert.equal(contactsOnArangtik.length, 1);
    assert.equal(contactsOnArangtik[0].savedName, 'Alpha Arangtik');
    assert.equal(contactsOnArangtik[0].userId.toString(), userC._id.toString());
    assert.equal(contactsOnArangtik[0].isOnArangtik, true);
    assert.equal(contactsOnArangtik[0].action, 'VOICE_NOTE');
    assert.equal(contactsOnArangtik[0].conversationId, null);

    // 3. Contact NOT on Arangtik -> WhatsApp invite
    assert.equal(contactsNotOnArangtik.length, 1);
    assert.equal(contactsNotOnArangtik[0].savedName, 'Alpha External');
    assert.equal(contactsNotOnArangtik[0].isOnArangtik, false);
    assert.equal(contactsNotOnArangtik[0].action, 'WHATSAPP_INVITE');
    assert.ok(contactsNotOnArangtik[0].whatsappInviteUrl.startsWith('https://wa.me/'));
  });
});
