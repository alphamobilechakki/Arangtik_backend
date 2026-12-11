const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
const { createWorker } = require('../core/base.worker');
const { AVATAR_AI_QUEUE_NAME } = require('./avatarAi.queue');
const User = require('../../modules/auth/user.model');
const { getIO } = require('../../config/socket.config');

const AVATAR_AI_SERVICE_URL =
  process.env.AVATAR_AI_SERVICE_URL || 'http://127.0.0.1:8000';

const AVATAR_AI_TIMEOUT_MS =
  parseInt(process.env.AVATAR_AI_TIMEOUT_MS, 10) || 180_000; // 3 min

let avatarAiWorker = null;

/**
 * Emit real-time avatar generation status/progress via Socket.IO if initialized
 */
const emitAvatarStatus = (userId, payload) => {
  try {
    getIO().to(String(userId)).emit('avatar:status', payload);
  } catch {
    // Socket.IO not initialized (e.g., standalone worker or tests)
  }
};

/**
 * Update BullMQ job progress, persist status/progress on User, and notify client via Socket.IO
 */
const reportProgress = async (job, userId, status, progress, extra = {}) => {
  const { errorMessage, avatar, ...userUpdates } = extra;
  await job.updateProgress(progress);

  const dbUpdate = {
    avatarStatus: status,
    avatarProgress: progress,
    ...userUpdates,
  };
  if (avatar !== undefined) dbUpdate.avatar = avatar;
  if (errorMessage !== undefined) dbUpdate.avatarError = errorMessage;

  await User.findByIdAndUpdate(userId, dbUpdate);
  emitAvatarStatus(userId, {
    status,
    progress,
    ...(avatar !== undefined ? { avatar } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  });
};

const cleanupTempFile = (filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlink(filePath, () => {});
  }
};

/**
 * BullMQ processor: sends the uploaded photo to the Python avatar service
 * and saves the returned stylized avatar_url back to user.avatar.
 *
 * @param {Job} job BullMQ Job object
 */
const processAvatarJob = async (job) => {
  const {
    userId,
    filePath,
    filename,
    mimetype,
    style,
    haloColor,
    doodleAccent,
    quality,
    customPrompt,
  } = job.data;

  console.log(
    `[BullMQ Worker] 🚀 Avatar AI Job #${job.id} — User: ${userId} (Attempt ${job.attemptsMade + 1}/${job.opts.attempts})`
  );

  await reportProgress(job, userId, 'PROCESSING', 10, { errorMessage: '' });

  // --- Verify the file still exists on disk ---
  if (!filePath || !fs.existsSync(filePath)) {
    const errMsg = 'Uploaded avatar file not found on server';
    console.warn(`[BullMQ Worker] ⚠️ Avatar file not found at "${filePath}" for User ${userId}.`);
    await reportProgress(job, userId, 'FAILED', 0, { errorMessage: errMsg });
    return { success: false, reason: 'file_not_found', userId };
  }

  await reportProgress(job, userId, 'PROCESSING', 25);

  // --- Build multipart/form-data request to Python service ---
  const form = new FormData();
  form.append('file', fs.createReadStream(filePath), {
    filename: filename || path.basename(filePath),
    contentType: mimetype || 'image/jpeg',
  });

  if (style)        form.append('style', style);
  if (haloColor)    form.append('halo_color', haloColor);
  if (doodleAccent) form.append('doodle_accent', doodleAccent);
  form.append('quality', quality || 'standard');
  form.append('response_format', 'json');
  form.append('include_base64', 'false');
  if (customPrompt) form.append('custom_prompt', customPrompt);

  await reportProgress(job, userId, 'PROCESSING', 35);

  let avatarUrl;
  let currentProgress = 35;
  let progressTimer = null;

  try {
    // Smoothly advance progress while Python GPU service generates the avatar
    progressTimer = setInterval(() => {
      if (currentProgress < 85) {
        currentProgress = Math.min(85, currentProgress + 5);
        reportProgress(job, userId, 'PROCESSING', currentProgress).catch(() => {});
      }
    }, 2500);

    const response = await axios.post(
      `${AVATAR_AI_SERVICE_URL.replace(/\/+$/, '')}/api/generate-avatar`,
      form,
      {
        headers: form.getHeaders(),
        timeout: AVATAR_AI_TIMEOUT_MS,
        onUploadProgress: (evt) => {
          if (evt.total && currentProgress < 45) {
            const uploadPct = 35 + Math.round((evt.loaded / evt.total) * 10);
            if (uploadPct > currentProgress) {
              currentProgress = uploadPct;
              reportProgress(job, userId, 'PROCESSING', currentProgress).catch(() => {});
            }
          }
        },
      }
    );

    avatarUrl = response.data?.avatar_url;

    if (!avatarUrl) {
      throw new Error('Python service returned no avatar_url');
    }

    console.log(
      `[BullMQ Worker] 🎨 Avatar generated for User ${userId}: ${avatarUrl}`
    );
  } catch (err) {
    console.error(
      `[BullMQ Worker] ⚠️ Avatar AI call failed for User ${userId}:`,
      err.message
    );

    const isLastAttempt = job.attemptsMade + 1 >= (job.opts?.attempts || 1);
    if (isLastAttempt) {
      cleanupTempFile(filePath);
      await reportProgress(job, userId, 'FAILED', 0, {
        errorMessage: err.message || 'Avatar generation failed',
      });
    }

    throw err; // re-throw -> BullMQ schedules next retry
  } finally {
    if (progressTimer) {
      clearInterval(progressTimer);
    }
  }

  await reportProgress(job, userId, 'PROCESSING', 90);

  // --- Save only the AI-generated avatar URL to MongoDB ---
  try {
    await reportProgress(job, userId, 'COMPLETED', 100, {
      avatar: avatarUrl,
      errorMessage: '',
    });
    cleanupTempFile(filePath);
    console.log(
      `[BullMQ Worker] ✅ Avatar AI Job #${job.id} complete — User ${userId} avatar updated.`
    );
  } catch (dbErr) {
    console.error(
      `[BullMQ Worker] ❌ Failed to save avatar_url to DB for User ${userId}:`,
      dbErr.message
    );
    throw dbErr; // allow BullMQ to retry saving
  }

  return {
    success: true,
    userId,
    avatarUrl,
    processedAt: new Date().toISOString(),
  };
};

/**
 * Start the Avatar AI worker. Called once at app startup.
 */
const initAvatarAiWorker = () => {
  if (avatarAiWorker) return avatarAiWorker;

  avatarAiWorker = createWorker(AVATAR_AI_QUEUE_NAME, processAvatarJob, {
    concurrency: parseInt(process.env.AVATAR_AI_CONCURRENCY, 10) || 2,
    lockDuration: 240_000, // 4 min — covers Python GPU queue time
  });

  return avatarAiWorker;
};

module.exports = { initAvatarAiWorker, processAvatarJob };
