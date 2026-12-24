const { createWorker } = require('../core/base.worker');
const { UnrecoverableError } = require('bullmq');
const { AI_STYLIST_QUEUE_NAME } = require('./aiStylist.queue');
const AiLook = require('../../modules/aiStylist/aiLook.model');
const { getIO } = require('../../config/socket.config');
const {
  PYTHON_TRYON_TIMEOUT_MS,
  runPythonVirtualTryon,
} = require('../../utils/pythonTryon.helper');

const AI_STYLIST_CONCURRENCY = parseInt(process.env.AI_STYLIST_CONCURRENCY, 10) || 2;

let aiStylistWorker = null;

/**
 * Emit real-time status update via Socket.IO if initialized
 */
const emitLookStatus = (userId, payload) => {
  try {
    const io = getIO();
    io.to(String(userId)).emit('ai-stylist:status', payload);
  } catch {
    // Socket.IO not initialized (e.g., standalone worker or tests)
  }
};

/**
 * BullMQ processor: calls Python /api/virtual-tryon, saves result image, updates AiLook
 */
const processAiStylistJob = async (job) => {
  const {
    lookId, userId, avatarUrl, garmentUrls, occasion, maxCombinations,
    photographyStyle, posePreference, quality, customPrompt, seed, poseUrl, posePrompt,
  } = job.data;

  await AiLook.findByIdAndUpdate(lookId, { status: 'PROCESSING' });
  emitLookStatus(userId, { lookId, status: 'PROCESSING' });
  await job.updateProgress(15);

  try {
    const { savedUrl, pythonJobId, styleNotes } = await runPythonVirtualTryon({
      avatarUrl,
      garmentUrls,
      occasion,
      maxCombinations,
      photographyStyle,
      posePreference,
      quality,
      customPrompt,
      poseUrl,
      posePrompt,
      idempotencyKey: `ai-stylist-${lookId}`,
      ownerId: userId ? String(userId) : '',
      seed,
      outputSubDir: 'ai-stylist',
      outputFilenamePrefix: `look_${lookId}`,
      onProgress: (pct) => job.updateProgress(pct),
    });

    await AiLook.findByIdAndUpdate(lookId, {
      $set: {
        status: 'COMPLETED',
        pythonJobId,
        generatedImageUrl: savedUrl,
        styleNotes,
        errorMessage: '',
        failureStage: '',
        failureDetail: '',
      },
      $unset: { activeUserId: 1 },
    });

    await job.updateProgress(100);
    emitLookStatus(userId, { lookId, status: 'COMPLETED', generatedImageUrl: savedUrl });

    return { success: true, lookId, generatedImageUrl: savedUrl };
  } catch (err) {
    const isLastAttempt = err.noRetry || job.attemptsMade + 1 >= (job.opts?.attempts || 1);
    if (isLastAttempt) {
      await AiLook.findByIdAndUpdate(lookId, {
        $set: {
          status: 'FAILED',
          errorMessage: err.message || 'Virtual try-on generation failed',
          failureStage: err.stage || 'python_tryon',
          failureDetail: err.failureDetail || '',
        },
        $unset: { activeUserId: 1 },
      });
      emitLookStatus(userId, {
        lookId,
        status: 'FAILED',
        errorMessage: err.message || 'Virtual try-on generation failed',
      });
    }
    if (err.noRetry) throw new UnrecoverableError(err.message || 'Try-on output was rejected by quality review');
    throw err;
  }
};

const initAiStylistWorker = () => {
  if (!aiStylistWorker) {
    aiStylistWorker = createWorker(AI_STYLIST_QUEUE_NAME, processAiStylistJob, {
      concurrency: AI_STYLIST_CONCURRENCY,
      lockDuration: PYTHON_TRYON_TIMEOUT_MS,
    });
  }
  return aiStylistWorker;
};

module.exports = {
  initAiStylistWorker,
  processAiStylistJob,
};
