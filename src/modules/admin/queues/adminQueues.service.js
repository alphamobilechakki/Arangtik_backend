const mongoose = require('mongoose');
const { getActiveQueues } = require('../../../queues/core/base.queue');
const { getActiveWorkers } = require('../../../queues/core/base.worker');
const { isRedisAvailable } = require('../../../config/redis.config');
const User = require('../../auth/user.model');
const ApiError = require('../../../utils/apiError');
const { getIO } = require('../../../config/socket.config');

const VALID_STATES = new Set(['active', 'waiting', 'delayed', 'failed', 'completed']);

const QUEUE_META = {
  'avatar-ai-queue': {
    label: 'Avatar AI',
    describe: (data = {}) => {
      const style = data.style || 'vector_art';
      const file = data.filename ? ` — ${data.filename}` : '';
      return `Stylized Avatar (${style})${file}`;
    },
    entityId: (data = {}) => data.userId || null,
  },
  'garment-ai-queue': {
    label: 'Garment AI',
    describe: (data = {}) => {
      const mode = data.options?.mode ? ` (${data.options.mode})` : '';
      const file = data.file?.originalname || data.file?.filename || data.itemId || '';
      return `3D Ghost-Mannequin${mode}${file ? ` — ${file}` : ''}`;
    },
    entityId: (data = {}) => data.itemId || null,
  },
  'jewellery-ai-queue': {
    label: 'Jewellery AI',
    describe: (data = {}) => {
      const file = data.file?.originalname || data.file?.filename || data.itemId || '';
      return `Jewellery BG & Analysis${file ? ` — ${file}` : ''}`;
    },
    entityId: (data = {}) => data.itemId || null,
  },
  'ai-stylist-queue': {
    label: 'AI Stylist',
    describe: (data = {}) => `Virtual Try-On Look (${data.occasion || 'smart_casual'})`,
    entityId: (data = {}) => data.lookId || null,
  },
  'ai-suggestion-queue': {
    label: 'AI Suggestion',
    describe: (data = {}) => `Suggestion Try-On (${data.occasion || 'smart_casual'})`,
    entityId: (data = {}) => data.suggestionId || null,
  },
  'notification-queue': {
    label: 'Notifications',
    describe: (data = {}, jobName = '') => {
      if (jobName === 'dispatch-broadcast' || data.campaignId) {
        return `Broadcast Campaign #${data.campaignId || ''}`.trim();
      }
      return data.title ? `Push: ${data.title}` : 'Push Notification';
    },
    entityId: (data = {}) => data.campaignId || data.userId || null,
  },
};

/**
 * Strip internal server disk paths from job payload before sending to Admin UI.
 */
const sanitizeJobData = (data) => {
  if (!data || typeof data !== 'object') return {};
  const { filePath, file, ...rest } = data;
  if (file && typeof file === 'object') {
    const { path: _internalPath, ...safeFile } = file;
    return { ...rest, file: safeFile };
  }
  return rest;
};

const normalizeProgress = (progress) => {
  if (typeof progress === 'number' && Number.isFinite(progress)) {
    return Math.max(0, Math.min(100, Math.round(progress)));
  }
  return 0;
};

const toIso = (ms) => (ms ? new Date(ms).toISOString() : null);

/**
 * Fetch per-queue summary counts and normalized job list in one call.
 */
