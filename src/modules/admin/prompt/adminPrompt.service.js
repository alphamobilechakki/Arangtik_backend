const mongoose = require('mongoose');
const ApiError = require('../../../utils/apiError');

const PROMPT_COLLECTIONS = {
  cloth: 'cloth_prompts',
  jewellery: 'jewellery_prompts',
  tryon: 'tryon_prompts',
};

// Standard API token rates in USD per million tokens. Review these rates when
// OpenAI changes pricing; models without a rate require a stored cost field.
const TOKEN_RATES_USD_PER_MILLION = {
  'gpt-4o': { input: 2.5, cachedInput: 1.25, output: 10 },
  'gpt-4o-mini': { input: 0.15, cachedInput: 0.075, output: 0.6 },
  'gpt-4.1': { input: 2, cachedInput: 0.5, output: 8 },
  'gpt-4.1-mini': { input: 0.4, cachedInput: 0.1, output: 1.6 },
  'gpt-4.1-nano': { input: 0.1, cachedInput: 0.025, output: 0.4 },
};

const firstValue = (...fields) => ({ $ifNull: fields });
const numericValue = (...fields) => ({
  $convert: { input: firstValue(...fields), to: 'double', onError: null, onNull: null },
});

const usageCostAccumulators = () => ({
  calls: { $sum: 1 },
  inputTokens: { $sum: { $ifNull: ['$__usageInputTokens', 0] } },
  inputTokenRecords: { $sum: { $cond: [{ $ne: ['$__usageInputTokens', null] }, 1, 0] } },
  outputTokens: { $sum: { $ifNull: ['$__usageOutputTokens', 0] } },
  outputTokenRecords: { $sum: { $cond: [{ $ne: ['$__usageOutputTokens', null] }, 1, 0] } },
  cachedInputTokens: { $sum: { $ifNull: ['$__usageCachedTokens', 0] } },
  costUsd: { $sum: { $ifNull: ['$__usageCost', 0] } },
  costRecords: { $sum: { $cond: [{ $ne: ['$__usageCost', null] }, 1, 0] } },
  inputTokensWithoutCost: { $sum: { $cond: [{ $eq: ['$__usageCost', null] }, { $ifNull: ['$__usageInputTokens', 0] }, 0] } },
  outputTokensWithoutCost: { $sum: { $cond: [{ $eq: ['$__usageCost', null] }, { $ifNull: ['$__usageOutputTokens', 0] }, 0] } },
  cachedTokensWithoutCost: { $sum: { $cond: [{ $eq: ['$__usageCost', null] }, { $ifNull: ['$__usageCachedTokens', 0] }, 0] } },
  tokenRecordsWithoutCost: { $sum: { $cond: [{
    $and: [
      { $eq: ['$__usageCost', null] },
      { $ne: ['$__usageInputTokens', null] },
      { $ne: ['$__usageOutputTokens', null] },
    ],
  }, 1, 0] } },
});

