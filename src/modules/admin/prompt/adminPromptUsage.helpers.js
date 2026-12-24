const TOKEN_RATES_USD_PER_MILLION = {
  'gpt-4o': { input: 2.5, cachedInput: 1.25, output: 10 },
  'gpt-4o-mini': { input: 0.15, cachedInput: 0.075, output: 0.6 },
  'gpt-4.1': { input: 2, cachedInput: 0.5, output: 8 },
  'gpt-4.1-mini': { input: 0.4, cachedInput: 0.1, output: 1.6 },
  'gpt-4.1-nano': { input: 0.1, cachedInput: 0.025, output: 0.4 },
};

const PROMPT_COLLECTIONS = {
  cloth: 'cloth_prompts',
  jewellery: 'jewellery_prompts',
  tryon: 'tryon_prompts',
};

const firstValue = (...fields) => ({ $ifNull: fields });

const numericValue = (...fields) => ({
  $convert: {
    input: fields.length === 1 ? fields[0] : firstValue(...fields),
    to: 'double',
    onError: null,
    onNull: null,
  },
});

const dateValue = (input) => ({
  $convert: { input, to: 'date', onError: null, onNull: null },
});

const lowerStr = (expr) => ({ $toLower: { $toString: { $ifNull: [expr, ''] } } });

const stringId = (expr) => ({
  $convert: { input: expr, to: 'string', onError: null, onNull: null },
});

const resolveDateRange = ({ days = '30', startDate = '', endDate = '' } = {}) => {
  if (startDate || endDate) {
    const range = {};
    if (startDate) range.$gte = new Date(startDate);
    if (endDate) range.$lte = new Date(endDate);
    return Object.keys(range).length ? range : null;
  }
  if (days === 'all') return null;
  const now = new Date();
  const start = days === '1'
    ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    : new Date(Date.now() - Number(days) * 24 * 60 * 60 * 1000);
  return { $gte: start };
};

const estimateGroupCost = (modelName, group) => {
  const pricedModel = String(modelName || '').toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const rates = TOKEN_RATES_USD_PER_MILLION[pricedModel];
  const explicitCost = (group.costRecords || 0) > 0;
  const hasEstimatableTokens = Boolean(rates && (group.tokenRecordsWithoutCost || 0) > 0);
  const estimatedCostUsd = explicitCost || hasEstimatableTokens
    ? (group.costUsd || 0) + (hasEstimatableTokens
      ? ((Math.max(0, (group.inputTokensWithoutCost || 0) - (group.cachedTokensWithoutCost || 0)) * rates.input)
        + ((group.cachedTokensWithoutCost || 0) * rates.cachedInput)
        + ((group.outputTokensWithoutCost || 0) * rates.output)) / 1_000_000
      : 0)
    : null;
  return { explicitCost, estimatedCostUsd };
};