const getQueuesSnapshot = async ({
  queue = 'all',
  state = 'active,waiting,delayed,failed',
  search = '',
  limit = 50,
} = {}) => {
  const emptyTotals = { active: 0, waiting: 0, delayed: 0, failed: 0, completed: 0 };

  if (!isRedisAvailable()) {
    return {
      redisConnected: false,
      totals: emptyTotals,
      queues: [],
      jobs: [],
    };
  }

  const activeQueues = getActiveQueues();
  const activeWorkers = getActiveWorkers();

  const requestedStates = String(state)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => VALID_STATES.has(s));
  const statesToFetch = requestedStates.length ? requestedStates : ['active', 'waiting', 'delayed', 'failed'];
  const parsedLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));

  const queueEntries = Array.from(activeQueues.entries());
  const targetQueueEntries =
    queue && queue !== 'all'
      ? queueEntries.filter(([name]) => name === queue)
      : queueEntries;

  // 1. Fetch counts for all queues in parallel
  const queueSummaries = await Promise.all(
    queueEntries.map(async ([name, q]) => {
      const counts = await q.getJobCounts('active', 'waiting', 'delayed', 'failed', 'completed');
      const meta = QUEUE_META[name] || { label: name };
      return {
        name,
        label: meta.label,
        workerActive: activeWorkers.has(name),
        counts: {
          active: counts.active || 0,
          waiting: counts.waiting || 0,
          delayed: counts.delayed || 0,
          failed: counts.failed || 0,
          completed: counts.completed || 0,
        },
      };
    })
  );

  const totals = queueSummaries.reduce(
    (acc, q) => ({
      active: acc.active + q.counts.active,
      waiting: acc.waiting + q.counts.waiting,
      delayed: acc.delayed + q.counts.delayed,
      failed: acc.failed + q.counts.failed,
      completed: acc.completed + q.counts.completed,
    }),
    { ...emptyTotals }
  );

  // 2. Fetch jobs for target queue(s) with bounded range
  const rawJobLists = await Promise.all(
    targetQueueEntries.map(async ([queueName, q]) => {
      const jobs = await q.getJobs(statesToFetch, 0, parsedLimit - 1, false);
      const states = await Promise.all(jobs.map((j) => j.getState()));
      return jobs.map((job, idx) => ({ queueName, job, state: states[idx] }));
    })
  );

  const flatJobs = rawJobLists.flat();

  // 3. Batch-hydrate User details in a single MongoDB query
  const userIds = Array.from(
    new Set(
      flatJobs
        .map(({ job }) => job.data?.userId)
        .filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)))
        .map((id) => String(id))
    )
  );

  const usersById = new Map();
  if (userIds.length > 0) {
    const users = await User.find({ _id: { $in: userIds } })
      .select('_id name phone')
      .lean();
    for (const u of users) {
      usersById.set(String(u._id), {
        _id: String(u._id),
        name: u.name || 'Unnamed User',
        phone: u.phone || '',
      });
    }
  }

  // 4. Normalize and filter
  const searchLower = String(search || '').trim().toLowerCase();

  let normalizedJobs = flatJobs.map(({ queueName, job, state: jobState }) => {
    const meta = QUEUE_META[queueName] || { label: queueName, describe: () => job.name, entityId: () => null };
    const data = job.data || {};
    const uid = data.userId ? String(data.userId) : null;
    const requestedBy = uid
      ? usersById.get(uid) || { _id: uid, name: 'Unknown User', phone: '' }
      : { _id: null, name: 'System', phone: '' };

    return {
      id: String(job.id),
      queueName,
      queueLabel: meta.label,
      name: job.name,
      state: jobState,
      forWhat: meta.describe(data, job.name),
      entityId: meta.entityId(data) ? String(meta.entityId(data)) : null,
      requestedBy,
      progress: jobState === 'completed' ? 100 : normalizeProgress(job.progress),
      attemptsMade: job.attemptsMade || 0,
      maxAttempts: job.opts?.attempts || 1,
      timestamps: {
        enqueuedAt: toIso(job.timestamp),
        processedAt: toIso(job.processedOn),
        finishedAt: toIso(job.finishedOn),
      },
      failedReason: job.failedReason || '',
      data: sanitizeJobData(data),
    };
  });

  if (searchLower) {
    normalizedJobs = normalizedJobs.filter((j) =>
      [
        j.id,
        j.queueName,
        j.queueLabel,
        j.forWhat,
        j.entityId,
        j.requestedBy?.name,
        j.requestedBy?.phone,
        j.requestedBy?._id,
      ]
        .filter(Boolean)
        .some((val) => String(val).toLowerCase().includes(searchLower))
    );
  }

  normalizedJobs.sort((a, b) => {
    const ta = a.timestamps.enqueuedAt ? new Date(a.timestamps.enqueuedAt).getTime() : 0;
    const tb = b.timestamps.enqueuedAt ? new Date(b.timestamps.enqueuedAt).getTime() : 0;
    return tb - ta;
  });

  return {
    redisConnected: true,
    totals,
    queues: queueSummaries,
    jobs: normalizedJobs.slice(0, parsedLimit),
  };
};

const getQueueAndJob = async (queueName, jobId) => {
  if (!isRedisAvailable()) {
    throw new ApiError(503, 'Redis is currently offline');
  }
  const queue = getActiveQueues().get(queueName);
  if (!queue) {
    throw new ApiError(404, `Queue "${queueName}" not found`);
  }
  const job = await queue.getJob(jobId);
  if (!job) {
    throw new ApiError(404, `Job "${jobId}" not found in "${queueName}"`);
  }
  return { queue, job };
};

/**
 * Retry a failed BullMQ job.
 */
const retryJob = async (queueName, jobId) => {
  const { job } = await getQueueAndJob(queueName, jobId);
  const state = await job.getState();

  if (state !== 'failed') {
    throw new ApiError(400, `Only failed jobs can be retried (current state: ${state})`);
  }

  await job.retry();
  return { id: String(job.id), queueName, retried: true };
};

/**
 * Remove a non-active BullMQ job and sync User.avatarStatus if it belongs to avatar-ai-queue.
 */
const removeJob = async (queueName, jobId) => {
  const { job } = await getQueueAndJob(queueName, jobId);
  const state = await job.getState();

  if (state === 'active') {
    throw new ApiError(409, 'Active job is locked by a worker and cannot be removed directly');
  }

  const userId = job.data?.userId ? String(job.data.userId) : null;
  await job.remove();

  // If this was an avatar generation job, close any stuck processing UI on the user's account
  if (queueName === 'avatar-ai-queue' && userId && mongoose.Types.ObjectId.isValid(userId)) {
    const user = await User.findById(userId).select('_id avatar avatarStatus');
    if (user && (user.avatarStatus === 'PENDING' || user.avatarStatus === 'PROCESSING')) {
      const nextStatus = user.avatar ? 'COMPLETED' : 'NONE';
      const nextProgress = user.avatar ? 100 : 0;
      await User.findByIdAndUpdate(userId, {
        avatarStatus: nextStatus,
        avatarProgress: nextProgress,
        avatarError: '',
      });
      try {
        getIO().to(userId).emit('avatar:status', {
          status: nextStatus,
          progress: nextProgress,
        });
      } catch {
        // Socket.IO not initialized
      }
    }
  }

  return { id: String(job.id), queueName, removed: true };
};

module.exports = {
  getQueuesSnapshot,
  retryJob,
  removeJob,
};
