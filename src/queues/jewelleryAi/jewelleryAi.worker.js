const { createWorker } = require('../core/base.worker');
const { JEWELLERY_AI_QUEUE_NAME } = require('./jewelleryAi.queue');
const Jewellery = require('../../modules/jewellery/item/jewellery.model');
const { reportItemProgress } = require('../core/itemProgress');

const reportJewelleryProgress = (job, status, progress, errorMessage) =>
  reportItemProgress({
    job,
    model: Jewellery,
    itemId: job.data.itemId,
    userId: job.data.userId,
    type: 'jewellery',
    event: 'jewellery:status',
    status,
    progress,
    errorMessage,
  });

let jewelleryAiWorker = null;

/**
 * BullMQ processor: picks up each jewellery job and runs the AI pipeline.
 */
const processJewelleryJob = async (job) => {
  const { itemId, userId, file, options } = job.data;
  console.log(`[BullMQ Worker] 🚀 Jewellery Job #${job.id} — Item: ${itemId} (Attempt ${job.attemptsMade + 1}/${job.opts.attempts})`);

  const { runBackgroundJewelleryPipeline } = require('../../modules/jewellery/analysis/jewelleryAnalysis.service');
  let progressTimer = null;
  let currentProgress = 35;
  let pipelineRunning = true;

  try {
    await reportJewelleryProgress(job, 'PROCESSING', 10);
    await reportJewelleryProgress(job, 'PROCESSING', 25);
    await reportJewelleryProgress(job, 'PROCESSING', 35);

    // Mirror avatar generation: estimate progress while the synchronous Python call runs.
    progressTimer = setInterval(() => {
      if (pipelineRunning && currentProgress < 85) {
        currentProgress = Math.min(85, currentProgress + 5);
        reportJewelleryProgress(job, 'PROCESSING', currentProgress).catch(() => {});
      }
    }, 2500);

    await runBackgroundJewelleryPipeline(itemId, userId, file, options || {});
    pipelineRunning = false;
    const persistedItem = await Jewellery.findById(itemId).select('processingStatus processingFailureReason').lean();
    if (persistedItem?.processingStatus === 'FAILED') {
      throw new Error(persistedItem.processingFailureReason || 'Jewellery AI processing failed');
    }
    await reportJewelleryProgress(job, 'PROCESSING', 90);
    await reportJewelleryProgress(job, 'COMPLETED', 100, '');
    console.log(`[BullMQ Worker] ✅ Jewellery Job #${job.id} done — Item: ${itemId}`);
    return { success: true, itemId, processedAt: new Date().toISOString() };
  } catch (err) {
    pipelineRunning = false;
    console.error(`[BullMQ Worker] ⚠️ Jewellery Job #${job.id} error:`, err.message);

    // Mark FAILED in DB only after all retries exhausted
    if (job.attemptsMade + 1 >= job.opts.attempts) {
      console.error(`[BullMQ Worker] 🚨 Jewellery Item ${itemId} exhausted all retries — marking FAILED`);
      await Jewellery.findByIdAndUpdate(itemId, {
        processingStatus:        'FAILED',
        processingProgress:      0,
        processingFailureReason: err.message || 'AI pipeline failed after 3 retries',
      }).catch(() => {});
      await reportJewelleryProgress(job, 'FAILED', 0, err.message || 'Jewellery AI processing failed');
    } else {
      await reportJewelleryProgress(job, 'PROCESSING', Math.min(currentProgress, 85));
    }

    throw err; // re-throw so BullMQ schedules retry / backoff
  } finally {
    if (progressTimer) clearInterval(progressTimer);
  }
};

/**
 * Start the jewellery AI worker. Called once at app startup.
 */
const initJewelleryAiWorker = () => {
  if (jewelleryAiWorker) return jewelleryAiWorker;

  jewelleryAiWorker = createWorker(JEWELLERY_AI_QUEUE_NAME, processJewelleryJob, {
    concurrency:  parseInt(process.env.JEWELLERY_AI_CONCURRENCY, 10) || 2,
    lockDuration: 960_000, // 16 min — covers 15 min native 2048x2048 Qwen GPU generation + Gemini round-trip
  });

  return jewelleryAiWorker;
};

module.exports = { initJewelleryAiWorker, processJewelleryJob };