const buildUsagePipeline = (dateFilter) => [
  {
    $addFields: {
      __usageProvider: firstValue('$provider', '$provider_name', '$metadata.provider'),
      __usageModel: firstValue('$model', '$model_used', '$openai_model', '$metadata.model'),
      __usageStage: firstValue('$stage', '$endpoint', '$feature', '$kind', 'unknown'),
      __usageDate: {
        $convert: {
          input: firstValue('$created_at', '$createdAt', '$timestamp', '$date'),
          to: 'date',
          onError: null,
          onNull: null,
        },
      },
      __usageInputTokens: numericValue('$input_tokens', '$inputTokens', '$prompt_tokens', '$usage.input_tokens', '$usage.prompt_tokens'),
      __usageOutputTokens: numericValue('$output_tokens', '$outputTokens', '$completion_tokens', '$usage.output_tokens', '$usage.completion_tokens'),
      __usageCachedTokens: numericValue('$cached_input_tokens', '$cachedInputTokens', '$usage.prompt_tokens_details.cached_tokens'),
      __usageCost: numericValue('$estimated_cost_usd', '$estimatedCostUsd', '$cost_usd', '$costUsd', '$usage.cost_usd'),
      __usageLatency: numericValue('$latency_ms', '$latencyMs', '$duration_ms', '$durationMs'),
      __usageCacheHit: {
        $switch: {
          branches: [
            { case: { $in: [firstValue('$cache_hit', '$cacheHit', '$cached', '$metadata.cache_hit'), [true, 1, 'hit', 'HIT', 'true']] }, then: true },
            { case: { $in: [firstValue('$cache_hit', '$cacheHit', '$cached', '$metadata.cache_hit'), [false, 0, 'miss', 'MISS', 'false']] }, then: false },
          ],
          default: null,
        },
      },
    },
  },
  {
    $match: {
      ...(Object.keys(dateFilter).length ? { __usageDate: dateFilter.__usageDate } : {}),
      $or: [
        { __usageProvider: { $regex: /^openai$/i } },
        { __usageModel: { $regex: /^gpt-/i } },
      ],
    },
  },
  {
    $facet: {
      rows: [{
        $group: {
          _id: { model: { $ifNull: ['$__usageModel', 'unknown'] }, stage: '$__usageStage' },
          ...usageCostAccumulators(),
          latencyTotalMs: { $sum: { $ifNull: ['$__usageLatency', 0] } },
          latencyRecords: { $sum: { $cond: [{ $ne: ['$__usageLatency', null] }, 1, 0] } },
          cacheHits: { $sum: { $cond: [{ $eq: ['$__usageCacheHit', true] }, 1, 0] } },
          cacheMisses: { $sum: { $cond: [{ $eq: ['$__usageCacheHit', false] }, 1, 0] } },
          cacheRecords: { $sum: { $cond: [{ $in: ['$__usageCacheHit', [true, false]] }, 1, 0] } },
        },
      }],
      dailyTrend: [
        { $match: { __usageDate: { $ne: null } } },
        {
          $group: {
            _id: {
              date: { $dateToString: { format: '%Y-%m-%d', date: '$__usageDate', timezone: 'UTC' } },
              model: { $ifNull: ['$__usageModel', 'unknown'] },
            },
            ...usageCostAccumulators(),
          },
        },
      ],
    },
  },
];

const estimateGroupCost = (modelName, group) => {
  const pricedModel = String(modelName).toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const rates = TOKEN_RATES_USD_PER_MILLION[pricedModel];
  const explicitCost = group.costRecords > 0;
  const estimatedCostUsd = explicitCost || (rates && group.tokenRecordsWithoutCost > 0)
    ? group.costUsd + (rates && group.tokenRecordsWithoutCost > 0
      ? ((Math.max(0, group.inputTokensWithoutCost - group.cachedTokensWithoutCost) * rates.input)
        + (group.cachedTokensWithoutCost * rates.cachedInput)
        + (group.outputTokensWithoutCost * rates.output)) / 1_000_000
      : 0)
    : null;

  return { explicitCost, estimatedCostUsd };
};

