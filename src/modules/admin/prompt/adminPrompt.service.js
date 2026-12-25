const mongoose = require('mongoose');
const ApiError = require('../../../utils/apiError');
const Pose = require('../pose/pose.model');
const poseGeometryFamilies = require('../pose/poseGeometryFamilies.json');
const { getPoseCategoryIds, inferUnambiguousGender } = require('../pose/adminPoseSelection.helpers');
const {
  PROMPT_COLLECTIONS,
  firstValue,
  numericValue,
  dateValue,
  resolveDateRange,
  estimateGroupCost,
  normalizeTelemetryStages,
  computePromptSimilarityStats,
} = require('./adminPromptUsage.helpers');

const getCollection = (name) => mongoose.connection.collection(name);

const usageCostAccumulators = () => ({
  calls: { $sum: 1 },
  failedCalls: { $sum: { $cond: [{ $eq: ['$__usageStatus', 'failed'] }, 1, 0] } },
  inputTokens: { $sum: { $ifNull: ['$__usageInputTokens', 0] } },
  inputTokenRecords: { $sum: { $cond: [{ $ne: ['$__usageInputTokens', null] }, 1, 0] } },
  outputTokens: { $sum: { $ifNull: ['$__usageOutputTokens', 0] } },
  outputTokenRecords: { $sum: { $cond: [{ $ne: ['$__usageOutputTokens', null] }, 1, 0] } },
  cachedInputTokens: { $sum: { $ifNull: ['$__usageCachedTokens', 0] } },
  imageTokens: { $sum: { $ifNull: ['$__usageImageTokens', 0] } },
  imageTokenRecords: { $sum: { $cond: [{ $ne: ['$__usageImageTokens', null] }, 1, 0] } },
  costUsd: { $sum: { $ifNull: ['$__usageCost', 0] } },
  costRecords: { $sum: { $cond: [{ $ne: ['$__usageCost', null] }, 1, 0] } },
  inputTokensWithoutCost: { $sum: { $cond: [{ $eq: ['$__usageCost', null] }, { $ifNull: ['$__usageInputTokens', 0] }, 0] } },
  outputTokensWithoutCost: { $sum: { $cond: [{ $eq: ['$__usageCost', null] }, { $ifNull: ['$__usageOutputTokens', 0] }, 0] } },
  cachedTokensWithoutCost: { $sum: { $cond: [{ $eq: ['$__usageCost', null] }, { $ifNull: ['$__usageCachedTokens', 0] }, 0] } },
  tokenRecordsWithoutCost: {
    $sum: {
      $cond: [{
        $and: [
          { $eq: ['$__usageCost', null] },
          { $ne: ['$__usageInputTokens', null] },
          { $ne: ['$__usageOutputTokens', null] },
        ],
      }, 1, 0],
    },
  },
});

const buildUsagePipeline = (dateRange, filters = {}) => {
  const preMatch = [];
  if (filters.model) {
    preMatch.push({ __usageModel: { $regex: filters.model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } });
  }
  if (filters.requestId) {
    preMatch.push({ __usageRequestId: filters.requestId });
  }
  if (filters.jobId) {
    preMatch.push({ __usageJobId: filters.jobId });
  }

  return [
    ...normalizeTelemetryStages(dateRange),
    ...(preMatch.length ? [{ $match: { $and: preMatch } }] : []),
    {
      $facet: {
        // 1. Actual OpenAI calls ONLY (strictly excludes kind:"cache", provider:"application", kind:"generated")
        rows: [
          { $match: { __isOpenAiCall: true } },
          {
            $group: {
              _id: { model: { $ifNull: ['$__usageModel', 'unknown'] }, stage: '$__usageStage' },
              ...usageCostAccumulators(),
              latencyTotalMs: { $sum: { $ifNull: ['$__usageLatency', 0] } },
              latencyRecords: { $sum: { $cond: [{ $ne: ['$__usageLatency', null] }, 1, 0] } },
              cacheMisses: {
                $sum: {
                  $cond: [{
                    $or: [
                      { $eq: ['$__usageCacheStatus', 'miss'] },
                      { $and: [{ $eq: ['$__usageCacheStatus', ''] }, { $eq: ['$__usageLegacyCacheHit', false] }] },
                    ],
                  }, 1, 0],
                },
              },
              legacyCacheHits: {
                $sum: {
                  $cond: [{ $and: [{ $eq: ['$__usageCacheStatus', ''] }, { $eq: ['$__usageLegacyCacheHit', true] }] }, 1, 0],
                },
              },
              singlePassValidationCalls: {
                $sum: {
                  $cond: [{
                    $regexMatch: { input: { $ifNull: ['$__usageStage', ''] }, regex: '^upload_validation_', options: 'i' },
                  }, 1, 0],
                },
              },
              explicitFallbacks: { $sum: { $cond: ['$__usageIsFallbackFlag', 1, 0] } },
            },
          },
        ],
        // 2. Logical cache & single-pass avoided events from kind:"cache"
        cacheSummary: [
          { $match: { __isCacheDoc: true } },
          {
            $addFields: {
              __evCount: { $ifNull: ['$__usageAvoidedCalls', 1] },
              __isSinglePassAvoidance: { $eq: ['$__usageCacheSource', 'single_pass_validation'] },
            },
          },
          {
            $group: {
              _id: { stage: '$__usageStage', source: { $ifNull: ['$__usageCacheSource', 'unknown'] } },
              rawDocs: { $sum: 1 },
              avoidedCalls: { $sum: '$__evCount' },
              cacheHits: { $sum: { $cond: ['$__isSinglePassAvoidance', 0, '$__evCount'] } },
              singlePassAvoided: { $sum: { $cond: ['$__isSinglePassAvoidance', '$__evCount', 0] } },
              estimatedSavedUsd: { $sum: { $ifNull: ['$__usageSavedUsd', 0] } },
              savedInputTokens: { $sum: { $ifNull: ['$__usageSavedTokens', 0] } },
              savedOutputTokens: { $sum: { $ifNull: ['$__usageSavedOutputTokens', 0] } },
              latencyTotalMs: { $sum: { $ifNull: ['$__usageLatency', 0] } },
              latencyRecords: { $sum: { $cond: [{ $ne: ['$__usageLatency', null] }, 1, 0] } },
            },
          },
        ],
        // 3. Daily / Weekly / Monthly trends (calls vs avoided + actual spend vs saved)
        dailyTrend: [
          { $match: { __usageDate: { $ne: null }, $or: [{ __isOpenAiCall: true }, { __isCacheDoc: true }] } },
          {
            $group: {
              _id: {
                date: { $dateToString: { format: '%Y-%m-%d', date: '$__usageDate', timezone: 'UTC' } },
                model: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__usageModel', 'unknown'] }, '__cache__'] },
              },
              calls: { $sum: { $cond: ['$__isOpenAiCall', 1, 0] } },
              avoidedCalls: { $sum: { $cond: ['$__isCacheDoc', { $ifNull: ['$__usageAvoidedCalls', 1] }, 0] } },
              estimatedSavedUsd: { $sum: { $cond: ['$__isCacheDoc', { $ifNull: ['$__usageSavedUsd', 0] }, 0] } },
              costUsd: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__usageCost', 0] }, 0] } },
              costRecords: { $sum: { $cond: [{ $and: ['$__isOpenAiCall', { $ne: ['$__usageCost', null] }] }, 1, 0] } },
              inputTokensWithoutCost: { $sum: { $cond: [{ $and: ['$__isOpenAiCall', { $eq: ['$__usageCost', null] }] }, { $ifNull: ['$__usageInputTokens', 0] }, 0] } },
              outputTokensWithoutCost: { $sum: { $cond: [{ $and: ['$__isOpenAiCall', { $eq: ['$__usageCost', null] }] }, { $ifNull: ['$__usageOutputTokens', 0] }, 0] } },
              cachedTokensWithoutCost: { $sum: { $cond: [{ $and: ['$__isOpenAiCall', { $eq: ['$__usageCost', null] }] }, { $ifNull: ['$__usageCachedTokens', 0] }, 0] } },
              tokenRecordsWithoutCost: {
                $sum: {
                  $cond: [{
                    $and: [
                      '$__isOpenAiCall',
                      { $eq: ['$__usageCost', null] },
                      { $ne: ['$__usageInputTokens', null] },
                      { $ne: ['$__usageOutputTokens', null] },
                    ],
                  }, 1, 0],
                },
              },
            },
          },
        ],
        // 4. Flux / generated assets summary without double-counting Flux calls + generated docs
        requestAggregates: [
          { $match: { __usageRequestId: { $ne: null } } },
          {
            $group: {
              _id: '$__usageRequestId',
              createdAt: { $min: '$__usageDate' },
              jobId: { $max: '$__usageJobId' },
              ownerId: { $max: '$__usageOwnerId' },
              openAiCalls: { $sum: { $cond: ['$__isOpenAiCall', 1, 0] } },
              failedOpenAiCalls: { $sum: { $cond: [{ $and: ['$__isOpenAiCall', { $eq: ['$__usageStatus', 'failed'] }] }, 1, 0] } },
              inputTokens: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__usageInputTokens', 0] }, 0] } },
              outputTokens: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__usageOutputTokens', 0] }, 0] } },
              cachedInputTokens: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__usageCachedTokens', 0] }, 0] } },
              imageTokens: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__usageImageTokens', 0] }, 0] } },
              openAiCostUsd: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__usageCost', 0] }, 0] } },
              openAiCostRecords: { $sum: { $cond: [{ $and: ['$__isOpenAiCall', { $ne: ['$__usageCost', null] }] }, 1, 0] } },
              cacheHits: {
                $sum: {
                  $cond: [
                    { $and: ['$__isCacheDoc', { $ne: ['$__usageCacheSource', 'single_pass_validation'] }] },
                    { $ifNull: ['$__usageAvoidedCalls', 1] },
                    0,
                  ],
                },
              },
              singlePassAvoided: {
                $sum: {
                  $cond: [
                    { $and: ['$__isCacheDoc', { $eq: ['$__usageCacheSource', 'single_pass_validation'] }] },
                    { $ifNull: ['$__usageAvoidedCalls', 1] },
                    0,
                  ],
                },
              },
              cacheMisses: {
                $sum: {
                  $cond: [{
                    $and: [
                      '$__isOpenAiCall',
                      {
                        $or: [
                          { $eq: ['$__usageCacheStatus', 'miss'] },
                          { $and: [{ $eq: ['$__usageCacheStatus', ''] }, { $eq: ['$__usageLegacyCacheHit', false] }] },
                        ],
                      },
                    ],
                  }, 1, 0],
                },
              },
              avoidedCalls: { $sum: { $cond: ['$__isCacheDoc', { $ifNull: ['$__usageAvoidedCalls', 1] }, 0] } },
              estimatedSavedUsd: { $sum: { $cond: ['$__isCacheDoc', { $ifNull: ['$__usageSavedUsd', 0] }, 0] } },
              singlePassCalls: {
                $sum: {
                  $cond: [{
                    $and: [
                      '$__isOpenAiCall',
                      { $regexMatch: { input: { $ifNull: ['$__usageStage', ''] }, regex: '^upload_validation_', options: 'i' } },
                    ],
                  }, 1, 0],
                },
              },
              explicitFallbacks: { $sum: { $cond: [{ $and: ['$__isOpenAiCall', '$__usageIsFallbackFlag'] }, 1, 0] } },
              generatedImages: { $sum: { $cond: ['$__isGeneratedDoc', { $ifNull: ['$output_image_count', 1] }, 0] } },
              generatedCredits: { $sum: { $cond: ['$__isGeneratedDoc', { $ifNull: ['$__usageCredits', 0] }, 0] } },
              fluxCallCredits: { $sum: { $cond: ['$__isFluxCall', { $ifNull: ['$__usageCredits', 0] }, 0] } },
              generatedPrompt: { $max: { $cond: ['$__isGeneratedDoc', firstValue('$submitted_prompt', '$prompt', null), null] } },
              latencyTotalMs: { $sum: { $ifNull: ['$__usageLatency', 0] } },
              models: { $addToSet: { $cond: ['$__isOpenAiCall', '$__usageModel', '$$REMOVE'] } },
              stages: { $addToSet: '$__usageStage' },
              cacheSources: { $addToSet: { $cond: ['$__isCacheDoc', '$__usageCacheSource', '$$REMOVE'] } },
              statuses: { $addToSet: { $cond: [{ $ne: ['$__usageStatus', ''] }, '$__usageStatus', '$$REMOVE'] } },
            },
          },
        ],
      },
    },
  ];
};

