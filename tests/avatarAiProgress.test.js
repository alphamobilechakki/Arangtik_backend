const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const axios = require('axios');
const mongoose = require('mongoose');

const User = require('../src/modules/auth/user.model');
const authService = require('../src/modules/auth/auth.service');
const queues = require('../src/queues');
const { processAvatarJob } = require('../src/queues/avatarAi/avatarAi.worker');

describe('Avatar AI Progress & Generated-Only Storage', () => {
  let tempFiles = [];
  let origUserFindById;
  let origUserFindByIdAndUpdate;
  let origAxiosPost;
  let origEnqueueAvatarJob;

  beforeEach(() => {
    origUserFindById = User.findById;
    origUserFindByIdAndUpdate = User.findByIdAndUpdate;
    origAxiosPost = axios.post;
    origEnqueueAvatarJob = queues.enqueueAvatarJob;
  });

  afterEach(() => {
    User.findById = origUserFindById;
    User.findByIdAndUpdate = origUserFindByIdAndUpdate;
    axios.post = origAxiosPost;
    queues.enqueueAvatarJob = origEnqueueAvatarJob;

    for (const f of tempFiles) {
      if (fs.existsSync(f)) {
        fs.unlinkSync(f);
      }
    }
    tempFiles = [];
  });

  const createTempImage = (name = 'raw-avatar.png') => {
    const filePath = path.join(os.tmpdir(), `arangtik-test-${Date.now()}-${name}`);
    fs.writeFileSync(
      filePath,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      )
    );
    tempFiles.push(filePath);
    return filePath;
  };

  it('1. User model has avatarStatus, avatarProgress, and avatarError defaults', () => {
    const user = new User({ phone: '+919999000011', name: 'Test User' });
    assert.equal(user.avatar, '');
    assert.equal(user.avatarStatus, 'NONE');
    assert.equal(user.avatarProgress, 0);
    assert.equal(user.avatarError, '');
  });

  it('2. updateAvatar(file) does NOT save raw image to user.avatar and sets PENDING + 0%', async () => {
    const filePath = createTempImage('raw-upload.png');
    const userId = new mongoose.Types.ObjectId();

    let savedUserState = null;
    const fakeUser = {
      _id: userId,
      name: 'Test User',
      phone: '+919999000011',
      avatar: 'https://bg.arangtik.com/generated/old-avatar.png',
      profileImage: '',
      avatarStatus: 'COMPLETED',
      avatarProgress: 100,
      avatarError: '',
      async save() {
        savedUserState = {
          avatar: this.avatar,
          avatarStatus: this.avatarStatus,
          avatarProgress: this.avatarProgress,
          avatarError: this.avatarError,
        };
        return this;
      },
    };

    User.findById = async () => fakeUser;

    let enqueuedPayload = null;
    queues.enqueueAvatarJob = async (payload) => {
      enqueuedPayload = payload;
      return { id: `avatar-${userId}` };
    };

    const result = await authService.updateAvatar(userId.toString(), null, {
      path: filePath,
      filename: 'raw-upload.png',
      originalname: 'raw-upload.png',
      mimetype: 'image/png',
    });

    assert.equal(result.aiProcessing, true);
    assert.equal(result.avatarStatus, 'PENDING');
    assert.equal(result.avatarProgress, 0);
    // Must keep previous generated avatar (never overwrite with raw /uploads/raw-upload.png)
    assert.equal(result.avatar, 'https://bg.arangtik.com/generated/old-avatar.png');
    assert.equal(savedUserState.avatar, 'https://bg.arangtik.com/generated/old-avatar.png');
    assert.equal(savedUserState.avatarStatus, 'PENDING');
    assert.equal(savedUserState.avatarProgress, 0);

    assert.ok(enqueuedPayload);
    assert.equal(enqueuedPayload.userId, userId.toString());
    assert.equal(enqueuedPayload.originalAvatarUrl, undefined);
  });

  it('3. getAvatar returns avatarStatus, avatarProgress, and avatarError', async () => {
    const userId = new mongoose.Types.ObjectId();
    User.findById = () => ({
      select: async () => ({
        _id: userId,
        name: 'Test User',
        phone: '+919999000011',
        avatar: '',
        profileImage: '',
        avatarStatus: 'PROCESSING',
        avatarProgress: 65,
        avatarError: '',
      }),
    });

    const result = await authService.getAvatar(userId.toString());
    assert.equal(result.avatar, '');
    assert.equal(result.avatarStatus, 'PROCESSING');
    assert.equal(result.avatarProgress, 65);
    assert.equal(result.avatarError, '');
  });

  it('4. processAvatarJob reports percentage milestones, saves Python avatar_url, and deletes raw temp file', async () => {
    const filePath = createTempImage('worker-input.png');
    const userId = new mongoose.Types.ObjectId().toString();
    const generatedUrl = 'https://bg.arangtik.com/outputs/avatar_stylized_123.png';

    const dbUpdates = [];
    User.findByIdAndUpdate = async (id, update) => {
      dbUpdates.push({ id, ...update });
      return { _id: id, ...update };
    };

    axios.post = async (url) => {
      assert.ok(url.endsWith('/api/generate-avatar'));
      return { data: { avatar_url: generatedUrl } };
    };

    const jobProgressLog = [];
    const fakeJob = {
      id: `avatar-${userId}`,
      attemptsMade: 0,
      opts: { attempts: 3 },
      data: {
        userId,
        filePath,
        filename: 'worker-input.png',
        mimetype: 'image/png',
      },
      async updateProgress(pct) {
        jobProgressLog.push(pct);
      },
    };

    const result = await processAvatarJob(fakeJob);

    assert.equal(result.success, true);
    assert.equal(result.avatarUrl, generatedUrl);

    // Progress milestones recorded in ascending order ending at 100
    assert.deepEqual(jobProgressLog, [10, 25, 35, 90, 100]);

    // Final DB update sets COMPLETED + 100% + Python-generated avatar URL
    const finalUpdate = dbUpdates[dbUpdates.length - 1];
    assert.equal(finalUpdate.avatarStatus, 'COMPLETED');
    assert.equal(finalUpdate.avatarProgress, 100);
    assert.equal(finalUpdate.avatar, generatedUrl);

    // Temp raw file should be deleted
    assert.equal(fs.existsSync(filePath), false);
  });

  it('5. processAvatarJob marks FAILED on final retry without saving raw image', async () => {
    const filePath = createTempImage('worker-fail.png');
    const userId = new mongoose.Types.ObjectId().toString();

    const dbUpdates = [];
    User.findByIdAndUpdate = async (id, update) => {
      dbUpdates.push({ id, ...update });
      return { _id: id, ...update };
    };

    axios.post = async () => {
      throw new Error('Python GPU timeout');
    };

    const fakeJob = {
      id: `avatar-${userId}`,
      attemptsMade: 2, // 3rd attempt out of 3 -> final attempt
      opts: { attempts: 3 },
      data: {
        userId,
        filePath,
        filename: 'worker-fail.png',
        mimetype: 'image/png',
      },
      async updateProgress() {},
    };

    await assert.rejects(() => processAvatarJob(fakeJob), /Python GPU timeout/);

    const finalUpdate = dbUpdates[dbUpdates.length - 1];
    assert.equal(finalUpdate.avatarStatus, 'FAILED');
    assert.equal(finalUpdate.avatarProgress, 0);
    assert.equal(finalUpdate.avatarError, 'Python GPU timeout');
    assert.equal(finalUpdate.avatar, undefined); // never overwrote user.avatar with raw image

    // Temp raw file should be deleted
    assert.equal(fs.existsSync(filePath), false);
  });
});