const getUsageAnalytics = async ({ days = '30' } = {}) => {
  const now = new Date();
  const dateFilter = days === 'all' ? {} : {
    __usageDate: {
      $gte: days === '1'
        ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
        : new Date(Date.now() - Number(days) * 24 * 60 * 60 * 1000),
    },
  };
  const collections = await Promise.all(Object.entries(PROMPT_COLLECTIONS).map(async ([feature, name]) => {
    const [result = { rows: [], dailyTrend: [] }] = await getCollection(name).aggregate(buildUsagePipeline(dateFilter)).toArray();
    const rows = result.rows.map((group) => {
      const { explicitCost, estimatedCostUsd } = estimateGroupCost(group._id.model, group);
      return {
        feature,
        stage: group._id.stage,
        model: group._id.model,
        calls: group.calls,
        inputTokens: group.inputTokenRecords ? group.inputTokens : null,
        outputTokens: group.outputTokenRecords ? group.outputTokens : null,
        estimatedCostUsd,
        costSource: explicitCost ? 'recorded' : estimatedCostUsd === null ? 'unavailable' : 'estimated',
        avgLatencyMs: group.latencyRecords ? group.latencyTotalMs / group.latencyRecords : null,
        latencySamples: group.latencyRecords,
        cacheHits: group.cacheRecords ? group.cacheHits : null,
        cacheMisses: group.cacheRecords ? group.cacheMisses : null,
        cacheHitRate: group.cacheRecords ? group.cacheHits / group.cacheRecords : null,
      };
    });
    const dailyTrend = result.dailyTrend.map((group) => ({
      date: group._id.date,
      calls: group.calls,
      estimatedCostUsd: estimateGroupCost(group._id.model, group).estimatedCostUsd,
    }));
    return { rows, dailyTrend };
  }));

  const rows = collections.flatMap((collection) => collection.rows);
  const dailyGroups = new Map();
  for (const item of collections.flatMap((collection) => collection.dailyTrend)) {
    const current = dailyGroups.get(item.date) || { date: item.date, calls: 0, estimatedCostUsd: 0, costSamples: 0 };
    current.calls += item.calls;
    if (item.estimatedCostUsd !== null) {
      current.estimatedCostUsd += item.estimatedCostUsd;
      current.costSamples += 1;
    }
    dailyGroups.set(item.date, current);
  }
  const dailyTrend = [...dailyGroups.values()]
    .map(({ date, calls, estimatedCostUsd, costSamples }) => ({ date, calls, estimatedCostUsd: costSamples ? estimatedCostUsd : null }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const total = (field) => rows.reduce((sum, row) => sum + (typeof row[field] === 'number' ? row[field] : 0), 0);
  const measurableCache = rows.filter((row) => row.cacheHits !== null);
  const cacheHits = measurableCache.reduce((sum, row) => sum + row.cacheHits, 0);
  const cacheMisses = measurableCache.reduce((sum, row) => sum + row.cacheMisses, 0);
  const latencySamples = total('latencySamples');

  return {
    days,
    totalCalls: total('calls'),
    inputTokens: rows.some((row) => row.inputTokens !== null) ? total('inputTokens') : null,
    outputTokens: rows.some((row) => row.outputTokens !== null) ? total('outputTokens') : null,
    estimatedCostUsd: rows.some((row) => row.estimatedCostUsd !== null)
      ? rows.reduce((sum, row) => sum + (row.estimatedCostUsd || 0), 0)
      : null,
    cacheHits: measurableCache.length ? cacheHits : null,
    cacheMisses: measurableCache.length ? cacheMisses : null,
    cacheHitRate: measurableCache.length && cacheHits + cacheMisses > 0
      ? cacheHits / (cacheHits + cacheMisses)
      : null,
    avgLatencyMs: latencySamples
      ? rows.reduce((sum, row) => sum + ((row.avgLatencyMs || 0) * row.latencySamples), 0) / latencySamples
      : null,
    latencySamples,
    costUnavailableCalls: rows.filter((row) => row.costSource === 'unavailable').reduce((sum, row) => sum + row.calls, 0),
    rows: rows.sort((a, b) => (b.estimatedCostUsd || 0) - (a.estimatedCostUsd || 0)),
    dailyTrend,
  };
};

const parsePagination = ({ page = 1, limit = 20 } = {}) => {
  const parsedPage = Number(page);
  const parsedLimit = Number(limit);
  if (!Number.isInteger(parsedPage) || parsedPage < 1) {
    throw new ApiError(400, 'page must be a positive integer');
  }
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    throw new ApiError(400, 'limit must be an integer between 1 and 100');
  }
  return { page: parsedPage, limit: parsedLimit, skip: (parsedPage - 1) * parsedLimit };
};

const getCollection = (name) => mongoose.connection.collection(name);

const countBy = (field) => [
  { $group: { _id: { $ifNull: [`$${field}`, 'unknown'] }, count: { $sum: 1 } } },
  { $sort: { count: -1, _id: 1 } },
];

const getPromptRecords = async (collectionKey, query) => {
  const collectionName = PROMPT_COLLECTIONS[collectionKey];
  if (!collectionName) throw new ApiError(404, 'Prompt collection not found');
  const { page, limit, skip } = parsePagination(query);
  const collection = getCollection(collectionName);
  const [records, total] = await Promise.all([
    collection.find({}).sort({ created_at: -1, _id: -1 }).skip(skip).limit(limit).toArray(),
    collection.countDocuments({}),
  ]);

  return {
    records,
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

const getAnalytics = async () => {
  const collectionStats = await Promise.all(
    Object.entries(PROMPT_COLLECTIONS).map(async ([feature, collectionName]) => {
      const [stats] = await getCollection(collectionName).aggregate([{
        $facet: {
          total: [{ $count: 'count' }],
          byKind: countBy('kind'),
          byStage: countBy('stage'),
          byProvider: countBy('provider'),
        },
      }]).toArray();

      return {
        feature,
        collection: collectionName,
        total: stats.total[0]?.count || 0,
        byKind: stats.byKind,
        byStage: stats.byStage,
        byProvider: stats.byProvider,
      };
    })
  );

  return {
    total: collectionStats.reduce((sum, item) => sum + item.total, 0),
    collections: collectionStats,
  };
};

module.exports = { getPromptRecords, getAnalytics, getUsageAnalytics };
