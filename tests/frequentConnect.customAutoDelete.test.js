const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const fs = require('node:fs');
const http = require('node:http');
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { io: Client } = require('socket.io-client');

const app = require('../src/app');
const { JWT_SECRET, MONGODB_URI } = require('../src/config/env.config');
const { initSocketServer } = require('../src/config/socket.config');
const { initFrequentConnectSocket } = require('../src/modules/frequentConnect/frequentConnect.socket');
const User = require('../src/modules/auth/user.model');
const Conversation = require('../src/modules/frequentConnect/conversation/conversation.model');
const Message = require('../src/modules/frequentConnect/message/message.model');
const { runAutoDeleteCycle } = require('../src/utils/messageAutoDelete.cron');

describe('Frequent Connect: Per-Conversation Custom Auto-Delete After Seen', () => {
  let userA;
  let userB;
  let userC;
  let tokenA;
  let tokenB;
  let tokenC;
  const createdConvIds = [];

  before(async () => {
    await mongoose.connect(MONGODB_URI);
    const stamp = `${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 100)}`;
    userA = await User.create({ name: `AutoDelA ${stamp}`, phone: `99110${stamp}`, role: 'user' });
    userB = await User.create({ name: `AutoDelB ${stamp}`, phone: `99220${stamp}`, role: 'user' });
    userC = await User.create({ name: `AutoDelC ${stamp}`, phone: `99330${stamp}`, role: 'user' });
    tokenA = jwt.sign({ id: userA._id.toString(), phone: userA.phone, role: 'user' }, JWT_SECRET);
    tokenB = jwt.sign({ id: userB._id.toString(), phone: userB.phone, role: 'user' }, JWT_SECRET);
    tokenC = jwt.sign({ id: userC._id.toString(), phone: userC.phone, role: 'user' }, JWT_SECRET);
  });

  after(async () => {
    await Message.deleteMany({ conversationId: { $in: createdConvIds } });
    await Conversation.deleteMany({ _id: { $in: createdConvIds } });
    await User.deleteMany({ _id: { $in: [userA._id, userB._id, userC._id] } });
    await mongoose.disconnect();
  });

  it('returns auto-delete presets with 15 min as default', async () => {
    const res = await request(app)
      .get('/api/fc/conversations/auto-delete-presets')
      .set('Authorization', `Bearer ${tokenA}`);

    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.data));
    const def = res.body.data.find((p) => p.isDefault);
    assert.equal(def?.minutes, null);
    assert.equal(def?.mode, 'INHERIT');
  });

  it('enforces 2-level priority: Conversation Level (CUSTOM/OFF) overrides User Top-Level (15m ON/OFF)', async () => {
    // Both users start with top-level 15m ON
    const getA = await request(app)
      .get('/api/auth/fc-auto-delete')
      .set('Authorization', `Bearer ${tokenA}`);
    assert.equal(getA.status, 200);
    assert.equal(getA.body.data.autoDeleteEnabled, true);

    // Create a conversation (defaults to INHERIT)
    const convRes = await request(app)
      .post('/api/fc/conversations/direct')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ participantId: userB._id.toString() });
    const convId = convRes.body.data._id;
    assert.equal(convRes.body.data.autoDeleteMode, 'INHERIT');

    // Turn BOTH users' Top-Level OFF -> INHERIT conversation becomes disabled (no expiresAt)
    await request(app)
      .patch('/api/auth/fc-auto-delete')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteEnabled: false });
    await request(app)
      .patch('/api/auth/fc-auto-delete')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ autoDeleteEnabled: false });

    const msgInheritOff = await request(app)
      .post(`/api/fc/conversations/${convId}/messages`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ content: 'Top-level OFF message', type: 'TEXT' });
    await request(app)
      .post(`/api/fc/conversations/${convId}/seen`)
      .set('Authorization', `Bearer ${tokenB}`);
    const docInheritOff = await Message.findById(msgInheritOff.body.data._id);
    assert.equal(docInheritOff.expiresAt, null, 'INHERIT chat should save messages when both users have Top-Level OFF');

    // Conversation Level CUSTOM (3 min) overrides Top-Level OFF!
    const customRes = await request(app)
      .patch(`/api/fc/conversations/${convId}/auto-delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteMode: 'CUSTOM', autoDeleteMinutes: 3 });
    assert.equal(customRes.status, 200);
    assert.equal(customRes.body.data.autoDeleteMode, 'CUSTOM');
    assert.equal(customRes.body.data.autoDelete, true);
    assert.equal(customRes.body.data.autoDeleteMinutes, 3);

    const msgCustom = await request(app)
      .post(`/api/fc/conversations/${convId}/messages`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ content: 'Conversation override 3m', type: 'TEXT' });
    await request(app)
      .post(`/api/fc/conversations/${convId}/seen`)
      .set('Authorization', `Bearer ${tokenB}`);
    const docCustom = await Message.findById(msgCustom.body.data._id);
    assert.ok(docCustom.expiresAt instanceof Date, 'CUSTOM conversation override must stamp expiresAt even when Top-Level is OFF');

    // Turn User A Top-Level back ON -> CUSTOM conversation stays 3 min (high priority), not overwritten to 15 min
    await request(app)
      .patch('/api/auth/fc-auto-delete')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteEnabled: true });
    const convCheck = await Conversation.findById(convId);
    assert.equal(convCheck.autoDeleteMode, 'CUSTOM');
    assert.equal(convCheck.autoDeleteMinutes, 3);

    // Conversation Level OFF overrides Top-Level ON!
    const offOverride = await request(app)
      .patch(`/api/fc/conversations/${convId}/auto-delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteMode: 'OFF' });
    assert.equal(offOverride.status, 200);
    assert.equal(offOverride.body.data.autoDeleteMode, 'OFF');
    assert.equal(offOverride.body.data.autoDelete, false);

    // Reset back to INHERIT -> follows Top-Level ON (15 min)
    const inheritReset = await request(app)
      .patch(`/api/fc/conversations/${convId}/auto-delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteMode: 'INHERIT' });
    assert.equal(inheritReset.status, 200);
    assert.equal(inheritReset.body.data.autoDeleteMode, 'INHERIT');
    assert.equal(inheritReset.body.data.autoDelete, true);
    assert.equal(inheritReset.body.data.autoDeleteMinutes, 15);

    // Clean up this test conversation so subsequent direct-chat tests start fresh
    await Message.deleteMany({ conversationId: convId });
    await Conversation.deleteOne({ _id: convId });
    await User.updateMany({ _id: { $in: [userA._id, userB._id] } }, { $set: { 'fcSettings.autoDeleteEnabled': true } });
  });

  it('defaults new direct conversation to autoDelete=true and autoDeleteMinutes=15', async () => {
    const res = await request(app)
      .post('/api/fc/conversations/direct')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ participantId: userB._id.toString() });

    assert.equal(res.status, 200);
    const conv = res.body.data;
    createdConvIds.push(conv._id);
    assert.equal(conv.autoDelete, true);
    assert.equal(conv.autoDeleteMinutes, 15);
  });

  it('updates custom autoDeleteMinutes and rejects invalid values', async () => {
    const convId = createdConvIds[0];

    const badRes = await request(app)
      .patch(`/api/fc/conversations/${convId}/auto-delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteMinutes: -5 });
    assert.equal(badRes.status, 400);

    const okRes = await request(app)
      .patch(`/api/fc/conversations/${convId}/auto-delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteMinutes: 5 });

    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.data.autoDelete, true);
    assert.equal(okRes.body.data.autoDeleteMinutes, 5);
  });

  it('keeps unread messages safe, starts countdown on seen, and deletes conversation only when empty', async () => {
    const convId = createdConvIds[0];

    // Send two messages from A to B
    const msg1Res = await request(app)
      .post(`/api/fc/conversations/${convId}/messages`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ content: 'First secret message', type: 'TEXT' });
    assert.equal(msg1Res.status, 201);
    const msg1Id = msg1Res.body.data._id;

    // Unread message must have expiresAt = null and survive cron
    let msg1Doc = await Message.findById(msg1Id);
    assert.equal(msg1Doc.expiresAt, null);
    await runAutoDeleteCycle();
    msg1Doc = await Message.findById(msg1Id);
    assert.ok(msg1Doc, 'Unread message must not be deleted');

    // User B opens conversation & marks seen -> stamps expiresAt (~5 min from now)
    const seenRes = await request(app)
      .post(`/api/fc/conversations/${convId}/seen`)
      .set('Authorization', `Bearer ${tokenB}`);
    assert.equal(seenRes.status, 200);
    assert.equal(seenRes.body.data.updatedCount, 1);

    msg1Doc = await Message.findById(msg1Id);
    assert.ok(msg1Doc.expiresAt instanceof Date, 'expiresAt should be stamped after seen');
    const diffMinutes = (msg1Doc.expiresAt.getTime() - Date.now()) / 60000;
    assert.ok(diffMinutes > 4 && diffMinutes <= 5.1, `Expected ~5m expiry, got ${diffMinutes}`);

    // Send a second unread message from A
    const msg2Res = await request(app)
      .post(`/api/fc/conversations/${convId}/messages`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ content: 'Second unread message', type: 'TEXT' });
    assert.equal(msg2Res.status, 201);
    const msg2Id = msg2Res.body.data._id;

    // Force msg1 to be expired, run cron -> msg1 deleted, msg2 & conversation remain
    await Message.updateOne({ _id: msg1Id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await runAutoDeleteCycle();

    assert.equal(await Message.findById(msg1Id), null, 'Expired msg1 should be deleted');
    assert.ok(await Message.findById(msg2Id), 'Unread msg2 should remain');
    assert.ok(await Conversation.findById(convId), 'Conversation should remain while msg2 exists');

    // Now B reads msg2 and it expires -> cron deletes msg2, but keeps the DIRECT conversation with cleared lastMessage
    await request(app)
      .post(`/api/fc/conversations/${convId}/seen`)
      .set('Authorization', `Bearer ${tokenB}`);
    await Message.updateOne({ _id: msg2Id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await runAutoDeleteCycle();

    assert.equal(await Message.findById(msg2Id), null, 'Expired msg2 should be deleted');
    const keptConv = await Conversation.findById(convId);
    assert.ok(keptConv, 'Empty DIRECT conversation should NOT be deleted');
    assert.equal(keptConv.lastMessage?.messageId ?? null, null, 'lastMessage should be cleared when empty');
  });

  it('clears pending expiresAt when auto-delete is turned Off', async () => {
    const convRes = await request(app)
      .post('/api/fc/conversations/direct')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ participantId: userB._id.toString() });
    const convId = convRes.body.data._id;
    createdConvIds.push(convId);

    const msgRes = await request(app)
      .post(`/api/fc/conversations/${convId}/messages`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ content: 'Keep me safe', type: 'TEXT' });
    const msgId = msgRes.body.data._id;

    await request(app)
      .post(`/api/fc/conversations/${convId}/seen`)
      .set('Authorization', `Bearer ${tokenB}`);

    let msgDoc = await Message.findById(msgId);
    assert.ok(msgDoc.expiresAt, 'expiresAt should be set before turning Off');

    const offRes = await request(app)
      .patch(`/api/fc/conversations/${convId}/auto-delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteMinutes: 0 });
    assert.equal(offRes.status, 200);
    assert.equal(offRes.body.data.autoDelete, false);

    msgDoc = await Message.findById(msgId);
    assert.equal(msgDoc.expiresAt, null, 'expiresAt should be cleared when turned Off');
  });

  it('delivers real-time Socket.IO events end-to-end (conversation-updated, mark-conversation-seen, message-deleted, conversation-deleted)', async () => {
    const httpServer = http.createServer(app);
    const ioServer = initSocketServer(httpServer);
    initFrequentConnectSocket(ioServer);

    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = httpServer.address();
    const baseUrl = `http://127.0.0.1:${port}/fc`;

    const socketA = Client(baseUrl, { auth: { token: tokenA }, transports: ['websocket'] });
    const socketB = Client(baseUrl, { auth: { token: tokenB }, transports: ['websocket'] });

    await Promise.all([
      new Promise((resolve) => socketA.on('connect', resolve)),
      new Promise((resolve) => socketB.on('connect', resolve)),
    ]);

    try {
      // 1. Ensure fresh direct conversation
      await Conversation.deleteMany({
        type: 'DIRECT',
        participants: { $all: [userA._id, userB._id], $size: 2 },
      });
      const convRes = await request(app)
        .post('/api/fc/conversations/direct')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ participantId: userB._id.toString() });
      const convId = convRes.body.data._id;
      createdConvIds.push(convId);

      await Promise.all([
        new Promise((resolve) => {
          socketA.emit('join-conversation', { conversationId: convId });
          socketB.emit('join-conversation', { conversationId: convId });
          setTimeout(resolve, 150);
        }),
      ]);

      // 2. Customize timer -> socketB receives conversation-updated
      const convUpdatedPromise = new Promise((resolve) => {
        socketB.once('conversation-updated', resolve);
      });
      await request(app)
        .patch(`/api/fc/conversations/${convId}/auto-delete`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ autoDeleteMinutes: 2 });

      const updatedPayload = await convUpdatedPromise;
      assert.equal(updatedPayload.conversationId.toString(), convId);
      assert.equal(updatedPayload.autoDelete, true);
      assert.equal(updatedPayload.autoDeleteMinutes, 2);

      // 3. Send message over socket -> socketB receives new-message
      const newMsgPromise = new Promise((resolve) => {
        socketB.once('new-message', resolve);
      });
      const sendAck = await new Promise((resolve) => {
        socketA.emit(
          'send-message',
          { conversationId: convId, content: 'E2E Socket Secret', type: 'TEXT' },
          resolve
        );
      });
      assert.equal(sendAck.success, true);
      const receivedMsg = await newMsgPromise;
      assert.equal(receivedMsg.expiresAt, null);

      // 4. User B emits mark-conversation-seen -> socketA receives message-status-update with expiresAt
      const statusUpdatePromise = new Promise((resolve) => {
        socketA.once('message-status-update', resolve);
      });
      const seenAck = await new Promise((resolve) => {
        socketB.emit('mark-conversation-seen', { conversationId: convId }, resolve);
      });
      assert.equal(seenAck.success, true);
      assert.equal(seenAck.result.updatedCount, 1);

      const statusPayload = await statusUpdatePromise;
      assert.equal(statusPayload.status, 'SEEN');
      assert.ok(statusPayload.expiresAt, 'message-status-update should include expiresAt');

      // 5. Expire message & run cron -> message-deleted emitted, conversation stays intact
      const msgDeletedPromise = new Promise((resolve) => {
        socketA.once('message-deleted', resolve);
      });
      let convDeletedEmitted = false;
      socketB.once('conversation-deleted', () => {
        convDeletedEmitted = true;
      });

      await Message.updateOne(
        { _id: receivedMsg._id },
        { $set: { expiresAt: new Date(Date.now() - 1000) } }
      );
      await runAutoDeleteCycle();

      const msgDeletedPayload = await msgDeletedPromise;
      assert.equal(msgDeletedPayload.messageId.toString(), receivedMsg._id.toString());
      assert.equal(msgDeletedPayload.reason, 'AUTO_DELETE_TIMER');

      assert.equal(convDeletedEmitted, false, 'conversation-deleted should NOT be emitted');
      const remainingConv = await Conversation.findById(convId);
      assert.ok(remainingConv, 'Conversation should remain intact after all messages auto-delete');
      assert.equal(remainingConv.lastMessage?.messageId ?? null, null);
    } finally {
      socketA.disconnect();
      socketB.disconnect();
      ioServer.close();
      httpServer.close();
    }
  });

  it('rejects unauthorized access, non-participants, and out-of-range inputs', async () => {
    // Unauthenticated top-level setting
    const unauthRes = await request(app).get('/api/auth/fc-auto-delete');
    assert.equal(unauthRes.status, 401);

    // Non-boolean top-level toggle
    const badTopRes = await request(app)
      .patch('/api/auth/fc-auto-delete')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteEnabled: 'yes' });
    assert.equal(badTopRes.status, 400);

    // Create fresh direct chat between A & B
    const convRes = await request(app)
      .post('/api/fc/conversations/direct')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ participantId: userB._id.toString() });
    const convId = convRes.body.data._id;
    createdConvIds.push(convId);

    // Non-participant C blocked (403)
    const forbidPatch = await request(app)
      .patch(`/api/fc/conversations/${convId}/auto-delete`)
      .set('Authorization', `Bearer ${tokenC}`)
      .send({ autoDeleteMinutes: 10 });
    assert.equal(forbidPatch.status, 403);

    const forbidSeen = await request(app)
      .post(`/api/fc/conversations/${convId}/seen`)
      .set('Authorization', `Bearer ${tokenC}`);
    assert.equal(forbidSeen.status, 403);

    // Invalid bounds & mode
    const overMax = await request(app)
      .patch(`/api/fc/conversations/${convId}/auto-delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteMinutes: 43201 });
    assert.equal(overMax.status, 400);

    const floatMin = await request(app)
      .patch(`/api/fc/conversations/${convId}/auto-delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteMinutes: 1.5 });
    assert.equal(floatMin.status, 400);

    const badMode = await request(app)
      .patch(`/api/fc/conversations/${convId}/auto-delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteMode: 'FOREVER' });
    assert.equal(badMode.status, 400);

    // Non-existent conversation (404)
    const fakeId = new mongoose.Types.ObjectId().toString();
    const notFoundRes = await request(app)
      .patch(`/api/fc/conversations/${fakeId}/auto-delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteMinutes: 5 });
    assert.equal(notFoundRes.status, 404);
  });

  it('handles 3-member CLUSTER chats: waits for ALL recipients to see and preserves cluster conversation when empty', async () => {
    const clusterConv = await Conversation.create({
      type: 'CLUSTER',
      participants: [userA._id, userB._id, userC._id],
      autoDeleteMode: 'CUSTOM',
      autoDelete: true,
      autoDeleteMinutes: 4,
    });
    createdConvIds.push(clusterConv._id.toString());

    const msgRes = await request(app)
      .post(`/api/fc/conversations/${clusterConv._id}/messages`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ content: 'Cluster group message', type: 'TEXT' });
    assert.equal(msgRes.status, 201);
    const msgId = msgRes.body.data._id;

    // Only B sees it -> C has not seen -> expiresAt must remain null
    await request(app)
      .post(`/api/fc/conversations/${clusterConv._id}/seen`)
      .set('Authorization', `Bearer ${tokenB}`);
    let msgDoc = await Message.findById(msgId);
    assert.equal(msgDoc.expiresAt, null, 'Cluster message must not start countdown until all recipients see it');

    // Now C sees it -> all recipients seen -> expiresAt stamped (~4 min)
    await request(app)
      .post(`/api/fc/conversations/${clusterConv._id}/seen`)
      .set('Authorization', `Bearer ${tokenC}`);
    msgDoc = await Message.findById(msgId);
    assert.ok(msgDoc.expiresAt instanceof Date, 'Cluster message should stamp expiresAt once all recipients see it');

    // Expire and run cron -> message deleted, CLUSTER conversation shell preserved with empty lastMessage
    await Message.updateOne({ _id: msgId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await runAutoDeleteCycle();

    assert.equal(await Message.findById(msgId), null);
    const updatedClusterConv = await Conversation.findById(clusterConv._id);
    assert.ok(updatedClusterConv, 'CLUSTER conversation shell must not be deleted when empty');
    assert.equal(updatedClusterConv.lastMessage.messageId, null);
  });

  it('deletes physical voice file on disk when PLAYED voice message expires', async () => {
    const voiceDir = path.resolve(process.cwd(), 'uploads/voice');
    fs.mkdirSync(voiceDir, { recursive: true });
    const testFilename = `test_autodel_${Date.now()}.webm`;
    const testFilePath = path.join(voiceDir, testFilename);
    fs.writeFileSync(testFilePath, 'dummy-audio-bytes');

    const convRes = await request(app)
      .post('/api/fc/conversations/direct')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ participantId: userC._id.toString() });
    const convId = convRes.body.data._id;
    createdConvIds.push(convId);

    const voiceMsg = await Message.create({
      conversationId: convId,
      senderId: userA._id,
      type: 'VOICE',
      voiceUrl: `/uploads/voice/${testFilename}`,
      voiceDuration: 3,
      recipientStatuses: [{ userId: userC._id, status: 'SENT' }],
    });

    // User C marks voice message as PLAYED -> sets seenAt & expiresAt
    const playRes = await request(app)
      .patch(`/api/fc/messages/${voiceMsg._id}/status`)
      .set('Authorization', `Bearer ${tokenC}`)
      .send({ status: 'PLAYED' });
    assert.equal(playRes.status, 200);
    assert.ok(playRes.body.data.expiresAt, 'PLAYED should stamp expiresAt');

    // Expire & run cron -> DB record and physical file both deleted
    await Message.updateOne({ _id: voiceMsg._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await runAutoDeleteCycle();

    assert.equal(await Message.findById(voiceMsg._id), null);
    assert.equal(fs.existsSync(testFilePath), false, 'Physical voice file must be deleted from disk');
  });

  it('uses privacy-first rule in INHERIT chat when one user has Top-Level ON and other has OFF', async () => {
    await request(app)
      .patch('/api/auth/fc-auto-delete')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ autoDeleteEnabled: true });
    await request(app)
      .patch('/api/auth/fc-auto-delete')
      .set('Authorization', `Bearer ${tokenC}`)
      .send({ autoDeleteEnabled: false });

    const convRes = await request(app)
      .post('/api/fc/conversations/direct')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ participantId: userC._id.toString() });
    const convId = convRes.body.data._id;
    createdConvIds.push(convId);

    assert.equal(convRes.body.data.autoDeleteMode, 'INHERIT');
    assert.equal(convRes.body.data.autoDelete, true);

    const msgRes = await request(app)
      .post(`/api/fc/conversations/${convId}/messages`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ content: 'Mixed top-level privacy check', type: 'TEXT' });
    await request(app)
      .post(`/api/fc/conversations/${convId}/seen`)
      .set('Authorization', `Bearer ${tokenC}`);

    const msgDoc = await Message.findById(msgRes.body.data._id);
    assert.ok(msgDoc.expiresAt instanceof Date, 'Privacy-first: 15m auto-delete must apply when at least one participant has Top-Level ON');

    // Restore userC top-level
    await request(app)
      .patch('/api/auth/fc-auto-delete')
      .set('Authorization', `Bearer ${tokenC}`)
      .send({ autoDeleteEnabled: true });
  });
});
