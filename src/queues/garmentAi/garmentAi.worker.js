const { createWorker } = require('../core/base.worker');
const { GARMENT_AI_QUEUE_NAME } = require('./garmentAi.queue');
const { GARMENT_AI_CONCURRENCY } = require('../../config/env.config');
const WardrobeItem = require('../../modules/wardrobe/wardrobeItem.model');
const { reportItemProgress } = require('../core/itemProgress');

const reportClothProgress = (job, status, progress, errorMessage) =>
  reportItemProgress({
    job,
    model: WardrobeItem,
    itemId: job.data.itemId,
    userId: job.data.userId,
    type: 'cloth',
    event: 'cloth:status',
    status,
    progress,
    errorMessage,
  });

let garmentAiWorker = null;

/**
 * BullMQ Worker Processor for Garment AI 3D Ghost-Mannequin Synthesis
 * @param {Job} job BullMQ Job object
 */
const processGarmentJob = async (job) => {
  const { itemId, userId, file, options } = job.data;
  console.log(`[BullMQ Worker] 🚀 Processing Garment AI Job #${job.id} for Item: ${itemId} (Attempt ${job.attemptsMade + 1}/${job.opts.attempts})`);

  const clothAnalysisService = require('../../modules/clothAnalysis/clothAnalysis.service');
  let progressTimer = null;
  let currentProgress = 35;
  let pipelineRunning = true;

  try {
    await reportClothProgress(job, 'PROCESSING', 10);
    await reportClothProgress(job, 'PROCESSING', 25);
    await reportClothProgress(job, 'PROCESSING', 35);

    // Mirror avatar generation: show estimated progress while the synchronous Python call runs.
    progressTimer = setInterval(() => {
      if (pipelineRunning && currentProgress < 85) {
        currentProgress = Math.min(85, currentProgress + 5);
        reportClothProgress(job, 'PROCESSING', currentProgress).catch(() => {});
      }
    }, 2500);

    // Execute the unified pipeline (Python AI 3D Ghost-Mannequin + Gemini Vision + MongoDB update)
    await clothAnalysisService.runBackgroundClothingPipeline(itemId, userId, file, options);
    pipelineRunning = false;

    const persistedItem = await WardrobeItem.findById(itemId).select('processingStatus failureReason').lean();
    if (persistedItem?.processingStatus === 'FAILED') {
      throw new Error(persistedItem.failureReason || 'Clothing AI processing failed');
    }
    await reportClothProgress(job, 'PROCESSING', 90);
    await reportClothProgress(job, 'COMPLETED', 100, '');
    console.log(`[BullMQ Worker] ✅ Successfully finished Garment AI Job #${job.id} for Item: ${itemId}`);

    return {
      success: true,
      itemId,
      processedAt: new Date().toISOString(),
    };
  } catch (err) {
    pipelineRunning = false;
    console.error(`[BullMQ Worker] ⚠️ Error in Garment AI Job #${job.id}:`, err.message);

    // If this is the final attempt, update database status to FAILED
    const isLastAttempt = job.attemptsMade + 1 >= job.opts.attempts;
    if (isLastAttempt) {
      console.error(`[BullMQ Worker] 🚨 Final attempt failed for Item ${itemId}. Marking status as FAILED in MongoDB.`);
      try {
        await WardrobeItem.findByIdAndUpdate(itemId, {
          processingStatus: 'FAILED',
          processingProgress: 0,
          name: options.name || 'Dress Item',
          category: options.category || 'OTHER',
          failureReason: err.message || 'Background AI diffusion processing failed after 3 retries',
        });
      } catch (dbErr) {
        console.error('[BullMQ Worker] Failed to update item failure status:', dbErr.message);
      }
      await reportClothProgress(job, 'FAILED', 0, err.message || 'Clothing AI processing failed');
    } else {
      await reportClothProgress(job, 'PROCESSING', Math.min(currentProgress, 85));
    }

    // Re-throw so BullMQ triggers retry / backoff schedule
    throw err;
  } finally {
    if (progressTimer) clearInterval(progressTimer);
  }
};

/**
 * Initialize the Garment AI Worker
 */
const initGarmentAiWorker = () => {
  if (garmentAiWorker) return garmentAiWorker;

  const concurrency = parseInt(GARMENT_AI_CONCURRENCY, 10) || 2;
  garmentAiWorker = createWorker(GARMENT_AI_QUEUE_NAME, processGarmentJob, {
    concurrency,
    lockDuration: 180000, // 3 minutes lock for GPU diffusion
  });

  return garmentAiWorker;
};

module.exports = {
  initGarmentAiWorker,
  processGarmentJob,
};