const normalizeTelemetryStages = (dateRange) => [
  {
    $addFields: {
      __usageDate: dateValue(firstValue('$created_at', '$createdAt', '$timestamp', '$date')),
      __usageKind: lowerStr('$kind'),
      __usageProvider: lowerStr(firstValue('$provider', '$provider_name', '$metadata.provider')),
      __usageModel: firstValue('$model', '$response_model', '$model_used', '$openai_model', '$metadata.model'),
      __usageStage: firstValue('$stage', '$endpoint', '$feature', '$kind', 'unknown'),
      __usageEndpoint: firstValue('$endpoint', null),
      __usageRequestId: stringId('$request_id'),
      __usageJobId: firstValue(
        { $cond: [{ $ne: ['$job_key', null] }, { $toString: '$job_key' }, null] },
        stringId('$job_id'),
        stringId('$provider_job_id'),
        null,
      ),
      __usageOwnerId: firstValue(
        { $cond: [{ $ne: ['$owner_id', null] }, { $toString: '$owner_id' }, null] },
        { $cond: [{ $ne: ['$user_id', null] }, { $toString: '$user_id' }, null] },
        null,
      ),
      __usageItemKey: firstValue('$item_key', { $toString: { $ifNull: ['$item_id', ''] } }, ''),
      __usageStatus: lowerStr(firstValue('$status', '$provider_status', '')),
      __usageInputTokens: numericValue('$input_tokens', '$inputTokens', '$prompt_tokens', '$usage.input_tokens', '$usage.prompt_tokens'),
      __usageOutputTokens: numericValue('$output_tokens', '$outputTokens', '$completion_tokens', '$usage.output_tokens', '$usage.completion_tokens'),
      __usageCachedTokens: numericValue('$cached_tokens', '$cached_input_tokens', '$cachedInputTokens', '$usage.prompt_tokens_details.cached_tokens'),
      __usageImageTokens: numericValue('$estimated_image_tokens', '$image_tokens'),
      __usageCost: numericValue('$estimated_cost_usd', '$estimatedCostUsd', '$cost_usd', '$costUsd', '$usage.cost_usd'),
      __usageSavedUsd: numericValue('$estimated_saved_usd', '$estimatedSavedUsd'),
      __usageSavedTokens: numericValue('$estimated_saved_input_tokens', 0),
      __usageSavedOutputTokens: numericValue('$estimated_saved_output_tokens', 0),
      __usageAvoidedCalls: numericValue('$avoided_calls', '$avoidedCalls'),
      __usageLatency: numericValue('$latency_ms', '$latencyMs', '$duration_ms', '$durationMs'),
      __usagePromptChars: numericValue('$prompt_characters'),
      __usagePromptSim: numericValue('$prompt_similarity'),
      __usageCredits: numericValue('$charged_credits', '$estimated_credits', '$credits'),
      __usageCacheStatus: lowerStr(firstValue('$cache_status', '')),
      __usageCacheSource: lowerStr(firstValue('$cache_source', '')),
      __usageLegacyCacheHit: {
        $switch: {
          branches: [
            { case: { $in: [firstValue('$cache_hit', '$cacheHit', '$cached', '$metadata.cache_hit'), [true, 1, 'hit', 'HIT', 'true']] }, then: true },
            { case: { $in: [firstValue('$cache_hit', '$cacheHit', '$cached', '$metadata.cache_hit'), [false, 0, 'miss', 'MISS', 'false']] }, then: false },
          ],
          default: null,
        },
      },
      __usageIsFallbackFlag: {
        $or: [
          { $eq: ['$single_pass_fallback', true] },
          { $eq: ['$is_fallback', true] },
          { $eq: ['$fallback', true] },
        ],
      },
    },
  },
  ...(dateRange ? [{ $match: { __usageDate: dateRange } }] : []),
  {
    $addFields: {
      __isCacheDoc: {
        $or: [
          { $eq: ['$__usageKind', 'cache'] },
          { $eq: ['$__usageProvider', 'application'] },
        ],
      },
      __isGeneratedDoc: { $eq: ['$__usageKind', 'generated'] },
      __isSummaryDoc: { $in: ['$__usageKind', ['request_summary', 'summary', 'template']] },
      __isOpenAiCall: {
        $and: [
          { $ne: ['$__usageKind', 'cache'] },
          { $ne: ['$__usageKind', 'generated'] },
          { $not: [{ $in: ['$__usageKind', ['request_summary', 'summary', 'template']] }] },
          { $ne: ['$__usageProvider', 'application'] },
          {
            $or: [
              { $regexMatch: { input: '$__usageProvider', regex: '^openai$', options: 'i' } },
              {
                $and: [
                  { $in: ['$__usageProvider', ['', null]] },
                  { $regexMatch: { input: { $ifNull: ['$__usageModel', ''] }, regex: '^gpt-', options: 'i' } },
                ],
              },
            ],
          },
        ],
      },
      __isFluxCall: {
        $and: [
          { $ne: ['$__usageKind', 'generated'] },
          { $regexMatch: { input: '$__usageProvider', regex: '^flux1?$', options: 'i' } },
        ],
      },
      __dedupKey: {
        $cond: [
          { $and: [{ $ne: ['$__usageRequestId', null] }, { $ne: ['$sequence', null] }] },
          { r: '$__usageRequestId', k: '$__usageKind', s: '$__usageStage', q: '$sequence', i: '$__usageItemKey' },
          '$_id',
        ],
      },
    },
  },
  // Deduplicate exact duplicate telemetry inserts for the same request step
  { $sort: { __usageDate: 1, _id: 1 } },
  { $group: { _id: '$__dedupKey', doc: { $first: '$$ROOT' } } },
  { $replaceRoot: { newRoot: '$doc' } },
];

const computePromptSimilarityStats = (prompts = []) => {
  const cleaned = prompts
    .filter((p) => typeof p === 'string' && p.trim().length > 0)
    .map((p) => p.trim());
  if (!cleaned.length) {
    return { count: 0, uniqueCount: 0, avgPairwiseSimilarity: null, avgTokenJaccard: null, staticSentenceShare: null };
  }
  const uniqueCount = new Set(cleaned).size;
  const sample = cleaned.slice(-30);
  const tokenSets = sample.map((p) => new Set((p.toLowerCase().match(/[a-z0-9_]+/g) || [])));
  const jaccards = [];
  for (let i = 0; i < sample.length; i += 1) {
    for (let j = i + 1; j < Math.min(i + 10, sample.length); j += 1) {
      let inter = 0;
      for (const tok of tokenSets[i]) if (tokenSets[j].has(tok)) inter += 1;
      const union = tokenSets[i].size + tokenSets[j].size - inter;
      jaccards.push(union > 0 ? inter / union : 1);
    }
  }
  const sentenceCounts = new Map();
  let totalChars = 0;
  for (const p of cleaned) {
    totalChars += p.length;
    for (const part of p.split(/(?<=[.!?])\s+|\n+/)) {
      const s = part.trim();
      if (s) sentenceCounts.set(s, (sentenceCounts.get(s) || 0) + 1);
    }
  }
  const threshold = cleaned.length >= 2 ? 2 : 1;
  let staticChars = 0;
  if (cleaned.length >= 2) {
    for (const [sent, count] of sentenceCounts.entries()) {
      if (count >= threshold) staticChars += sent.length * count;
    }
  }
  const avgJaccard = jaccards.length ? jaccards.reduce((a, b) => a + b, 0) / jaccards.length : 1;
  return {
    count: cleaned.length,
    uniqueCount,
    avgPairwiseSimilarity: Number(avgJaccard.toFixed(4)),
    avgTokenJaccard: Number(avgJaccard.toFixed(4)),
    staticSentenceShare: totalChars > 0 ? Number((staticChars / totalChars).toFixed(4)) : 0,
  };
};

module.exports = {
  TOKEN_RATES_USD_PER_MILLION,
  PROMPT_COLLECTIONS,
  firstValue,
  numericValue,
  dateValue,
  resolveDateRange,
  estimateGroupCost,
  normalizeTelemetryStages,
  computePromptSimilarityStats,
};
