const NotificationCampaign = require('../modules/notification/campaign.model');
const { enqueueBroadcastJob } = require('../queues/notification/notification.queue');

const POLL_INTERVAL_MS = 30 * 1000; // Check every 30 seconds
let schedulerInterval = null;
let isRunningCycle = false;

/**
 * Find and dispatch all due SCHEDULED broadcast campaigns atomically.
 * Uses findOneAndUpdate to prevent duplicate execution across multiple instances.
 */
const runBroadcastSchedulerCycle = async () => {
  if (isRunningCycle) return { processed: 0 };
  isRunningCycle = true;

  let processed = 0;

  try {
    const now = new Date();
    const dueCampaigns = await NotificationCampaign.find({
      status: 'SCHEDULED',
      scheduledAt: { $ne: null, $lte: now },
    })
      .select('_id title scheduledAt')
      .sort({ scheduledAt: 1 })
      .limit(20)
      .lean();

    for (const candidate of dueCampaigns) {
      // Atomically claim the campaign so no other worker/instance processes it twice
      const claimed = await NotificationCampaign.findOneAndUpdate(
        { _id: candidate._id, status: 'SCHEDULED' },
        { $set: { status: 'QUEUED' } },
        { new: true }
      );

      if (!claimed) continue;

      try {
        await enqueueBroadcastJob(claimed._id);
        processed++;
        console.log(
          `[BroadcastScheduler]: Dispatched scheduled campaign "${claimed.title}" (${claimed._id})`
        );
      } catch (enqueueErr) {
        console.error(
          `[BroadcastScheduler Error] (${claimed._id}):`,
          enqueueErr.message
        );
        await NotificationCampaign.updateOne(
          { _id: claimed._id },
          { $set: { status: 'FAILED', failureReason: enqueueErr.message } }
        ).catch(() => {});
      }
    }
  } catch (err) {
    console.error('[BroadcastScheduler Cycle Error]:', err.message);
  } finally {
    isRunningCycle = false;
  }

  return { processed };
};

/**
 * Start the recurring Broadcast Scheduler background job
 */
const startBroadcastSchedulerCron = () => {
  if (schedulerInterval) return;
  schedulerInterval = setInterval(runBroadcastSchedulerCycle, POLL_INTERVAL_MS);
  if (typeof schedulerInterval.unref === 'function') {
    schedulerInterval.unref();
  }
  console.log('⏰ [BroadcastScheduler] Scheduled notification cron started (30s interval).');
};

/**
 * Stop the Broadcast Scheduler cleanly on server shutdown
 */
const stopBroadcastSchedulerCron = () => {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
  }
};

module.exports = {
  runBroadcastSchedulerCycle,
  startBroadcastSchedulerCron,
  stopBroadcastSchedulerCron,
};
