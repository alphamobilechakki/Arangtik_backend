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
  $convert: {
    input: fields.length === 1 ? fields[0] : firstValue(...fields),
    to: 'double',
    onError: null,
    onNull: null,
  },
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

const getImageUsage = async ({ days = '30', feature = 'all', page = 1, limit = 10, includeRecords = true } = {}) => {
  const now = new Date();
  const dateFilter = days === 'all' ? {} : {
    __imageDate: {
      $gte: days === '1'
        ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
        : new Date(Date.now() - Number(days) * 24 * 60 * 60 * 1000),
    },
  };
  const selectedCollections = Object.entries(PROMPT_COLLECTIONS)
    .filter(([key]) => key === 'cloth' || key === 'jewellery' || key === 'tryon')
    .filter(([key]) => feature === 'all' || key === feature);
  const offset = (page - 1) * limit;
  const recordLimit = offset + limit;

  const results = await Promise.all(selectedCollections.map(async ([key, name]) => {
    const collection = getCollection(name);
    const pipeline = [
      {
        $addFields: {
          __imageDate: {
            $convert: {
              input: firstValue('$created_at', '$createdAt', '$timestamp', '$date'),
              to: 'date', onError: null, onNull: null,
            },
          },
          __images: numericValue('$output_image_count', '$image_count'),
          __estimatedCredits: numericValue('$estimated_credits'),
          __chargedCredits: numericValue('$charged_credits'),
          __costUsd: numericValue('$estimated_cost_usd'),
          __promptCharacters: numericValue('$prompt_characters'),
        },
      },
      {
        $match: {
          kind: 'generated',
          ...(Object.keys(dateFilter).length ? { __imageDate: dateFilter.__imageDate } : {}),
        },
      },
      {
        $facet: {
          totals: [{
            $group: {
              _id: null,
              generatedItems: { $sum: 1 },
              images: { $sum: { $ifNull: ['$__images', 1] } },
              estimatedCredits: { $sum: { $ifNull: ['$__estimatedCredits', 0] } },
              estimatedCreditItems: { $sum: { $cond: [{ $ne: ['$__estimatedCredits', null] }, 1, 0] } },
              chargedCredits: { $sum: { $ifNull: ['$__chargedCredits', 0] } },
              chargedCreditItems: { $sum: { $cond: [{ $ne: ['$__chargedCredits', null] }, 1, 0] } },
              estimatedCostUsd: { $sum: { $ifNull: ['$__costUsd', 0] } },
              costItems: { $sum: { $cond: [{ $ne: ['$__costUsd', null] }, { $ifNull: ['$__images', 1] }, 0] } },
              costRecords: { $sum: { $cond: [{ $ne: ['$__costUsd', null] }, 1, 0] } },
              promptCharacters: { $sum: { $ifNull: ['$__promptCharacters', 0] } },
              promptSamples: { $sum: { $cond: [{ $ne: ['$__promptCharacters', null] }, 1, 0] } },
            },
          }],
          records: includeRecords ? [
            { $sort: { __imageDate: -1, _id: -1 } },
            { $limit: recordLimit },
            {
              $project: {
                _id: { $toString: '$_id' },
                requestId: { $convert: { input: '$request_id', to: 'string', onError: null, onNull: null } },
                jobKey: '$job_key',
                itemKey: '$item_key',
                feature: key,
                category: { $ifNull: ['$category', 'unknown'] },
                createdAt: '$__imageDate',
                provider: firstValue('$generation_provider', '$source', 'unknown'),
                model: firstValue('$generation_model', '$generation_model_id', '$model', 'unknown'),
                prompt: firstValue('$submitted_prompt', '$prompt', '$plan_prompt', ''),
                promptCharacters: '$__promptCharacters',
                promptTokens: { $literal: null },
                outputImages: { $ifNull: ['$__images', 1] },
                referenceImages: '$reference_image_count',
                estimatedCredits: '$__estimatedCredits',
                chargedCredits: '$__chargedCredits',
                creditsRefunded: '$credits_refunded',
                costUnit: '$cost_unit',
                estimatedCostUsd: '$__costUsd',
                costSource: { $ifNull: ['$cost_source', 'unavailable'] },
                requestedWidth: '$requested_width',
                requestedHeight: '$requested_height',
                nativeWidth: '$native_width',
                nativeHeight: '$native_height',
                generationParameters: '$generation_parameters',
              },
            },
          ] : [],
          total: [{ $count: 'count' }],
        },
      },
    ];
    const [aggregate = {}] = await collection.aggregate(pipeline).toArray();
    const total = aggregate.totals?.[0] || {};
    return {
      feature: key,
      generatedItems: total.generatedItems || 0,
      images: total.images || 0,
      estimatedCredits: total.estimatedCreditItems ? total.estimatedCredits : null,
      chargedCredits: total.chargedCreditItems ? total.chargedCredits : null,
      estimatedCostUsd: total.costRecords ? total.estimatedCostUsd : null,
      costImages: total.costItems || 0,
      averageCostPerImageUsd: total.costItems ? total.estimatedCostUsd / total.costItems : null,
      averagePromptCharacters: total.promptSamples ? total.promptCharacters / total.promptSamples : null,
      promptCharactersTotal: total.promptCharacters || 0,
      promptSamples: total.promptSamples || 0,
      totalRecords: aggregate.total?.[0]?.count || 0,
      records: aggregate.records || [],
    };
  }));

  const features = results.map(({ records, totalRecords, ...summary }) => summary);
  const records = results.flatMap((result) => result.records)
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(offset, recordLimit);
  const totalRecords = results.reduce((sum, result) => sum + result.totalRecords, 0);
  const totalImages = features.reduce((sum, item) => sum + item.images, 0);
  const costImages = features.reduce((sum, item) => sum + item.costImages, 0);
  const knownCost = features.some((item) => item.estimatedCostUsd !== null);

  return {
    days,
    feature,
    generatedItems: features.reduce((sum, item) => sum + item.generatedItems, 0),
    images: totalImages,
    estimatedCredits: features.some((item) => item.estimatedCredits !== null)
      ? features.reduce((sum, item) => sum + (item.estimatedCredits || 0), 0)
      : null,
    chargedCredits: features.some((item) => item.chargedCredits !== null)
      ? features.reduce((sum, item) => sum + (item.chargedCredits || 0), 0)
      : null,
    estimatedCostUsd: knownCost
      ? features.reduce((sum, item) => sum + (item.estimatedCostUsd || 0), 0)
      : null,
    costImages,
    averageCostPerImageUsd: costImages
      ? features.reduce((sum, item) => sum + (item.estimatedCostUsd || 0), 0) / costImages
      : null,
    averagePromptCharacters: features.reduce((sum, item) => sum + item.promptCharactersTotal, 0)
      / (features.reduce((sum, item) => sum + item.promptSamples, 0) || 1),
    features,
    records,
    pagination: { total: totalRecords, page, limit, totalPages: Math.ceil(totalRecords / limit) },
  };
};