// Look up optional Try-On source context (AiLook vs AiSuggestion + display name) without counting them as calls
const correlateTryonJobs = async (jobIds = []) => {
  const cleanIds = [...new Set(jobIds.filter(Boolean))];
  if (!cleanIds.length) return { byJobId: new Map(), hasTelemetry: true };
  const [looks, suggestions] = await Promise.all([
    getCollection('ailooks').find(
      { pythonJobId: { $in: cleanIds } },
      { projection: { _id: 1, userId: 1, status: 1, pythonJobId: 1, poseId: 1, poseSelection: 1, createdAt: 1, updatedAt: 1 } },
    ).toArray().catch(() => []),
    getCollection('aisuggestions').find(
      { pythonJobId: { $in: cleanIds } },
      { projection: { _id: 1, userId: 1, status: 1, pythonJobId: 1, eventType: 1, poseId: 1, poseSelection: 1, createdAt: 1, updatedAt: 1 } },
    ).toArray().catch(() => []),
  ]);
  const userIds = [...new Set([...looks, ...suggestions].map((d) => d.userId).filter(Boolean))];
  const poseObjectIds = [...new Set([...looks, ...suggestions].map((d) => d.poseId).filter(Boolean))];
  const [users, poses] = await Promise.all([
    userIds.length
      ? getCollection('users').find({ _id: { $in: userIds } }, { projection: { _id: 1, name: 1 } }).toArray().catch(() => [])
      : Promise.resolve([]),
    poseObjectIds.length
      ? getCollection('poses').find({ _id: { $in: poseObjectIds } }, { projection: { _id: 1, name: 1, targetGender: 1 } }).toArray().catch(() => [])
      : Promise.resolve([]),
  ]);
  const userNameMap = new Map(users.map((u) => [String(u._id), u.name || 'User']));
  const poseNameMap = new Map(poses.map((p) => [String(p._id), p.name || 'Pose']));
  const byJobId = new Map();
  for (const look of looks) {
    const poseIdStr = look.poseId ? String(look.poseId) : null;
    byJobId.set(look.pythonJobId, {
      subFeature: 'ai_stylist',
      lookId: String(look._id),
      userId: look.userId ? String(look.userId) : null,
      userName: look.userId ? (userNameMap.get(String(look.userId)) || null) : null,
      status: look.status || null,
      usedSavedPose: Boolean(look.poseId),
      poseId: poseIdStr,
      poseName: poseIdStr ? (poseNameMap.get(poseIdStr) || null) : null,
      poseSelection: look.poseSelection || null,
      durationMs: look.createdAt && look.updatedAt ? Math.max(0, new Date(look.updatedAt) - new Date(look.createdAt)) : null,
    });
  }
  for (const sug of suggestions) {
    const poseIdStr = sug.poseId ? String(sug.poseId) : null;
    byJobId.set(sug.pythonJobId, {
      subFeature: 'ai_suggestion',
      suggestionId: String(sug._id),
      userId: sug.userId ? String(sug.userId) : null,
      userName: sug.userId ? (userNameMap.get(String(sug.userId)) || null) : null,
      status: sug.status || null,
      usedSavedPose: Boolean(sug.poseId),
      poseId: poseIdStr,
      poseName: poseIdStr ? (poseNameMap.get(poseIdStr) || null) : null,
      poseSelection: sug.poseSelection || null,
      durationMs: sug.createdAt && sug.updatedAt ? Math.max(0, new Date(sug.updatedAt) - new Date(sug.createdAt)) : null,
    });
  }
  return { byJobId };
};

