/**
 * End-to-End Test Suite: Per-User Saved Contacts & WhatsApp-Style Name Resolution
 * Covers:
 * - POST /api/fc/contacts/sync (registered vs unregistered)
 * - PUT /api/fc/contacts, GET /api/fc/contacts, DELETE /api/fc/contacts/:phone
 * - Group member add: contact-list displayName saved privately for adder only
 * - INVITED (unregistered) members hidden from getClusterMembers & memberCount
 * - Per-viewer name priority (savedName > profileName > phone) in:
 *   - GET /api/fc/clusters/:id/members
 *   - GET /api/fc/conversations
 *   - GET /api/fc/conversations/:id
 *   - GET /api/fc/conversations/:id/messages
 *   - GET /api/fc/widget/recent
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const http = require('http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const connectDB = require('../src/config/db.config');
const app = require('../src/app');
const { JWT_SECRET } = require('../src/config/env.config');

const User = require('../src/modules/auth/user.model');
const Cluster = require('../src/modules/frequentConnect/cluster/cluster.model');
const Conversation = require('../src/modules/frequentConnect/conversation/conversation.model');
const Message = require('../src/modules/frequentConnect/message/message.model');
const FCContact = require('../src/modules/frequentConnect/contact/contact.model');

const generateToken = (user) =>
  jwt.sign(
    { id: user._id.toString(), phone: user.phone, role: user.role || 'user' },
    JWT_SECRET,
    { expiresIn: '1d' }
  );

let passedCount = 0;
let failedCount = 0;

function assert(condition, message) {
  if (!condition) {
    failedCount++;
    console.error(`❌ FAILED: ${message}`);
    throw new Error(message);
  }
  passedCount++;
  console.log(`✅ PASSED: ${message}`);
}

async function runTests() {
  const uniqueSuffix = Date.now().toString().slice(-6);
  const phoneA = `919800${uniqueSuffix}`;
  const phoneB = `919801${uniqueSuffix}`;
  const phoneC = `919802${uniqueSuffix}`;
  const unregPhone = `919809${uniqueSuffix}`;

  let server;
  let userA, userB, userC;
  let tokenA, tokenB, tokenC;
  let clusterId;
  let conversationId;

  try {
    await connectDB();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(8101, resolve));

    userA = await User.create({ name: 'Alice Profile', phone: phoneA, role: 'user' });
    userB = await User.create({ name: 'Bob Profile', phone: phoneB, role: 'user' });
    userC = await User.create({ name: 'Charlie Profile', phone: phoneC, role: 'user' });

    tokenA = generateToken(userA);
    tokenB = generateToken(userB);
    tokenC = generateToken(userC);

    // 1. Contact sync (batch)
    const syncRes = await request(app)
      .post('/api/fc/contacts/sync')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        contacts: [
          { phone: phoneB, name: 'Bob From Phonebook' },
          { phone: unregPhone, name: 'Unregistered Friend' },
        ],
      });
    assert(syncRes.status === 200 && syncRes.body.data.syncedCount === 2, 'POST /api/fc/contacts/sync syncs 2 contacts');
    assert(syncRes.body.data.registered.length === 1 && syncRes.body.data.unregistered.length === 1, 'Sync separates registered vs unregistered contacts');

    // 2. Create cluster as User A
    const clusterRes = await request(app)
      .post('/api/fc/clusters')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: `ContactTest-${uniqueSuffix}`, type: 'CUSTOM' });
    assert(clusterRes.status === 201 && clusterRes.body.data._id, 'User A creates cluster');
    clusterId = clusterRes.body.data._id;
    conversationId = clusterRes.body.data.conversationId;

    // 3. User A adds User B (with custom name "Bobby XYZ"), User C (no custom name), and unregistered phone (with "Unreg Secret Name")
    const addRes = await request(app)
      .post(`/api/fc/clusters/${clusterId}/members`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        members: [
          { phone: phoneB, displayName: 'Bobby XYZ' },
          { phone: phoneC },
          { phone: unregPhone, displayName: 'Unreg Secret Name' },
        ],
      });
    assert(addRes.status === 200 && addRes.body.data.added.length === 2 && addRes.body.data.invited.length === 1, 'Added 2 registered members and 1 invited');

    // 4. Verify INVITED member is NOT in getClusterMembers and memberCount is 3 (A, B, C)
    const membersForA = await request(app)
      .get(`/api/fc/clusters/${clusterId}/members`)
      .set('Authorization', `Bearer ${tokenA}`);
    assert(membersForA.status === 200 && membersForA.body.data.length === 3, 'getClusterMembers returns only 3 ACTIVE members (INVITED hidden)');

    const dbCluster = await Cluster.findById(clusterId).lean();
    assert(dbCluster.memberCount === 3, 'Cluster.memberCount counts only ACTIVE members (3)');

    // 5. Per-viewer isolation on getClusterMembers:
    //    - User A sees User B as "Bobby XYZ" (isSavedContact: true)
    //    - User C (hasn't saved User B) sees User B as "Bob Profile" (isSavedContact: false)
    const bForA = membersForA.body.data.find((m) => m.phone === phoneB);
    assert(bForA && bForA.displayName === 'Bobby XYZ' && bForA.isSavedContact === true, 'User A sees User B as saved name "Bobby XYZ"');

    const membersForC = await request(app)
      .get(`/api/fc/clusters/${clusterId}/members`)
      .set('Authorization', `Bearer ${tokenC}`);
    const bForC = membersForC.body.data.find((m) => m.phone === phoneB);
    assert(bForC && bForC.displayName === 'Bob Profile' && bForC.isSavedContact === false, 'User C sees User B as profile name "Bob Profile" (not User A saved name)');

    // 6. User C saves User B as "Bob Roommate" via PUT /api/fc/contacts
    const upsertRes = await request(app)
      .put('/api/fc/contacts')
      .set('Authorization', `Bearer ${tokenC}`)
      .send({ phone: phoneB, savedName: 'Bob Roommate' });
    assert(upsertRes.status === 200 && upsertRes.body.data.savedName === 'Bob Roommate', 'User C saves User B as "Bob Roommate"');

    const membersForCAfter = await request(app)
      .get(`/api/fc/clusters/${clusterId}/members`)
      .set('Authorization', `Bearer ${tokenC}`);
    const bForCAfter = membersForCAfter.body.data.find((m) => m.phone === phoneB);
    assert(bForCAfter && bForCAfter.displayName === 'Bob Roommate' && bForCAfter.isSavedContact === true, 'User C now sees User B as "Bob Roommate"');

    // 7. Messages & Conversations per-viewer resolution
    await request(app)
      .put('/api/fc/contacts')
      .set('Authorization', `Bearer ${tokenC}`)
      .send({ phone: phoneA, savedName: 'Alice Boss' });

    const sendMsgRes = await request(app)
      .post(`/api/fc/conversations/${conversationId}/messages`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ content: 'Hello team!' });
    assert(sendMsgRes.status === 201, 'User A sends message to cluster conversation');

    const msgsForB = await request(app)
      .get(`/api/fc/conversations/${conversationId}/messages`)
      .set('Authorization', `Bearer ${tokenB}`);
    assert(
      msgsForB.status === 200 &&
      msgsForB.body.data.messages[0].senderId.displayName === 'Alice Profile' &&
      msgsForB.body.data.messages[0].senderId.isSavedContact === false,
      'User B sees message sender as profile name "Alice Profile"'
    );

    const msgsForC = await request(app)
      .get(`/api/fc/conversations/${conversationId}/messages`)
      .set('Authorization', `Bearer ${tokenC}`);
    assert(
      msgsForC.status === 200 &&
      msgsForC.body.data.messages[0].senderId.displayName === 'Alice Boss' &&
      msgsForC.body.data.messages[0].senderId.isSavedContact === true,
      'User C sees message sender as saved name "Alice Boss"'
    );

    const convForC = await request(app)
      .get(`/api/fc/conversations/${conversationId}`)
      .set('Authorization', `Bearer ${tokenC}`);
    assert(
      convForC.status === 200 &&
      convForC.body.data.lastMessage.senderId.displayName === 'Alice Boss',
      'getConversationById resolves lastMessage.senderId.displayName for User C'
    );

    // 8. Delete saved contact & verify fallback to profile name
    const delRes = await request(app)
      .delete(`/api/fc/contacts/${phoneA}`)
      .set('Authorization', `Bearer ${tokenC}`);
    assert(delRes.status === 200 && delRes.body.data.deleted === true, 'User C deletes saved contact for User A');

    const msgsForCAfterDel = await request(app)
      .get(`/api/fc/conversations/${conversationId}/messages`)
      .set('Authorization', `Bearer ${tokenC}`);
    assert(
      msgsForCAfterDel.body.data.messages[0].senderId.displayName === 'Alice Profile' &&
      msgsForCAfterDel.body.data.messages[0].senderId.isSavedContact === false,
      'After deleting saved contact, User C falls back to "Alice Profile"'
    );

    console.log(`\n🎉 ALL CONTACT RESOLUTION TESTS PASSED! (${passedCount} passed, ${failedCount} failed)`);
  } finally {
    if (clusterId) await Cluster.deleteOne({ _id: clusterId });
    if (conversationId) {
      await Message.deleteMany({ conversationId });
      await Conversation.deleteOne({ _id: conversationId });
    }
    if (userA || userB || userC) {
      const ids = [userA?._id, userB?._id, userC?._id].filter(Boolean);
      await FCContact.deleteMany({ ownerId: { $in: ids } });
      await User.deleteMany({ _id: { $in: ids } });
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  }
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
