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
const Cluster = require('../src/modules/frequentConnect/cluster/cluster.model');
const Conversation = require('../src/modules/frequentConnect/conversation/conversation.model');
const { UPLOAD_DIR } = require('../src/middlewares/upload.middleware');

// Minimal valid 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

describe('Frequent Connect: Cluster profileImage APIs', () => {
  let userA;
  let userB;
  let tokenA;
  let tokenB;
  const createdClusterIds = [];
  const createdConvIds = [];
  const uploadedFiles = [];

  before(async () => {
    await mongoose.connect(MONGODB_URI);
    const stamp = `${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 100)}`;
    userA = await User.create({ name: `ClusterImgA ${stamp}`, phone: `98110${stamp}`, role: 'user' });
    userB = await User.create({ name: `ClusterImgB ${stamp}`, phone: `98220${stamp}`, role: 'user' });
    tokenA = jwt.sign({ id: userA._id.toString(), phone: userA.phone, role: 'user' }, JWT_SECRET);
    tokenB = jwt.sign({ id: userB._id.toString(), phone: userB.phone, role: 'user' }, JWT_SECRET);
  });

  after(async () => {
    await Conversation.deleteMany({ _id: { $in: createdConvIds } });
    await Cluster.deleteMany({ _id: { $in: createdClusterIds } });
    await User.deleteMany({ _id: { $in: [userA._id, userB._id] } });

    for (const filePath of uploadedFiles) {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }

    await mongoose.disconnect();
  });

  it('POST /api/fc/clusters creates a cluster with a JSON profileImage URL', async () => {
    const res = await request(app)
      .post('/api/fc/clusters')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        name: 'Tini Tini Talks JSON',
        type: 'FRIENDS',
        profileImage: 'https://api.arangtik.com/uploads/sample_group.png',
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.name, 'Tini Tini Talks JSON');
    assert.equal(res.body.data.profileImage, 'https://api.arangtik.com/uploads/sample_group.png');

    createdClusterIds.push(res.body.data._id);
    if (res.body.data.conversationId) {
      createdConvIds.push(res.body.data.conversationId);
    }
  });

  it('POST /api/fc/clusters creates a cluster with multipart profileImage file upload', async () => {
    const res = await request(app)
      .post('/api/fc/clusters')
      .set('Authorization', `Bearer ${tokenA}`)
      .field('name', 'Tini Tini Talks Upload')
      .field('type', 'FAMILY')
      .attach('profileImage', TINY_PNG, { filename: 'group-avatar.png', contentType: 'image/png' });

    assert.equal(res.status, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.name, 'Tini Tini Talks Upload');
    assert.ok(
      res.body.data.profileImage.includes('/uploads/img_'),
      `Expected uploaded URL, got: ${res.body.data.profileImage}`
    );

    const filename = path.basename(res.body.data.profileImage);
    uploadedFiles.push(path.join(UPLOAD_DIR, filename));
    createdClusterIds.push(res.body.data._id);
    if (res.body.data.conversationId) {
      createdConvIds.push(res.body.data.conversationId);
    }
  });

  it('PUT /api/fc/clusters/:id updates profileImage via multipart upload and clears it via JSON', async () => {
    const createRes = await request(app)
      .post('/api/fc/clusters')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'Tini Tini Update Test', type: 'CUSTOM' });

    assert.equal(createRes.status, 201);
    const clusterId = createRes.body.data._id;
    createdClusterIds.push(clusterId);
    if (createRes.body.data.conversationId) {
      createdConvIds.push(createRes.body.data.conversationId);
    }
    assert.equal(createRes.body.data.profileImage, '');

    // Update via multipart 'image' field
    const uploadRes = await request(app)
      .put(`/api/fc/clusters/${clusterId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .field('name', 'Tini Tini Updated')
      .attach('image', TINY_PNG, { filename: 'updated-group.png', contentType: 'image/png' });

    assert.equal(uploadRes.status, 200);
    assert.equal(uploadRes.body.success, true);
    assert.equal(uploadRes.body.data.name, 'Tini Tini Updated');
    assert.ok(
      uploadRes.body.data.profileImage.includes('/uploads/img_'),
      `Expected uploaded URL, got: ${uploadRes.body.data.profileImage}`
    );
    uploadedFiles.push(path.join(UPLOAD_DIR, path.basename(uploadRes.body.data.profileImage)));

    // Clear profileImage via JSON
    const clearRes = await request(app)
      .put(`/api/fc/clusters/${clusterId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ profileImage: '' });

    assert.equal(clearRes.status, 200);
    assert.equal(clearRes.body.data.profileImage, '');

    // Non-admin userB should be rejected with 403
    const forbiddenRes = await request(app)
      .put(`/api/fc/clusters/${clusterId}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ profileImage: 'https://example.com/hack.png' });

    assert.equal(forbiddenRes.status, 403);
  });
});