const toPeriodKey = (dateStr, granularity) => {
  if (granularity === 'monthly') return dateStr.slice(0, 7);
  if (granularity === 'weekly') {
    const dt = new Date(`${dateStr}T00:00:00Z`);
    const day = dt.getUTCDay() || 7;
    dt.setUTCDate(dt.getUTCDate() + 4 - day);
    const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((dt - yearStart) / 86400000) + 1) / 7);
    return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
  }
  return dateStr;
};

const getUsageAnalytics = async (filters = {}) => {
  const {
    days = '30',
    startDate = '',
    endDate = '',
    feature: featureFilter = 'all',
    provider: providerFilter = 'all',
    granularity = 'daily',
    cacheSource = '',
    user = '',
    requestId = '',
    jobId = '',
    status = '',
    model = '',
  } = filters;
  const dateRange = resolveDateRange({ days, startDate, endDate });

  const collections = await Promise.all(
    Object.entries(PROMPT_COLLECTIONS).map(async ([feature, name]) => {
      const [result = { rows: [], cacheSummary: [], dailyTrend: [], requestAggregates: [] }] =
        await getCollection(name).aggregate(buildUsagePipeline(dateRange, filters)).toArray();
      return { feature, ...result };
    }),
  );

  // Correlate Try-On requests with AiLook / AiSuggestion metadata (read-only, zero extra call counting)
  const allJobIds = collections.flatMap((c) => c.requestAggregates.map((r) => r.jobId)).filter(Boolean);
  const { byJobId } = await correlateTryonJobs(allJobIds);

  // Build request-level records across all collections
  let requestRecords = collections.flatMap((col) => col.requestAggregates.map((req) => {
    const corr = req.jobId ? byJobId.get(req.jobId) : null;
    const subFeature = corr?.subFeature || (col.feature === 'cloth' ? 'cloth' : col.feature === 'jewellery' ? 'jewellery' : 'tryon');
    const resolvedUserId = req.ownerId || corr?.userId || null;
    const resolvedUserName = corr?.userName || null;
    const resolvedStatus = corr?.status || (req.failedOpenAiCalls > 0 ? 'failed' : (req.statuses[0] || (req.generatedImages > 0 || req.cacheHits > 0 ? 'success' : 'unknown')));
    const fallbacks = Math.max(req.explicitFallbacks || 0, Math.max(0, (req.singlePassCalls || 0) - (req.singlePassAvoided || 0)));
    const credits = req.generatedImages > 0 ? req.generatedCredits : req.fluxCallCredits;
    return {
      requestId: req._id,
      jobId: req.jobId || null,
      feature: col.feature,
      subFeature,
      userId: resolvedUserId,
      userName: resolvedUserName,
      createdAt: req.createdAt,
      status: resolvedStatus,
      models: req.models || [],
      stages: req.stages || [],
      cacheSources: req.cacheSources || [],
      openAiCalls: req.openAiCalls || 0,
      failedOpenAiCalls: req.failedOpenAiCalls || 0,
      isZeroOpenAiCall: (req.openAiCalls || 0) === 0 && ((req.cacheHits || 0) > 0 || (req.generatedImages || 0) > 0),
      inputTokens: req.openAiCalls > 0 ? req.inputTokens : 0,
      outputTokens: req.openAiCalls > 0 ? req.outputTokens : 0,
      cachedInputTokens: req.openAiCalls > 0 ? req.cachedInputTokens : 0,
      imageTokens: req.openAiCalls > 0 ? req.imageTokens : 0,
      openAiCostUsd: req.openAiCostRecords > 0 ? req.openAiCostUsd : (req.openAiCalls === 0 ? 0 : null),
      costSource: req.openAiCalls === 0 ? 'zero_call_cached' : req.openAiCostRecords > 0 ? 'recorded' : 'unavailable',
      cacheHits: req.cacheHits || 0,
      cacheMisses: req.cacheMisses || 0,
      singlePassAvoided: req.singlePassAvoided || 0,
      avoidedCalls: req.avoidedCalls || 0,
      estimatedSavedUsd: req.estimatedSavedUsd || 0,
      singlePassAttempts: req.singlePassCalls || 0,
      singlePassSuccesses: req.singlePassAvoided || 0,
      fallbacks,
      usedSavedPose: corr?.usedSavedPose || false,
      poseId: corr?.poseId || null,
      poseName: corr?.poseName || null,
      poseSelection: corr?.poseSelection || null,
      generatedImages: req.generatedImages || 0,
      fluxCredits: credits || 0,
      processingTimeMs: corr?.durationMs ?? (req.latencyTotalMs > 0 ? Math.round(req.latencyTotalMs) : null),
      generatedPrompt: req.generatedPrompt || null,
    };
  }));

  // Apply post-correlation filters cleanly (user, subFeature, provider, status, cacheSource, requestId, jobId, model)
  if (featureFilter !== 'all') {
    requestRecords = requestRecords.filter((r) => {
      if (featureFilter === 'wardrobe') return r.feature === 'cloth';
      if (featureFilter === 'ai_stylist' || featureFilter === 'ai_suggestion') return r.subFeature === featureFilter;
      return r.feature === featureFilter;
    });
  }
  if (user) {
    const q = user.toLowerCase();
    requestRecords = requestRecords.filter((r) => `${r.userId || ''} ${r.userName || ''}`.toLowerCase().includes(q));
  }
  if (status) {
    const s = status.toLowerCase();
    requestRecords = requestRecords.filter((r) => String(r.status || '').toLowerCase() === s);
  }
  if (cacheSource) {
    const cs = cacheSource.toLowerCase();
    requestRecords = requestRecords.filter((r) => (r.cacheSources || []).some((x) => String(x).toLowerCase() === cs));
  }
  if (providerFilter === 'openai') {
    requestRecords = requestRecords.filter((r) => r.openAiCalls > 0);
  } else if (providerFilter === 'flux1') {
    requestRecords = requestRecords.filter((r) => r.generatedImages > 0 || r.fluxCredits > 0);
  }

  // Filter rows matching feature/provider if narrowed
  const activeColSet = collections.filter((col) => {
    if (featureFilter === 'all') return true;
    if (featureFilter === 'wardrobe') return col.feature === 'cloth';
    if (featureFilter === 'ai_stylist' || featureFilter === 'ai_suggestion') return col.feature === 'tryon';
    return col.feature === featureFilter;
  });

  const rows = [];
  for (const col of activeColSet) {
    for (const group of col.rows) {
      const { explicitCost, estimatedCostUsd } = estimateGroupCost(group._id.model, group);
      rows.push({
        feature: col.feature,
        stage: group._id.stage,
        model: group._id.model,
        calls: group.calls,
        failedCalls: group.failedCalls || 0,
        inputTokens: group.inputTokenRecords ? group.inputTokens : null,
        outputTokens: group.outputTokenRecords ? group.outputTokens : null,
        cachedInputTokens: group.cachedInputTokens || 0,
        imageTokens: group.imageTokenRecords ? group.imageTokens : null,
        estimatedCostUsd,
        costSource: explicitCost ? 'recorded' : estimatedCostUsd === null ? 'unavailable' : 'estimated',
        avgLatencyMs: group.latencyRecords ? group.latencyTotalMs / group.latencyRecords : null,
        latencySamples: group.latencyRecords,
        cacheHits: group.legacyCacheHits > 0 ? group.legacyCacheHits : null,
        cacheMisses: group.cacheMisses > 0 ? group.cacheMisses : null,
        cacheHitRate: null,
      });
    }
  }

  // Aggregate logical cache & single-pass metrics across active collections without double counting
  const cacheBySource = {};
  const reuseByAsset = { avatar: 0, garment: 0, jewellery: 0, pose: 0, other: 0 };
  let rawCacheDocs = 0;
  let rawCacheHitDocs = 0;
  let rawSinglePassDocs = 0;
  let cacheHits = 0;
  let singlePassAvoidedCalls = 0;
  let estimatedSavedUsd = 0;
  let cacheSavedUsd = 0;
  let singlePassSavedUsd = 0;

  for (const col of activeColSet) {
    for (const c of col.cacheSummary) {
      const src = c._id.source || 'unknown';
      const stg = String(c._id.stage || '').toLowerCase();
      rawCacheDocs += c.rawDocs;
      if (src === 'single_pass_validation') {
        rawSinglePassDocs += c.rawDocs;
        singlePassAvoidedCalls += c.singlePassAvoided;
        singlePassSavedUsd += c.estimatedSavedUsd;
      } else {
        rawCacheHitDocs += c.rawDocs;
        cacheHits += c.cacheHits;
        cacheSavedUsd += c.estimatedSavedUsd;
        if (stg.includes('avatar')) reuseByAsset.avatar += c.cacheHits;
        else if (stg.includes('garment')) reuseByAsset.garment += c.cacheHits;
        else if (stg.includes('accessory') || stg.includes('jewel')) reuseByAsset.jewellery += c.cacheHits;
        else if (stg.includes('pose')) reuseByAsset.pose += c.cacheHits;
        else reuseByAsset.other += c.cacheHits;
      }
      cacheBySource[src] = (cacheBySource[src] || 0) + c.avoidedCalls;
      estimatedSavedUsd += c.estimatedSavedUsd;
    }
  }

  // Add legacy cache hits if any older non-kind:"cache" records had cache_hit: true
  const legacyHits = rows.reduce((sum, r) => sum + (r.cacheHits || 0), 0);
  const totalCacheHits = cacheHits + legacyHits;
  const totalCacheMisses = activeColSet.reduce(
    (sum, col) => sum + col.rows.reduce((s, g) => s + (g.cacheMisses || 0), 0),
    0,
  );
  const totalAvoidedCalls = totalCacheHits + singlePassAvoidedCalls;

  // Trend series grouped by UTC day + requested granularity (daily / weekly / monthly)
  const dailyGroups = new Map();
  for (const col of activeColSet) {
    for (const g of col.dailyTrend) {
      const cur = dailyGroups.get(g._id.date) || {
        date: g._id.date, calls: 0, avoidedCalls: 0, estimatedCostUsd: 0, estimatedSavedUsd: 0, costSamples: 0,
      };
      cur.calls += g.calls;
      cur.avoidedCalls += g.avoidedCalls;
      cur.estimatedSavedUsd += g.estimatedSavedUsd;
      if (g._id.model !== '__cache__') {
        const est = estimateGroupCost(g._id.model, g).estimatedCostUsd;
        if (est !== null) {
          cur.estimatedCostUsd += est;
          cur.costSamples += 1;
        }
      }
      dailyGroups.set(g._id.date, cur);
    }
  }
  const dailyTrend = [...dailyGroups.values()]
    .map(({ date, calls, avoidedCalls, estimatedCostUsd, estimatedSavedUsd: saved, costSamples }) => ({
      date,
      calls,
      avoidedCalls,
      estimatedCostUsd: costSamples ? Number(estimatedCostUsd.toFixed(8)) : null,
      estimatedSavedUsd: Number(saved.toFixed(8)),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const periodGroups = new Map();
  for (const item of dailyTrend) {
    const key = toPeriodKey(item.date, granularity);
    const cur = periodGroups.get(key) || { period: key, calls: 0, avoidedCalls: 0, estimatedCostUsd: 0, estimatedSavedUsd: 0, costKnown: false };
    cur.calls += item.calls;
    cur.avoidedCalls += item.avoidedCalls;
    cur.estimatedSavedUsd += item.estimatedSavedUsd || 0;
    if (item.estimatedCostUsd !== null) {
      cur.estimatedCostUsd += item.estimatedCostUsd;
      cur.costKnown = true;
    }
    periodGroups.set(key, cur);
  }
  const trendByGranularity = [...periodGroups.values()].map((p) => ({
    period: p.period,
    calls: p.calls,
    avoidedCalls: p.avoidedCalls,
    estimatedCostUsd: p.costKnown ? Number(p.estimatedCostUsd.toFixed(8)) : null,
    estimatedSavedUsd: Number(p.estimatedSavedUsd.toFixed(8)),
  }));

  const isSubFiltered = Boolean(
    user || status || cacheSource || providerFilter !== 'all'
    || featureFilter === 'ai_stylist' || featureFilter === 'ai_suggestion',
  );
  const sumField = (field) => rows.reduce((sum, r) => sum + (typeof r[field] === 'number' ? r[field] : 0), 0);
  const totalCalls = isSubFiltered
    ? requestRecords.reduce((s, r) => s + r.openAiCalls, 0)
    : sumField('calls');
  const failedCalls = isSubFiltered
    ? requestRecords.reduce((s, r) => s + r.failedOpenAiCalls, 0)
    : sumField('failedCalls');
  const inputTokens = isSubFiltered
    ? (requestRecords.some((r) => r.openAiCalls > 0) ? requestRecords.reduce((s, r) => s + r.inputTokens, 0) : null)
    : (rows.some((r) => r.inputTokens !== null) ? sumField('inputTokens') : null);
  const outputTokens = isSubFiltered
    ? (requestRecords.some((r) => r.openAiCalls > 0) ? requestRecords.reduce((s, r) => s + r.outputTokens, 0) : null)
    : (rows.some((r) => r.outputTokens !== null) ? sumField('outputTokens') : null);
  const cachedInputTokens = isSubFiltered
    ? requestRecords.reduce((s, r) => s + r.cachedInputTokens, 0)
    : sumField('cachedInputTokens');
  const imageTokens = isSubFiltered
    ? (requestRecords.some((r) => r.imageTokens > 0) ? requestRecords.reduce((s, r) => s + r.imageTokens, 0) : null)
    : (rows.some((r) => r.imageTokens !== null) ? sumField('imageTokens') : null);
  const actualCostUsd = isSubFiltered
    ? (requestRecords.some((r) => r.openAiCostUsd !== null) ? requestRecords.reduce((s, r) => s + (r.openAiCostUsd || 0), 0) : null)
    : (rows.some((r) => r.estimatedCostUsd !== null)
      ? rows.reduce((sum, r) => sum + (r.estimatedCostUsd || 0), 0)
      : null);
  const latencySamples = sumField('latencySamples');
  const effCacheHits = isSubFiltered ? requestRecords.reduce((s, r) => s + r.cacheHits, 0) : totalCacheHits;
  const effCacheMisses = isSubFiltered ? requestRecords.reduce((s, r) => s + r.cacheMisses, 0) : totalCacheMisses;
  const effSinglePassAvoided = isSubFiltered ? requestRecords.reduce((s, r) => s + r.singlePassAvoided, 0) : singlePassAvoidedCalls;
  const effTotalAvoided = effCacheHits + effSinglePassAvoided;
  const effEstimatedSavedUsd = isSubFiltered
    ? requestRecords.reduce((s, r) => s + r.estimatedSavedUsd, 0)
    : estimatedSavedUsd;
  const cacheEvents = effCacheHits + effCacheMisses;

  const singlePassAttempts = requestRecords.reduce((s, r) => s + r.singlePassAttempts, 0);
  const singlePassSuccesses = requestRecords.reduce((s, r) => s + r.singlePassSuccesses, 0);
  const singlePassFallbacks = requestRecords.reduce((s, r) => s + r.fallbacks, 0);
  const zeroOpenAiCallRequests = requestRecords.filter((r) => r.isZeroOpenAiCall).length;
  const savedPoseReuseRequests = requestRecords.filter((r) => r.usedSavedPose).length;
  const totalRequests = requestRecords.length;
  const totalGeneratedImages = requestRecords.reduce((s, r) => s + r.generatedImages, 0);
  const totalFluxCredits = requestRecords.reduce((s, r) => s + r.fluxCredits, 0);
  const processingSamples = requestRecords.filter((r) => r.processingTimeMs !== null);
  const avgProcessingTimeMs = processingSamples.length
    ? processingSamples.reduce((s, r) => s + r.processingTimeMs, 0) / processingSamples.length
    : null;

  const promptSimilarity = computePromptSimilarityStats(requestRecords.map((r) => r.generatedPrompt).filter(Boolean));

  // Build non-double-counted feature breakdown across all known AI modules
  const subFeatureMap = new Map();
  for (const r of requestRecords) {
    const k = r.subFeature;
    const cur = subFeatureMap.get(k) || {
      feature: k,
      requests: 0,
      zeroCallRequests: 0,
      openAiCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      actualOpenAiUsd: 0,
      cacheHits: 0,
      avoidedCalls: 0,
      estimatedSavedUsd: 0,
      generatedImages: 0,
      fluxCredits: 0,
    };
    cur.requests += 1;
    cur.zeroCallRequests += r.isZeroOpenAiCall ? 1 : 0;
    cur.openAiCalls += r.openAiCalls;
    cur.inputTokens += r.inputTokens;
    cur.outputTokens += r.outputTokens;
    cur.actualOpenAiUsd += r.openAiCostUsd || 0;
    cur.cacheHits += r.cacheHits;
    cur.avoidedCalls += r.avoidedCalls;
    cur.estimatedSavedUsd += r.estimatedSavedUsd;
    cur.generatedImages += r.generatedImages;
    cur.fluxCredits += r.fluxCredits;
    subFeatureMap.set(k, cur);
  }

  const telemetryCoverage = [
    { feature: 'cloth', label: 'Cloth Extraction', status: 'instrumented', collection: 'cloth_prompts', note: 'Python Studio garment extraction OpenAI + Flux1 calls' },
    { feature: 'jewellery', label: 'Jewellery Extraction', status: 'instrumented', collection: 'jewellery_prompts', note: 'Python Studio jewellery OpenAI + Flux1 calls' },
    { feature: 'tryon', label: 'Virtual Try-On', status: 'instrumented', collection: 'tryon_prompts', note: 'Python Virtual Try-On OpenAI + cache + Flux1 calls' },
    { feature: 'ai_stylist', label: 'AI Stylist', status: 'correlated_via_tryon', collection: 'ailooks -> tryon_prompts', note: 'Correlated to tryon_prompts via pythonJobId (not double-counted)' },
    { feature: 'ai_suggestion', label: 'AI Suggestion', status: 'correlated_via_tryon', collection: 'aisuggestions -> tryon_prompts', note: 'Try-On execution correlated via pythonJobId; Gemini text curation telemetry unavailable' },
    { feature: 'wardrobe', label: 'Wardrobe', status: 'mapped_via_cloth', collection: 'cloth_prompts', note: 'Wardrobe additions route through Cloth Extraction' },
    { feature: 'pantry', label: 'Pantry / Kitchen Box', status: 'not_instrumented', collection: null, note: 'No AI provider telemetry logged; not counted as zero expenditure' },
  ];

  // Attach request-level preview list (top 20 most recent) + full summaries without inflating /usage payload
  const sortedRequests = [...requestRecords].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

  // Pose selection telemetry (deterministic backend selection is never counted as OpenAI spend)
  const tryonReqs = [...requestRecords]
    .filter((r) => r.feature === 'tryon')
    .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  const poseCounts = new Map();
  const geometryCounts = new Map();
  const modeCounts = new Map();
  const lastPoseByUser = new Map();
  const lastGeometryByUser = new Map();
  let consecutiveRepeats = 0;
  let consecutiveGeometryRepeats = 0;
  let unknownGeometryRecords = 0;
  let primaryPoolSum = 0;
  let candidatePoolSum = 0;
  let poolSampleCount = 0;
  for (const r of tryonReqs) {
    if (r.poseId) {
      const prev = poseCounts.get(r.poseId) || { poseId: r.poseId, poseName: r.poseName || r.poseId, count: 0 };
      prev.count += 1;
      poseCounts.set(r.poseId, prev);
      const uKey = String(r.userId || 'global');
      if (lastPoseByUser.get(uKey) === r.poseId) consecutiveRepeats += 1;
      lastPoseByUser.set(uKey, r.poseId);
      const geometryFamilyId = r.poseSelection?.geometryFamilyId
        || poseGeometryFamilies[String(r.poseId)]?.geometryFamilyId
        || null;
      if (geometryFamilyId) {
        const family = geometryCounts.get(geometryFamilyId) || { geometryFamilyId, count: 0 };
        family.count += 1;
        geometryCounts.set(geometryFamilyId, family);
        if (lastGeometryByUser.get(uKey) === geometryFamilyId) consecutiveGeometryRepeats += 1;
        lastGeometryByUser.set(uKey, geometryFamilyId);
      } else {
        unknownGeometryRecords += 1;
        lastGeometryByUser.set(uKey, null);
      }
    }
    const sel = r.poseSelection;
    if (sel?.mode) {
      modeCounts.set(sel.mode, (modeCounts.get(sel.mode) || 0) + 1);
    }
    if (typeof sel?.candidatePoolSize === 'number' && sel.candidatePoolSize > 0) {
      primaryPoolSum += Number(sel.primaryPoolSize || 0);
      candidatePoolSum += Number(sel.candidatePoolSize || 0);
      poolSampleCount += 1;
    }
  }
  const catalogPoses = await Pose.find({}).select('_id imageFilename clothCategoryId clothCategoryIds targetGender isActive').lean();
  const activeCatalogPoses = catalogPoses.filter((pose) => pose.isActive !== false);
  const catalogFamilies = new Map();
  for (const pose of activeCatalogPoses) {
    const geometry = poseGeometryFamilies[String(pose._id)];
    if (geometry?.imageFilename === pose.imageFilename && geometry.geometryFamilyId) {
      catalogFamilies.set(geometry.geometryFamilyId, (catalogFamilies.get(geometry.geometryFamilyId) || 0) + 1);
    }
  }
  const compatiblePoseIds = activeCatalogPoses.filter((pose) =>
    getPoseCategoryIds(pose).length > 0 && Boolean(inferUnambiguousGender(pose).value)
  ).length;
  const poseAnalytics = {
    totalTryonRequests: tryonReqs.length,
    savedPoseRequests: tryonReqs.filter((r) => r.usedSavedPose).length,
    totalPoseRecords: catalogPoses.length,
    compatiblePoseIds,
    uniqueGeometryFamilies: catalogFamilies.size,
    nearDuplicatePoseGroups: [...catalogFamilies.values()].filter((count) => count > 1).length,
    uniquePosesUsed: poseCounts.size,
    uniqueGeometryFamiliesUsed: geometryCounts.size,
    consecutiveRepeats,
    consecutiveGeometryRepeats,
    unknownOrLowConfidenceGeometryRecords: unknownGeometryRecords,
    avgPrimaryPoolSize: poolSampleCount > 0 ? Number((primaryPoolSum / poolSampleCount).toFixed(2)) : null,
    avgCandidatePoolSize: poolSampleCount > 0 ? Number((candidatePoolSum / poolSampleCount).toFixed(2)) : null,
    selectionModes: [...modeCounts.entries()].map(([mode, count]) => ({ mode, count })),
    distribution: [...poseCounts.values()].sort((a, b) => b.count - a.count).slice(0, 12),
    geometryDistribution: [...geometryCounts.values()].sort((a, b) => b.count - a.count).slice(0, 12),
  };

  return {
    days,
    startDate: startDate || null,
    endDate: endDate || null,
    granularity,
    totalCalls,
    failedCalls,
    totalRequests,
    zeroOpenAiCallRequests,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    imageTokens,
    textInputTokens: inputTokens !== null && imageTokens !== null ? Math.max(0, inputTokens - imageTokens) : null,
    // Keep estimatedCostUsd key for existing consumers; value reflects actual/recorded or fallback-estimated OpenAI spend ONLY (never savings)
    estimatedCostUsd: actualCostUsd !== null ? Number(actualCostUsd.toFixed(8)) : null,
    actualOpenAiCostUsd: actualCostUsd !== null ? Number(actualCostUsd.toFixed(8)) : null,
    estimatedSavedUsd: Number(effEstimatedSavedUsd.toFixed(8)),
    cacheSavedUsd: Number(cacheSavedUsd.toFixed(8)),
    singlePassSavedUsd: Number(singlePassSavedUsd.toFixed(8)),
    avgCostPerCallUsd: totalCalls > 0 && actualCostUsd !== null ? Number((actualCostUsd / totalCalls).toFixed(8)) : null,
    avgCostPerRequestUsd: totalRequests > 0 && actualCostUsd !== null ? Number((actualCostUsd / totalRequests).toFixed(8)) : null,
    cacheHits: cacheEvents > 0 || rawCacheDocs > 0 ? effCacheHits : null,
    cacheMisses: cacheEvents > 0 ? effCacheMisses : null,
    cacheHitRate: cacheEvents > 0 ? effCacheHits / cacheEvents : null,
    singlePassAvoidedCalls: effSinglePassAvoided,
    totalAvoidedCalls: effTotalAvoided,
    cacheReconciliation: {
      rawCacheDocuments: rawCacheDocs,
      rawCacheHitDocuments: rawCacheHitDocs,
      rawSinglePassDocuments: rawSinglePassDocs,
      logicalCacheHits: totalCacheHits,
      logicalCacheMisses: totalCacheMisses,
      logicalSinglePassAvoided: singlePassAvoidedCalls,
      logicalTotalAvoided: totalAvoidedCalls,
      bySource: cacheBySource,
      byAsset: {
        avatarAnalysisReuse: reuseByAsset.avatar,
        garmentAnalysisReuse: reuseByAsset.garment,
        jewelleryAnalysisReuse: reuseByAsset.jewellery,
        poseCacheReuse: reuseByAsset.pose,
        savedPoseCatalogReuseRequests: savedPoseReuseRequests,
      },
    },
    singlePass: {
      attempts: singlePassAttempts,
      successes: singlePassSuccesses,
      fallbacks: singlePassFallbacks,
      successRate: singlePassAttempts > 0 ? singlePassSuccesses / singlePassAttempts : null,
      fallbackRate: singlePassAttempts > 0 ? singlePassFallbacks / singlePassAttempts : null,
    },
    generatedImages: totalGeneratedImages,
    fluxCredits: totalFluxCredits,
    avgLatencyMs: latencySamples
      ? rows.reduce((sum, r) => sum + ((r.avgLatencyMs || 0) * r.latencySamples), 0) / latencySamples
      : null,
    latencySamples,
    avgProcessingTimeMs,
    promptSimilarity,
    costUnavailableCalls: rows.filter((r) => r.costSource === 'unavailable').reduce((sum, r) => sum + r.calls, 0),
    featureBreakdown: [...subFeatureMap.values()],
    poseAnalytics,
    telemetryCoverage,
    rows: rows.sort((a, b) => (b.estimatedCostUsd || 0) - (a.estimatedCostUsd || 0)),
    dailyTrend,
    trendByGranularity,
    recentRequests: sortedRequests.slice(0, 20).map(({ generatedPrompt, ...rest }) => rest),
  };
};

const getUsageRequests = async (query = {}) => {
  const {
    page = 1,
    limit = 20,
    sortBy = 'createdAt',
    sortOrder = 'desc',
    search = '',
    provider = 'all',
    model = '',
    status = '',
    cacheSource = '',
    requestId = '',
    jobId = '',
    user = '',
    feature = 'all',
    days = '30',
    startDate = '',
    endDate = '',
  } = query;

  const dateRange = resolveDateRange({ days, startDate, endDate });
  const collections = await Promise.all(
    Object.entries(PROMPT_COLLECTIONS).map(async ([colFeature, name]) => {
      const [result = { requestAggregates: [] }] = await getCollection(name)
        .aggregate(buildUsagePipeline(dateRange, { requestId, jobId }))
        .toArray();
      return { feature: colFeature, requestAggregates: result.requestAggregates || [] };
    }),
  );
  const allJobIds = collections.flatMap((c) => c.requestAggregates.map((r) => r.jobId)).filter(Boolean);
  const { byJobId } = await correlateTryonJobs(allJobIds);

  let records = collections.flatMap((col) => col.requestAggregates.map((req) => {
    const corr = req.jobId ? byJobId.get(req.jobId) : null;
    const subFeature = corr?.subFeature || col.feature;
    const fallbacks = Math.max(req.explicitFallbacks || 0, Math.max(0, (req.singlePassCalls || 0) - (req.singlePassAvoided || 0)));
    const credits = req.generatedImages > 0 ? req.generatedCredits : req.fluxCallCredits;
    return {
      requestId: req._id,
      jobId: req.jobId || null,
      feature: col.feature,
      subFeature,
      userId: req.ownerId || corr?.userId || null,
      userName: corr?.userName || null,
      createdAt: req.createdAt,
      status: corr?.status || (req.failedOpenAiCalls > 0 ? 'failed' : (req.statuses[0] || (req.generatedImages > 0 || req.cacheHits > 0 ? 'success' : 'unknown'))),
      models: req.models || [],
      providers: [
        ...(req.openAiCalls > 0 ? ['openai'] : []),
        ...(req.generatedImages > 0 || credits > 0 ? ['flux1'] : []),
        ...(req.cacheHits > 0 ? ['cache'] : []),
      ],
      stages: req.stages || [],
      cacheSources: req.cacheSources || [],
      openAiCalls: req.openAiCalls || 0,
      isZeroOpenAiCall: (req.openAiCalls || 0) === 0 && ((req.cacheHits || 0) > 0 || (req.generatedImages || 0) > 0),
      inputTokens: req.inputTokens || 0,
      outputTokens: req.outputTokens || 0,
      imageTokens: req.imageTokens || 0,
      cachedInputTokens: req.cachedInputTokens || 0,
      actualOpenAiCostUsd: req.openAiCostRecords > 0 ? Number(req.openAiCostUsd.toFixed(8)) : (req.openAiCalls === 0 ? 0 : null),
      cacheHits: req.cacheHits || 0,
      cacheMisses: req.cacheMisses || 0,
      singlePassAvoided: req.singlePassAvoided || 0,
      avoidedCalls: req.avoidedCalls || 0,
      estimatedSavedUsd: Number((req.estimatedSavedUsd || 0).toFixed(8)),
      singlePassAttempts: req.singlePassCalls || 0,
      singlePassSuccesses: req.singlePassAvoided || 0,
      fallbacks,
      generatedImages: req.generatedImages || 0,
      fluxCredits: credits || 0,
      processingTimeMs: corr?.durationMs ?? (req.latencyTotalMs > 0 ? Math.round(req.latencyTotalMs) : null),
    };
  }));

  if (feature !== 'all') {
    records = records.filter((r) => (
      feature === 'wardrobe' ? r.feature === 'cloth'
        : (feature === 'ai_stylist' || feature === 'ai_suggestion') ? r.subFeature === feature
          : r.feature === feature
    ));
  }
  if (provider !== 'all') {
    records = records.filter((r) => r.providers.includes(provider));
  }
  if (model) {
    const m = model.toLowerCase();
    records = records.filter((r) => r.models.some((x) => String(x).toLowerCase().includes(m)));
  }
  if (status) {
    const s = status.toLowerCase();
    records = records.filter((r) => String(r.status || '').toLowerCase() === s);
  }
  if (cacheSource) {
    const cs = cacheSource.toLowerCase();
    records = records.filter((r) => r.cacheSources.some((x) => String(x).toLowerCase() === cs));
  }
  if (user) {
    const u = user.toLowerCase();
    records = records.filter((r) => `${r.userId || ''} ${r.userName || ''}`.toLowerCase().includes(u));
  }
  if (search) {
    const q = search.toLowerCase();
    records = records.filter((r) => [
      r.requestId, r.jobId, r.userId, r.userName, r.feature, r.subFeature, r.status,
      ...(r.models || []), ...(r.cacheSources || []), ...(r.stages || []),
    ].some((v) => String(v || '').toLowerCase().includes(q)));
  }

  const direction = sortOrder === 'asc' ? 1 : -1;
  records.sort((a, b) => {
    const av = sortBy === 'createdAt' ? new Date(a.createdAt || 0).getTime() : (a[sortBy] ?? 0);
    const bv = sortBy === 'createdAt' ? new Date(b.createdAt || 0).getTime() : (b[sortBy] ?? 0);
    if (av === bv) return String(b.requestId).localeCompare(String(a.requestId));
    return av > bv ? direction : -direction;
  });

  const total = records.length;
  const skip = (page - 1) * limit;
  return {
    records: records.slice(skip, skip + limit),
    pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
};

const getImageUsage = async ({ days = '30', startDate = '', endDate = '', feature = 'all', page = 1, limit = 10, includeRecords = true } = {}) => {
  const dateRange = resolveDateRange({ days, startDate, endDate });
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
          __imageDate: dateValue(firstValue('$created_at', '$createdAt', '$timestamp', '$date')),
          __images: numericValue('$output_image_count', '$image_count'),
          __estimatedCredits: numericValue('$estimated_credits'),
          __chargedCredits: numericValue('$charged_credits', '$credits'),
          __costUsd: numericValue('$estimated_cost_usd'),
          __promptCharacters: numericValue('$prompt_characters'),
        },
      },
      {
        $match: {
          kind: 'generated',
          ...(dateRange ? { __imageDate: dateRange } : {}),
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

const getOpenAiPerImageUsage = async ({ days = '30', startDate = '', endDate = '' } = {}) => {
  const dateRange = resolveDateRange({ days, startDate, endDate });

  const features = await Promise.all(Object.entries(PROMPT_COLLECTIONS).map(async ([feature, name]) => {
    const collection = getCollection(name);
    const [result = {}] = await collection.aggregate([
      ...normalizeTelemetryStages(dateRange),
      {
        $addFields: {
          __sourceImages: numericValue('$source_image_count'),
          __imageInputCount: numericValue('$image_input_count'),
          __sourceImagesKnown: {
            $cond: [{
              $or: [
                { $ne: [numericValue('$source_image_count'), null] },
                { $gt: [{ $ifNull: [numericValue('$image_input_count'), 0] }, 0] },
              ],
            }, 1, 0],
          },
          __model: firstValue('$response_model', '$model', 'unknown'),
          __sourceImageKey: firstValue('$source_image_key', null),
        },
      },
      {
        $addFields: {
          __sourceImages: {
            $ifNull: [
              '$__sourceImages',
              { $cond: [{ $gt: [{ $ifNull: ['$__imageInputCount', 0] }, 0] }, '$__imageInputCount', 1] },
            ],
          },
          __systemPromptCharacters: { $ifNull: ['$system_prompt_characters', { $strLenCP: { $ifNull: ['$prompt', ''] } }] },
          __userPromptCharacters: {
            $ifNull: ['$user_prompt_characters', {
              $reduce: {
                input: { $cond: [{ $isArray: '$user_content' }, '$user_content', []] },
                initialValue: 0,
                in: {
                  $add: ['$$value', {
                    $cond: [
                      { $eq: ['$$this.type', 'text'] },
                      { $strLenCP: { $ifNull: ['$$this.text', ''] } },
                      0,
                    ],
                  }],
                },
              },
            }],
          },
        },
      },
      {
        $addFields: {
          __promptCharacters: { $ifNull: ['$__usagePromptChars', { $add: ['$__systemPromptCharacters', '$__userPromptCharacters'] }] },
        },
      },
      { $match: { $or: [{ __isOpenAiCall: true }, { __isCacheDoc: true }, { __isGeneratedDoc: true }] } },
      {
        $facet: {
          summary: [
            {
              $group: {
                _id: { $ifNull: ['$request_id', '$_id'] },
                calls: { $sum: { $cond: ['$__isOpenAiCall', 1, 0] } },
                cacheAvoidedCalls: { $sum: { $cond: ['$__isCacheDoc', { $ifNull: ['$__usageAvoidedCalls', 1] }, 0] } },
                estimatedSavedUsd: { $sum: { $cond: ['$__isCacheDoc', { $ifNull: ['$__usageSavedUsd', 0] }, 0] } },
                sourceImages: { $max: '$__sourceImages' },
                sourceImageCountRecorded: { $max: '$__sourceImagesKnown' },
                inputTokens: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__usageInputTokens', 0] }, 0] } },
                inputTokenCalls: { $sum: { $cond: [{ $and: ['$__isOpenAiCall', { $ne: ['$__usageInputTokens', null] }] }, 1, 0] } },
                outputTokens: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__usageOutputTokens', 0] }, 0] } },
                outputTokenCalls: { $sum: { $cond: [{ $and: ['$__isOpenAiCall', { $ne: ['$__usageOutputTokens', null] }] }, 1, 0] } },
                totalTokens: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$total_tokens', 0] }, 0] } },
                totalTokenCalls: { $sum: { $cond: [{ $and: ['$__isOpenAiCall', { $ne: ['$total_tokens', null] }] }, 1, 0] } },
                costUsd: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__usageCost', 0] }, 0] } },
                costCalls: { $sum: { $cond: [{ $and: ['$__isOpenAiCall', { $ne: ['$__usageCost', null] }] }, 1, 0] } },
                promptCharacters: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__promptCharacters', 0] }, 0] } },
                systemPromptCharacters: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__systemPromptCharacters', 0] }, 0] } },
                userPromptCharacters: { $sum: { $cond: ['$__isOpenAiCall', { $ifNull: ['$__userPromptCharacters', 0] }, 0] } },
              },
            },
            {
              $group: {
                _id: null,
                requests: { $sum: 1 },
                zeroCallRequests: { $sum: { $cond: [{ $eq: ['$calls', 0] }, 1, 0] } },
                sourceImages: { $sum: '$sourceImages' },
                requestsWithImageCount: { $sum: '$sourceImageCountRecorded' },
                requestsWithoutImageCount: { $sum: { $subtract: [1, '$sourceImageCountRecorded'] } },
                calls: { $sum: '$calls' },
                avoidedCalls: { $sum: '$cacheAvoidedCalls' },
                estimatedSavedUsd: { $sum: '$estimatedSavedUsd' },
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
            { $match: { __isOpenAiCall: true } },
            {
              $group: {
                _id: { request: { $ifNull: ['$request_id', '$_id'] }, stage: '$__usageStage' },
                calls: { $sum: 1 },
                sourceImages: { $max: '$__sourceImages' },
                inputTokens: { $sum: { $ifNull: ['$__usageInputTokens', 0] } },
                inputTokenCalls: { $sum: { $cond: [{ $ne: ['$__usageInputTokens', null] }, 1, 0] } },
                outputTokens: { $sum: { $ifNull: ['$__usageOutputTokens', 0] } },
                outputTokenCalls: { $sum: { $cond: [{ $ne: ['$__usageOutputTokens', null] }, 1, 0] } },
                totalTokens: { $sum: { $ifNull: ['$total_tokens', 0] } },
                totalTokenCalls: { $sum: { $cond: [{ $ne: ['$total_tokens', null] }, 1, 0] } },
                costUsd: { $sum: { $ifNull: ['$__usageCost', 0] } },
                costCalls: { $sum: { $cond: [{ $ne: ['$__usageCost', null] }, 1, 0] } },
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
            { $match: { __isOpenAiCall: true, __sourceImageKey: { $type: 'string', $ne: '' } } },
            {
              $group: {
                _id: { request: { $ifNull: ['$request_id', '$_id'] }, sourceImageKey: '$__sourceImageKey' },
                requestId: { $first: { $convert: { input: '$request_id', to: 'string', onError: null, onNull: null } } },
                sourceImageKey: { $first: '$__sourceImageKey' },
                feature: { $first: feature },
                date: { $max: '$__usageDate' },
                promptCount: { $sum: 1 },
                promptCharacters: { $sum: { $ifNull: ['$__promptCharacters', 0] } },
                inputTokens: { $sum: { $ifNull: ['$__usageInputTokens', 0] } },
                inputTokenCalls: { $sum: { $cond: [{ $ne: ['$__usageInputTokens', null] }, 1, 0] } },
                outputTokens: { $sum: { $ifNull: ['$__usageOutputTokens', 0] } },
                outputTokenCalls: { $sum: { $cond: [{ $ne: ['$__usageOutputTokens', null] }, 1, 0] } },
                totalTokens: { $sum: { $ifNull: ['$total_tokens', 0] } },
                totalTokenCalls: { $sum: { $cond: [{ $ne: ['$total_tokens', null] }, 1, 0] } },
                costUsd: { $sum: { $ifNull: ['$__usageCost', 0] } },
                costCalls: { $sum: { $cond: [{ $ne: ['$__usageCost', null] }, 1, 0] } },
                stages: { $addToSet: '$__usageStage' },
                sampleStage: { $first: '$__usageStage' },
              },
            },
            { $sort: { date: -1, promptCount: -1 } },
            { $limit: 100 },
          ],
          calls: [
            { $match: { __isOpenAiCall: true } },
            { $sort: { __usageDate: -1, _id: -1 } },
            { $limit: 30 },
            {
              $project: {
                _id: { $toString: '$_id' },
                requestId: { $convert: { input: '$request_id', to: 'string', onError: null, onNull: null } },
                feature,
                date: '$__usageDate',
                stage: '$__usageStage',
                model: '$__model',
                sourceImageCount: '$__sourceImages',
                systemPromptCharacters: '$__systemPromptCharacters',
                userPromptCharacters: '$__userPromptCharacters',
                promptCharacters: '$__promptCharacters',
                inputTokens: '$__usageInputTokens',
                outputTokens: '$__usageOutputTokens',
                totalTokens: '$total_tokens',
                estimatedCostUsd: '$__usageCost',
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
      zeroCallRequests: summary.zeroCallRequests || 0,
      requestsWithImageCount: summary.requestsWithImageCount || 0,
      requestsWithoutImageCount: summary.requestsWithoutImageCount || 0,
      sourceImages: images,
      calls: summary.calls || 0,
      avoidedCalls: summary.avoidedCalls || 0,
      estimatedSavedUsd: Number((summary.estimatedSavedUsd || 0).toFixed(8)),
      callsPerImage: images ? summary.calls / images : null,
      callsPerRequest: summary.requests ? summary.calls / summary.requests : null,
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
      costPerRequestUsd: summary.costCalls && summary.requests ? summary.costUsd / summary.requests : null,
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
      recentCalls: result.calls || [],
    };
  }));

  const totals = features.reduce((sum, item) => ({
    requests: sum.requests + item.requests,
    zeroCallRequests: sum.zeroCallRequests + item.zeroCallRequests,
    sourceImages: sum.sourceImages + item.sourceImages,
    requestsWithImageCount: sum.requestsWithImageCount + item.requestsWithImageCount,
    requestsWithoutImageCount: sum.requestsWithoutImageCount + item.requestsWithoutImageCount,
    calls: sum.calls + item.calls,
    avoidedCalls: sum.avoidedCalls + item.avoidedCalls,
    estimatedSavedUsd: sum.estimatedSavedUsd + item.estimatedSavedUsd,
    totalPromptCharacters: sum.totalPromptCharacters + item.totalPromptCharacters,
    totalCostUsd: sum.totalCostUsd + (item.totalCostUsd || 0),
    costImagesMeasured: sum.costImagesMeasured + item.costImagesMeasured,
    totalTokens: sum.totalTokens + (item.totalTokens || 0),
    tokenImagesMeasured: sum.tokenImagesMeasured + (item.totalTokensPerImage === null ? 0 : item.sourceImages),
  }), {
    requests: 0, zeroCallRequests: 0, sourceImages: 0, requestsWithImageCount: 0, requestsWithoutImageCount: 0,
    calls: 0, avoidedCalls: 0, estimatedSavedUsd: 0, totalPromptCharacters: 0, totalCostUsd: 0, costImagesMeasured: 0,
    totalTokens: 0, tokenImagesMeasured: 0,
  });
  const recentCalls = features.flatMap(({ recentCalls: calls }) => calls)
    .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))
    .slice(0, 30);

  return {
    days,
    ...totals,
    callsPerImage: totals.sourceImages ? totals.calls / totals.sourceImages : null,
    callsPerRequest: totals.requests ? totals.calls / totals.requests : null,
    totalTokensPerImage: totals.tokenImagesMeasured ? totals.totalTokens / totals.tokenImagesMeasured : null,
    promptCharactersPerImage: totals.sourceImages ? totals.totalPromptCharacters / totals.sourceImages : null,
    costPerImageUsd: totals.costImagesMeasured ? totals.totalCostUsd / totals.costImagesMeasured : null,
    costPerRequestUsd: totals.requests ? totals.totalCostUsd / totals.requests : null,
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
    _id: String(row._id),
    requestId: row.request_id || null,
    date: row.created_at || null,
    stage: row.stage || 'unknown',
    model: row.response_model || row.model || 'unknown',
    provider: row.provider || 'openai',
    prompt: row.prompt || '',
    userContent: row.user_content || [],
    inputTokens: row.input_tokens ?? null,
    outputTokens: row.output_tokens ?? null,
    totalTokens: row.total_tokens ?? null,
    estimatedCostUsd: row.estimated_cost_usd ?? null,
    promptCharacters: row.prompt_characters ?? null,
    systemPromptCharacters: row.system_prompt_characters ?? null,
    userPromptCharacters: row.user_prompt_characters ?? null,
    status: row.status || null,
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
    }),
  );

  return {
    total: collectionStats.reduce((sum, item) => sum + item.total, 0),
    collections: collectionStats,
  };
};

module.exports = {
  buildUsagePipeline,
  getPromptRecords,
  getAnalytics,
  getUsageAnalytics,
  getUsageRequests,
  getImageUsage,
  getOpenAiPerImageUsage,
  getOpenAiImageDetails,
};