const getOpenAiPerImageUsage = async ({ days = '30' } = {}) => {
  const now = new Date();
  const dateFilter = days === 'all' ? {} : {
    __usageDate: {
      $gte: days === '1'
        ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
        : new Date(Date.now() - Number(days) * 24 * 60 * 60 * 1000),
    },
  };

  const features = await Promise.all(Object.entries(PROMPT_COLLECTIONS).map(async ([feature, name]) => {
    const collection = getCollection(name);
    const [result = {}] = await collection.aggregate([
      {
        $addFields: {
          __usageDate: {
            $convert: {
              input: firstValue('$created_at', '$createdAt', '$timestamp', '$date'),
              to: 'date', onError: null, onNull: null,
            },
          },
          __sourceImages: numericValue('$source_image_count'),
          __imageInputCount: numericValue('$image_input_count'),
          __sourceImagesKnown: { $cond: [
            { $or: [
              { $ne: [numericValue('$source_image_count'), null] },
              { $gt: [{ $ifNull: [numericValue('$image_input_count'), 0] }, 0] },
            ] }, 1, 0,
          ] },
          __inputTokens: numericValue('$input_tokens'),
          __outputTokens: numericValue('$output_tokens'),
          __totalTokens: numericValue('$total_tokens'),
          __cost: numericValue('$estimated_cost_usd'),
          __promptCharacters: numericValue('$prompt_characters'),
          __systemPromptCharacters: numericValue('$system_prompt_characters'),
          __userPromptCharacters: numericValue('$user_prompt_characters'),
          __model: firstValue('$response_model', '$model', 'unknown'),
          __stage: firstValue('$stage', 'unknown'),
          __sourceImageKey: firstValue('$source_image_key', null),
        },
      },
      {
        $addFields: {
          __sourceImages: { $ifNull: [
            '$__sourceImages',
            { $cond: [{ $gt: [{ $ifNull: ['$__imageInputCount', 0] }, 0] }, '$__imageInputCount', 1] },
          ] },
          __systemPromptCharacters: { $ifNull: ['$__systemPromptCharacters', { $strLenCP: { $ifNull: ['$prompt', ''] } }] },
          __userPromptCharacters: { $ifNull: ['$__userPromptCharacters', {
            $reduce: {
              input: { $cond: [{ $isArray: '$user_content' }, '$user_content', []] },
              initialValue: 0,
              in: { $add: ['$$value', { $cond: [
                { $eq: ['$$this.type', 'text'] },
                { $strLenCP: { $ifNull: ['$$this.text', ''] } },
                0,
              ] }] },
            },
          }] },
        },
      },
      {
        $addFields: {
          __promptCharacters: { $ifNull: [
            '$__promptCharacters',
            { $add: ['$__systemPromptCharacters', '$__userPromptCharacters'] },
          ] },
        },
      },
      {
        $match: {
          kind: 'call',
          provider: { $regex: /^openai$/i },
          ...(Object.keys(dateFilter).length ? { __usageDate: dateFilter.__usageDate } : {}),
        },
      },
      {
        $facet: {
          summary: [
            {
              $group: {
                _id: { $ifNull: ['$request_id', '$_id'] },
                calls: { $sum: 1 },
                sourceImages: { $max: '$__sourceImages' },
                sourceImageCountRecorded: { $max: '$__sourceImagesKnown' },
                inputTokens: { $sum: { $ifNull: ['$__inputTokens', 0] } },
                inputTokenCalls: { $sum: { $cond: [{ $ne: ['$__inputTokens', null] }, 1, 0] } },
                outputTokens: { $sum: { $ifNull: ['$__outputTokens', 0] } },
                outputTokenCalls: { $sum: { $cond: [{ $ne: ['$__outputTokens', null] }, 1, 0] } },
                totalTokens: { $sum: { $ifNull: ['$__totalTokens', 0] } },
                totalTokenCalls: { $sum: { $cond: [{ $ne: ['$__totalTokens', null] }, 1, 0] } },
                costUsd: { $sum: { $ifNull: ['$__cost', 0] } },
                costCalls: { $sum: { $cond: [{ $ne: ['$__cost', null] }, 1, 0] } },
                promptCharacters: { $sum: { $ifNull: ['$__promptCharacters', 0] } },
                systemPromptCharacters: { $sum: { $ifNull: ['$__systemPromptCharacters', 0] } },
                userPromptCharacters: { $sum: { $ifNull: ['$__userPromptCharacters', 0] } },
              },
            },
            {
              $group: {
                _id: null,
                requests: { $sum: 1 },
                sourceImages: { $sum: '$sourceImages' },
                requestsWithImageCount: { $sum: '$sourceImageCountRecorded' },
                requestsWithoutImageCount: { $sum: { $subtract: [1, '$sourceImageCountRecorded'] } },
                calls: { $sum: '$calls' },
                inputTokens: { $sum: '$inputTokens' },
                inputImagesMeasured: { $sum: { $cond: [{ $gt: ['$inputTokenCalls', 0] }, '$sourceImages', 0] } },
                outputTokens: { $sum: '$outputTokens' },
                outputImagesMeasured: { $sum: { $cond: [{ $gt: ['$outputTokenCalls', 0] }, '$sourceImages', 0] } },
                totalTokens: { $sum: '$totalTokens' },
                totalImagesMeasured: { $sum: { $cond: [{ $gt: ['$totalTokenCalls', 0] }, '$sourceImages', 0] } },
                costUsd: { $sum: '$costUsd' },
                costImagesMeasured: { $sum: { $cond: [{ $gt: ['$costCalls', 0] }, '$sourceImages', 0] } },
                costCalls: { $sum: '$costCalls' },
                promptCharacters: { $sum: '$promptCharacters' },
                systemPromptCharacters: { $sum: '$systemPromptCharacters' },
                userPromptCharacters: { $sum: '$userPromptCharacters' },
              },
            },
          ],
          stages: [
            {
              $group: {
                _id: { request: { $ifNull: ['$request_id', '$_id'] }, stage: '$__stage' },
                calls: { $sum: 1 },
                sourceImages: { $max: '$__sourceImages' },
                inputTokens: { $sum: { $ifNull: ['$__inputTokens', 0] } },
                inputTokenCalls: { $sum: { $cond: [{ $ne: ['$__inputTokens', null] }, 1, 0] } },
                outputTokens: { $sum: { $ifNull: ['$__outputTokens', 0] } },
                outputTokenCalls: { $sum: { $cond: [{ $ne: ['$__outputTokens', null] }, 1, 0] } },
                totalTokens: { $sum: { $ifNull: ['$__totalTokens', 0] } },
                totalTokenCalls: { $sum: { $cond: [{ $ne: ['$__totalTokens', null] }, 1, 0] } },
                costUsd: { $sum: { $ifNull: ['$__cost', 0] } },
                costCalls: { $sum: { $cond: [{ $ne: ['$__cost', null] }, 1, 0] } },
                promptCharacters: { $sum: { $ifNull: ['$__promptCharacters', 0] } },
              },
            },
            {
              $group: {
                _id: '$_id.stage',
                requests: { $sum: 1 },
                sourceImages: { $sum: '$sourceImages' },
                calls: { $sum: '$calls' },
                inputTokens: { $sum: '$inputTokens' },
                inputImagesMeasured: { $sum: { $cond: [{ $gt: ['$inputTokenCalls', 0] }, '$sourceImages', 0] } },
                outputTokens: { $sum: '$outputTokens' },
                outputImagesMeasured: { $sum: { $cond: [{ $gt: ['$outputTokenCalls', 0] }, '$sourceImages', 0] } },
                totalTokens: { $sum: '$totalTokens' },
                totalImagesMeasured: { $sum: { $cond: [{ $gt: ['$totalTokenCalls', 0] }, '$sourceImages', 0] } },
                costUsd: { $sum: '$costUsd' },
                costImagesMeasured: { $sum: { $cond: [{ $gt: ['$costCalls', 0] }, '$sourceImages', 0] } },
                costCalls: { $sum: '$costCalls' },
                promptCharacters: { $sum: '$promptCharacters' },
              },
            },
            { $sort: { requests: -1, _id: 1 } },
          ],
          items: [
            { $match: { __sourceImageKey: { $type: 'string', $ne: '' } } },
            {
              $group: {
                _id: { request: { $ifNull: ['$request_id', '$_id'] }, sourceImageKey: '$__sourceImageKey' },
                requestId: { $first: { $convert: { input: '$request_id', to: 'string', onError: null, onNull: null } } },
                sourceImageKey: { $first: '$__sourceImageKey' },
                feature: { $first: feature },
                date: { $max: '$__usageDate' },
                promptCount: { $sum: 1 },
                promptCharacters: { $sum: { $ifNull: ['$__promptCharacters', 0] } },
                inputTokens: { $sum: { $ifNull: ['$__inputTokens', 0] } },
                inputTokenCalls: { $sum: { $cond: [{ $ne: ['$__inputTokens', null] }, 1, 0] } },
                outputTokens: { $sum: { $ifNull: ['$__outputTokens', 0] } },
                outputTokenCalls: { $sum: { $cond: [{ $ne: ['$__outputTokens', null] }, 1, 0] } },
                totalTokens: { $sum: { $ifNull: ['$__totalTokens', 0] } },
                totalTokenCalls: { $sum: { $cond: [{ $ne: ['$__totalTokens', null] }, 1, 0] } },
                costUsd: { $sum: { $ifNull: ['$__cost', 0] } },
                costCalls: { $sum: { $cond: [{ $ne: ['$__cost', null] }, 1, 0] } },
                stages: { $addToSet: '$__stage' },
                sampleStage: { $first: '$__stage' },
              },
            },
            { $sort: { date: -1, promptCount: -1 } },
            { $limit: 100 },
          ],
          calls: [
            { $sort: { __usageDate: -1, _id: -1 } },
            { $limit: 30 },
            {
              $project: {
                _id: { $toString: '$_id' },
                requestId: { $convert: { input: '$request_id', to: 'string', onError: null, onNull: null } },
                feature,
                date: '$__usageDate',
                stage: '$__stage',
                model: '$__model',
                sourceImageCount: '$__sourceImages',
                systemPromptCharacters: '$__systemPromptCharacters',
                userPromptCharacters: '$__userPromptCharacters',
                promptCharacters: '$__promptCharacters',
                inputTokens: '$__inputTokens',
                outputTokens: '$__outputTokens',
                totalTokens: '$__totalTokens',
                estimatedCostUsd: '$__cost',
              },
            },
          ],
        },
      },
    ]).toArray();
    const summary = result.summary?.[0] || {};
    const images = summary.sourceImages || 0;
    return {
      feature,
      requests: summary.requests || 0,
      requestsWithImageCount: summary.requestsWithImageCount || 0,
      requestsWithoutImageCount: summary.requestsWithoutImageCount || 0,
      sourceImages: images,
      calls: summary.calls || 0,
      callsPerImage: images ? summary.calls / images : null,
      inputTokens: summary.inputImagesMeasured ? summary.inputTokens : null,
      inputTokensPerImage: summary.inputImagesMeasured ? summary.inputTokens / summary.inputImagesMeasured : null,
      outputTokens: summary.outputImagesMeasured ? summary.outputTokens : null,
      outputTokensPerImage: summary.outputImagesMeasured ? summary.outputTokens / summary.outputImagesMeasured : null,
      totalTokens: summary.totalImagesMeasured ? summary.totalTokens : null,
      totalTokensPerImage: summary.totalImagesMeasured ? summary.totalTokens / summary.totalImagesMeasured : null,
      totalPromptCharacters: summary.promptCharacters || 0,
      promptCharactersPerImage: images ? summary.promptCharacters / images : null,
      promptCharactersPerCall: summary.calls ? summary.promptCharacters / summary.calls : null,
      systemPromptCharactersPerImage: images ? summary.systemPromptCharacters / images : null,
      userPromptCharactersPerImage: images ? summary.userPromptCharacters / images : null,
      totalCostUsd: summary.costCalls ? summary.costUsd : null,
      costImagesMeasured: summary.costImagesMeasured || 0,
      costPerImageUsd: summary.costImagesMeasured ? summary.costUsd / summary.costImagesMeasured : null,
      costPerCallUsd: summary.costCalls ? summary.costUsd / summary.costCalls : null,
      costUnavailableCalls: Math.max(0, (summary.calls || 0) - (summary.costCalls || 0)),
      items: (result.items || []).map((item) => ({
        requestId: item.requestId,
        sourceImageKey: item.sourceImageKey,
        feature: item.feature,
        date: item.date,
        promptCount: item.promptCount || 0,
        promptCharacters: item.promptCharacters || 0,
        inputTokens: item.inputTokenCalls ? item.inputTokens : null,
        outputTokens: item.outputTokenCalls ? item.outputTokens : null,
        totalTokens: item.totalTokenCalls ? item.totalTokens : null,
        totalCostUsd: item.costCalls ? item.costUsd : null,
        costUnavailableCalls: Math.max(0, (item.promptCount || 0) - (item.costCalls || 0)),
        stages: item.stages || [],
        sampleStage: item.sampleStage || 'unknown',
      })),
      stages: (result.stages || []).map((stage) => ({
        stage: stage._id || 'unknown',
        requests: stage.requests || 0,
        sourceImages: stage.sourceImages || 0,
        calls: stage.calls || 0,
        callsPerImage: stage.sourceImages ? stage.calls / stage.sourceImages : null,
        inputTokensPerImage: stage.inputImagesMeasured ? stage.inputTokens / stage.inputImagesMeasured : null,
        outputTokensPerImage: stage.outputImagesMeasured ? stage.outputTokens / stage.outputImagesMeasured : null,
        totalTokensPerImage: stage.totalImagesMeasured ? stage.totalTokens / stage.totalImagesMeasured : null,
        promptCharactersPerImage: stage.sourceImages ? stage.promptCharacters / stage.sourceImages : null,
        costPerImageUsd: stage.costImagesMeasured ? stage.costUsd / stage.costImagesMeasured : null,
        costPerCallUsd: stage.costCalls ? stage.costUsd / stage.costCalls : null,
        costUnavailableCalls: Math.max(0, (stage.calls || 0) - (stage.costCalls || 0)),
      })),
      recentCalls: (result.calls || []).map(({ prompt, userContent, ...metadata }) => metadata),
    };
  }));

  const totals = features.reduce((sum, item) => ({
    requests: sum.requests + item.requests,
    sourceImages: sum.sourceImages + item.sourceImages,
    requestsWithImageCount: sum.requestsWithImageCount + item.requestsWithImageCount,
    requestsWithoutImageCount: sum.requestsWithoutImageCount + item.requestsWithoutImageCount,
    calls: sum.calls + item.calls,
    totalPromptCharacters: sum.totalPromptCharacters + item.totalPromptCharacters,
    totalCostUsd: sum.totalCostUsd + (item.totalCostUsd || 0),
    costImagesMeasured: sum.costImagesMeasured + item.costImagesMeasured,
    totalTokens: sum.totalTokens + (item.totalTokens || 0),
    tokenImagesMeasured: sum.tokenImagesMeasured + (item.totalTokensPerImage === null ? 0 : item.sourceImages),
  }), { requests: 0, sourceImages: 0, requestsWithImageCount: 0, requestsWithoutImageCount: 0, calls: 0, totalPromptCharacters: 0, totalCostUsd: 0, costImagesMeasured: 0, totalTokens: 0, tokenImagesMeasured: 0 });
  const recentCalls = features.flatMap(({ recentCalls: calls }) => calls)
    .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))
    .slice(0, 30);

  return {
    days,
    ...totals,
    callsPerImage: totals.sourceImages ? totals.calls / totals.sourceImages : null,
    totalTokensPerImage: totals.tokenImagesMeasured ? totals.totalTokens / totals.tokenImagesMeasured : null,
    promptCharactersPerImage: totals.sourceImages ? totals.totalPromptCharacters / totals.sourceImages : null,
    costPerImageUsd: totals.costImagesMeasured ? totals.totalCostUsd / totals.costImagesMeasured : null,
    features,
    recentCalls,
  };
};

