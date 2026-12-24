const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const adminPromptService = require('../src/modules/admin/prompt/adminPrompt.service');
const { resolveDateRange, computePromptSimilarityStats, estimateGroupCost } = require('../src/modules/admin/prompt/adminPromptUsage.helpers');
const { parseUsageFilters } = require('../src/modules/admin/prompt/adminPrompt.validation');

test('Stage A date range validation and UTC timezone consistency', () => {
  const custom = parseUsageFilters({ startDate: '2026-12-24', endDate: '2026-12-24', feature: 'ai_stylist', granularity: 'weekly' });
  assert.equal(custom.startDate, '2026-12-24T00:00:00.000Z');
  assert.equal(custom.endDate, '2026-12-24T23:59:59.999Z');
  assert.equal(custom.feature, 'ai_stylist');
  assert.equal(custom.granularity, 'weekly');

  assert.throws(() => parseUsageFilters({ days: '365' }), /days must be one of/);
  assert.throws(() => parseUsageFilters({ startDate: '2026-12-25', endDate: '2026-12-24' }), /startDate must be before/);

  const range = resolveDateRange({ startDate: custom.startDate, endDate: custom.endDate });
  assert.ok(range.$gte instanceof Date);
  assert.ok(range.$lte instanceof Date);
  assert.equal(range.$gte.toISOString(), '2026-12-24T00:00:00.000Z');
  assert.equal(range.$lte.toISOString(), '2026-12-24T23:59:59.999Z');
});

test('Stage A missing telemetry estimation never treats unknown models as $0', () => {
  const unknown = estimateGroupCost('unknown-custom-model', {
    costRecords: 0, tokenRecordsWithoutCost: 1, inputTokensWithoutCost: 5000, outputTokensWithoutCost: 500, cachedTokensWithoutCost: 0, costUsd: 0,
  });
  assert.equal(unknown.estimatedCostUsd, null);

  const known = estimateGroupCost('gpt-4o-mini-2024-07-18', {
    costRecords: 0, tokenRecordsWithoutCost: 1, inputTokensWithoutCost: 100000, outputTokensWithoutCost: 10000, cachedTokensWithoutCost: 20000, costUsd: 0,
  });
  // (80k * 0.15 + 20k * 0.075 + 10k * 0.60) / 1e6 = (0.012 + 0.0015 + 0.006) = 0.0195
  assert.ok(Math.abs(known.estimatedCostUsd - 0.0195) < 1e-9);
});

test('Stage A prompt similarity computes overlap on repeated prompts', () => {
  const stats = computePromptSimilarityStats([
    'Dress the person in black shirt and beige chinos. Keep identity intact.',
    'Dress the person in black shirt and grey jeans. Keep identity intact.',
    'Dress the person in black shirt and grey jeans. Keep identity intact.',
  ]);
  assert.equal(stats.count, 3);
  assert.equal(stats.uniqueCount, 2);
  assert.ok(stats.avgPairwiseSimilarity > 0.7);
  assert.ok(stats.staticSentenceShare > 0.5);
});

