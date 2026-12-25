const { createQueue } = require('../core/base.queue');

const AI_SUGGESTION_QUEUE_NAME = 'ai-suggestion-queue';

const aiSuggestionQueue = createQueue(AI_SUGGESTION_QUEUE_NAME, {
  attempts: 2,
  backoff: {
    type: 'exponential',
    delay: 10000,
  },
  removeOnComplete: { age: 3600, count: 200 },
  removeOnFail: { age: 86400, count: 500 },
});

/**
 * Enqueue a virtual try-on generation job for an AI Suggestion
 */
const enqueueAiSuggestionJob = async (payload) => {
  const {
    suggestionId,
    generationAttempt = 1,
    userId,
    avatarUrl,
    garmentUrls,
    occasion,
    maxCombinations,
    poseUrl,
    posePrompt,
  } = payload;

  const job = await aiSuggestionQueue.add(
    `suggestion-tryon-${suggestionId}`,
    {
      suggestionId,
      userId,
      avatarUrl,
      garmentUrls,
      occasion: occasion || 'smart_casual',
      maxCombinations: maxCombinations || 1,
      poseUrl: poseUrl || '',
      posePrompt: posePrompt || '',
    },
    {
      jobId: `ai-suggestion-${suggestionId}-${generationAttempt}`,
    }
  );

  console.log(`[BullMQ] Enqueued AI Suggestion Job #${job.id} for Suggestion: ${suggestionId}`);
  return job;
};

module.exports = {
  AI_SUGGESTION_QUEUE_NAME,
  aiSuggestionQueue,
  enqueueAiSuggestionJob,
};