// Full prompt bodies are intentionally fetched only when an admin opens one image.
const getOpenAiImageDetails = async ({ feature, requestId, sourceImageKey }) => {
  const collectionName = PROMPT_COLLECTIONS[feature];
  if (!collectionName || !requestId || !sourceImageKey) {
    throw new ApiError(400, 'feature, requestId and sourceImageKey are required');
  }
  const requestIds = [requestId];
  if (mongoose.Types.ObjectId.isValid(requestId)) {
    const objectId = new mongoose.Types.ObjectId(requestId);
    if (!requestIds.some((value) => value instanceof mongoose.Types.ObjectId && value.equals(objectId))) {
      requestIds.push(objectId);
    }
  }
  const rows = await getCollection(collectionName).find({
    kind: 'call',
    provider: { $regex: /^openai$/i },
    request_id: { $in: requestIds },
    source_image_key: sourceImageKey,
  }, {
    projection: {
      _id: 1, request_id: 1, created_at: 1, stage: 1, response_model: 1, model: 1,
      prompt: 1, user_content: 1, input_tokens: 1, output_tokens: 1, total_tokens: 1,
      estimated_cost_usd: 1, prompt_characters: 1, system_prompt_characters: 1,
      user_prompt_characters: 1, status: 1, provider: 1,
    },
  }).sort({ created_at: 1, _id: 1 }).limit(100).toArray();
  return rows.map((row) => ({
    _id: String(row._id), requestId: row.request_id || null,
    date: row.created_at || null, stage: row.stage || 'unknown',
    model: row.response_model || row.model || 'unknown', provider: row.provider || 'openai',
    prompt: row.prompt || '', userContent: row.user_content || [],
    inputTokens: row.input_tokens ?? null, outputTokens: row.output_tokens ?? null,
    totalTokens: row.total_tokens ?? null, estimatedCostUsd: row.estimated_cost_usd ?? null,
    promptCharacters: row.prompt_characters ?? null,
    systemPromptCharacters: row.system_prompt_characters ?? null,
    userPromptCharacters: row.user_prompt_characters ?? null, status: row.status || null,
  }));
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

module.exports = { getPromptRecords, getAnalytics, getUsageAnalytics, getImageUsage, getOpenAiPerImageUsage, getOpenAiImageDetails };