// Evaluate aggregation pipeline semantics in JS for edge cases without requiring live DB
const runMockUsageAnalytics = async (docsByCollection, filters = {}) => {
  const origCollection = mongoose.connection.collection;
  const origModel = mongoose.models;
  mongoose.connection.collection = (name) => ({
    aggregate: (pipeline) => ({
      toArray: async () => {
        const docs = docsByCollection[name] || [];
        // Emulate the key semantics of normalizeTelemetryStages + buildUsagePipeline on mock docs
        if (pipeline.some((s) => s.$facet && s.$facet.rows)) {
          const seen = new Set();
          const deduped = [];
          for (const d of docs) {
            const key = d.request_id && d.sequence != null
              ? `${d.request_id}|${d.kind}|${d.stage}|${d.sequence}|${d.item_key || ''}`
              : String(d._id || Math.random());
            if (!seen.has(key)) {
              seen.add(key);
              deduped.push(d);
            }
          }
          const rowsMap = new Map();
          const cacheMap = new Map();
          const dailyMap = new Map();
          const reqMap = new Map();

          for (const d of deduped) {
            const kind = String(d.kind || '').toLowerCase();
            const provider = String(d.provider || '').toLowerCase();
            const model = d.model || d.response_model || 'unknown';
            const stage = d.stage || d.endpoint || kind || 'unknown';
            const isCache = kind === 'cache' || provider === 'application';
            const isGen = kind === 'generated';
            const isSummary = ['request_summary', 'summary', 'template'].includes(kind);
            const isOpenAi = !isCache && !isGen && !isSummary && (provider === 'openai' || (provider === '' && /^gpt-/i.test(model)));
            const isFlux = !isGen && /^flux1?$/i.test(provider);

            if (isOpenAi) {
              const rk = `${model}|${stage}`;
              const r = rowsMap.get(rk) || {
                _id: { model, stage }, calls: 0, failedCalls: 0, inputTokens: 0, inputTokenRecords: 0,
                outputTokens: 0, outputTokenRecords: 0, cachedInputTokens: 0, imageTokens: 0, imageTokenRecords: 0,
                costUsd: 0, costRecords: 0, inputTokensWithoutCost: 0, outputTokensWithoutCost: 0,
                cachedTokensWithoutCost: 0, tokenRecordsWithoutCost: 0, latencyTotalMs: 0, latencyRecords: 0,
                cacheMisses: 0, legacyCacheHits: 0, singlePassValidationCalls: 0, explicitFallbacks: 0,
              };
              r.calls += 1;
              if (String(d.status || '').toLowerCase() === 'failed') r.failedCalls += 1;
              if (typeof d.input_tokens === 'number') { r.inputTokens += d.input_tokens; r.inputTokenRecords += 1; }
              if (typeof d.output_tokens === 'number') { r.outputTokens += d.output_tokens; r.outputTokenRecords += 1; }
              if (typeof d.estimated_cost_usd === 'number') { r.costUsd += d.estimated_cost_usd; r.costRecords += 1; }
              if (String(d.cache_status || '').toLowerCase() === 'miss' || d.cache_hit === false) r.cacheMisses += 1;
              if (d.cache_hit === true && !d.cache_status) r.legacyCacheHits += 1;
              rowsMap.set(rk, r);
            }
            if (isCache) {
              const src = String(d.cache_source || 'unknown').toLowerCase();
              const ck = `${stage}|${src}`;
              const c = cacheMap.get(ck) || { _id: { stage, source: src }, rawDocs: 0, avoidedCalls: 0, cacheHits: 0, singlePassAvoided: 0, estimatedSavedUsd: 0, savedInputTokens: 0, savedOutputTokens: 0, latencyTotalMs: 0, latencyRecords: 0 };
              const ev = d.avoided_calls ?? 1;
              c.rawDocs += 1;
              c.avoidedCalls += ev;
              if (src === 'single_pass_validation') c.singlePassAvoided += ev;
              else c.cacheHits += ev;
              c.estimatedSavedUsd += d.estimated_saved_usd || 0;
              cacheMap.set(ck, c);
            }
            if (d.request_id) {
              const rid = String(d.request_id);
              const q = reqMap.get(rid) || {
                _id: rid, createdAt: d.created_at || null, jobId: d.job_key || null, ownerId: null,
                openAiCalls: 0, failedOpenAiCalls: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0,
                imageTokens: 0, openAiCostUsd: 0, openAiCostRecords: 0, cacheHits: 0, singlePassAvoided: 0,
                cacheMisses: 0, avoidedCalls: 0, estimatedSavedUsd: 0, singlePassCalls: 0, explicitFallbacks: 0,
                generatedImages: 0, generatedCredits: 0, fluxCallCredits: 0, generatedPrompt: null,
                latencyTotalMs: 0, models: [], stages: [], cacheSources: [], statuses: [],
              };
              if (isOpenAi) {
                q.openAiCalls += 1;
                if (String(d.status || '').toLowerCase() === 'failed') q.failedOpenAiCalls += 1;
                q.inputTokens += d.input_tokens || 0;
                q.outputTokens += d.output_tokens || 0;
                if (typeof d.estimated_cost_usd === 'number') { q.openAiCostUsd += d.estimated_cost_usd; q.openAiCostRecords += 1; }
                if (/^upload_validation_/i.test(stage)) q.singlePassCalls += 1;
                if (d.cache_status === 'miss') q.cacheMisses += 1;
              }
              if (isCache) {
                const ev = d.avoided_calls ?? 1;
                q.avoidedCalls += ev;
                q.estimatedSavedUsd += d.estimated_saved_usd || 0;
                if (d.cache_source === 'single_pass_validation') q.singlePassAvoided += ev;
                else q.cacheHits += ev;
                if (d.cache_source && !q.cacheSources.includes(d.cache_source)) q.cacheSources.push(d.cache_source);
              }
              if (isGen) { q.generatedImages += 1; q.generatedCredits += d.charged_credits || 0; }
              if (isFlux) { q.fluxCallCredits += d.charged_credits || 0; }
              reqMap.set(rid, q);
            }
          }
          return [{
            rows: [...rowsMap.values()],
            cacheSummary: [...cacheMap.values()],
            dailyTrend: [...dailyMap.values()],
            requestAggregates: [...reqMap.values()],
          }];
        }
        return [];
      },
    }),
    find: () => ({ toArray: async () => [] }),
  });
  try {
    return await adminPromptService.getUsageAnalytics(filters);
  } finally {
    mongoose.connection.collection = origCollection;
  }
};

