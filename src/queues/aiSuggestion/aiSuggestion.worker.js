const { createWorker } = require('../core/base.worker');
const { AI_SUGGESTION_QUEUE_NAME } = require('./aiSuggestion.queue');
const AiSuggestion = require('../../modules/aiSuggestion/aiSuggestion.model');
const { getIO } = require('../../config/socket.config');
const {
  PYTHON_TRYON_TIMEOUT_MS,
  runPythonVirtualTryon,
} = require('../../utils/pythonTryon.helper');

const AI_SUGGESTION_CONCURRENCY = parseInt(process.env.AI_SUGGESTION_CONCURRENCY, 10) || 2;

let aiSuggestionWorker = null;

/**
 * Emit real-time status update via Socket.IO if initialized
 */
const emitSuggestionStatus = (userId, payload) => {
  try {
    const io = getIO();
    io.to(String(userId)).emit('ai-suggestion:status', payload);
  } catch {
    // Socket.IO not initialized (e.g., standalone worker or tests)
  }
};

/**
 * BullMQ processor: calls Python /api/virtual-tryon, saves result image, updates AiSuggestion
 */
const processAiSuggestionJob = async (job) => {
  const {
    suggestionId, userId, avatarUrl, garmentUrls, occasion, maxCombinations, poseUrl, posePrompt,
  } = job.data;

  await AiSuggestion.findByIdAndUpdate(suggestionId, { status: 'PROCESSING' });
  emitSuggestionStatus(userId, { suggestionId, status: 'PROCESSING' });
  await job.updateProgress(15);

  try {
    const { savedUrl, pythonJobId, styleNotes: pythonNotes } = await runPythonVirtualTryon({
      avatarUrl,
      garmentUrls,
      occasion,
      maxCombinations,
      poseUrl: poseUrl || '',
      posePrompt: posePrompt || '',
      idempotencyKey: `ai-suggestion-${suggestionId}`,
      ownerId: userId ? String(userId) : '',
      outputSubDir: 'ai-suggestions',
      outputFilenamePrefix: `suggestion_${suggestionId}`,
      onProgress: (pct) => job.updateProgress(pct),
    });

    const updateFields = {
      status: 'COMPLETED',
      pythonJobId,
      generatedImageUrl: savedUrl,
      errorMessage: '',
    };

    // Preserve Gemini's styleNotes if Python didn't provide one
    const existing = await AiSuggestion.findById(suggestionId).select('styleNotes');
    if (!existing?.styleNotes && pythonNotes) {
      updateFields.styleNotes = pythonNotes;
    }

    await AiSuggestion.findByIdAndUpdate(suggestionId, { $set: updateFields });

    await job.updateProgress(100);
    emitSuggestionStatus(userId, {
      suggestionId,
      status: 'COMPLETED',
      generatedImageUrl: savedUrl,
    });

    return { success: true, suggestionId, generatedImageUrl: savedUrl };
  } catch (err) {
    const isLastAttempt = job.attemptsMade + 1 >= (job.opts?.attempts || 1);
    if (isLastAttempt) {
      await AiSuggestion.findByIdAndUpdate(suggestionId, {
        status: 'FAILED',
        errorMessage: err.message || 'Virtual try-on generation failed',
      });
      emitSuggestionStatus(userId, {
        suggestionId,
        status: 'FAILED',
        errorMessage: err.message || 'Virtual try-on generation failed',
      });
    }
    throw err;
  }
};

const initAiSuggestionWorker = () => {
  if (!aiSuggestionWorker) {
    aiSuggestionWorker = createWorker(AI_SUGGESTION_QUEUE_NAME, processAiSuggestionJob, {
      concurrency: AI_SUGGESTION_CONCURRENCY,
      lockDuration: PYTHON_TRYON_TIMEOUT_MS,
    });
  }
  return aiSuggestionWorker;
};

module.exports = {
  initAiSuggestionWorker,
  processAiSuggestionJob,
};