test('Stage A handles empty datasets without errors or zero/NaN lies', async () => {
  const res = await runMockUsageAnalytics({ cloth_prompts: [], jewellery_prompts: [], tryon_prompts: [] });
  assert.equal(res.totalCalls, 0);
  assert.equal(res.totalRequests, 0);
  assert.equal(res.actualOpenAiCostUsd, null);
  assert.equal(res.cacheHits, null);
  assert.equal(res.cacheHitRate, null);
  assert.equal(res.estimatedSavedUsd, 0);
});

test('Stage A excludes kind:cache, deduplicates duplicate telemetry, tracks failed calls & zero-call requests', async () => {
  const res = await runMockUsageAnalytics({
    cloth_prompts: [],
    jewellery_prompts: [],
    tryon_prompts: [
      // Request 1: 1 failed OpenAI call + 1 duplicate of the exact same step + 1 L2 mongodb cache hit
      { _id: '1', request_id: 'req1', kind: 'call', sequence: 1, stage: 'upload_validation_garment', provider: 'openai', model: 'gpt-4o-mini', status: 'failed', cache_status: 'miss', input_tokens: 1000, output_tokens: 0, estimated_cost_usd: 0.001 },
      { _id: '1dup', request_id: 'req1', kind: 'call', sequence: 1, stage: 'upload_validation_garment', provider: 'openai', model: 'gpt-4o-mini', status: 'failed', cache_status: 'miss', input_tokens: 1000, output_tokens: 0, estimated_cost_usd: 0.001 },
      { _id: '2', request_id: 'req1', kind: 'cache', sequence: 2, stage: 'avatar_analysis', provider: 'application', model: 'gpt-4o-mini', cache_status: 'hit', cache_source: 'mongodb', avoided_calls: 2, estimated_saved_usd: 0.0076 },
      // Request 2: Zero-call completed Try-On
      { _id: '3', request_id: 'req2', kind: 'cache', sequence: 1, stage: 'garment_analysis', provider: 'application', model: 'gpt-4o-mini', cache_status: 'hit', cache_source: 'mongodb', avoided_calls: 2, estimated_saved_usd: 0.0083 },
      { _id: '4', request_id: 'req2', kind: 'generated', sequence: 2, stage: 'generation_result', charged_credits: 3 },
    ],
  });

  assert.equal(res.totalCalls, 1); // duplicate collapsed + cache docs excluded!
  assert.equal(res.failedCalls, 1);
  assert.equal(res.totalRequests, 2);
  assert.equal(res.zeroOpenAiCallRequests, 1);
  assert.ok(Math.abs(res.actualOpenAiCostUsd - 0.001) < 1e-9);
  assert.equal(res.cacheHits, 4);
  assert.equal(res.cacheMisses, 1);
  assert.equal(res.totalAvoidedCalls, 4);
  assert.ok(Math.abs(res.estimatedSavedUsd - 0.0159) < 1e-9);
  assert.equal(res.cacheReconciliation.bySource.mongodb, 4);
  assert.equal(res.fluxCredits, 3);
});
