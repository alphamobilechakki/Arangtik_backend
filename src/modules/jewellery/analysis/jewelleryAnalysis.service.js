const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const Jewellery = require('../item/jewellery.model');
const JewelleryBox = require('../box/jewelleryBox.model');
const JewelleryCategory = require('../category/jewelleryCategory.model');
const { calculateSourceImageHash } = require('../../clothAnalysis/clothAnalysis.service');
const { enqueueJewelleryJob } = require('../../../queues');
const { isRedisAvailable } = require('../../../config/redis.config');
const { formatUploadUrl } = require('../../../utils/url.util');
const { buildPythonInternalHeaders } = require('../../../utils/pythonTryon.helper');
const ApiError = require('../../../utils/apiError');
const {
  GEMINI_API_KEY,
  PYTHON_SERVICE_URL,
  PYTHON_JEWELRY_API_URL,
  PYTHON_JEWELRY_TIMEOUT_MS,
} = require('../../../config/env.config');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve or auto-create the user's jewellery box.
 * Falls back to the jewellery.service resolveBox logic without duplicating it.
 */
const resolveBox = async (userId, boxId) => {
  if (boxId) {
    const box = await JewelleryBox.findOne({ _id: boxId, userId });
    if (!box) throw Object.assign(new Error('Jewellery box not found or unauthorized'), { statusCode: 404 });
    return box._id;
  }
  let box = await JewelleryBox.findOne({ userId, isDefault: true }) || await JewelleryBox.findOne({ userId });
  if (!box) box = await JewelleryBox.create({ userId, name: 'My Jewellery Box', isDefault: true });
  return box._id;
};

// ---------------------------------------------------------------------------
// Gemini Vision — Jewellery-specific prompt
// ---------------------------------------------------------------------------

const JEWELLERY_FALLBACK = {
  name: 'Jewellery Item', type: 'GOLD', categoryCode: 'OTHER',
  gemstone: '', color: '', style: 'TRADITIONAL', occasion: ['CASUAL'],
  tags: ['jewellery'], confidence: 0,
};

const JEWELLERY_VISION_MODELS = [
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-2.0-flash',
  'gemini-2.5-flash',
  'gemini-1.5-flash-latest',
];

/**
 * Sends a bg-removed jewellery image to Gemini and returns structured attributes.
 * Lives here (not in aiVision.service.js) because it is jewellery-specific.
 */
const analyzeJewelleryWithGemini = async (imagePath) => {
  if (!GEMINI_API_KEY || !imagePath || !fs.existsSync(imagePath)) return JEWELLERY_FALLBACK;

  const prompt = `You are an expert Jewellery Vision AI specialising in Indian gold, silver, and fashion jewellery.
Analyse this jewellery image and return ONLY a valid JSON object — no markdown, no explanation.

Required keys:
{
  "name":         "Short descriptive name (e.g. 'Gold Kundan Necklace', 'Diamond Stud Earrings')",
  "type":         "GOLD | SILVER | ARTIFICIAL | CUSTOM",
  "categoryCode": "NECKLACE | EARRING | RING | BRACELET | BANGLE | ANKLET | MAANGTIKA | NOSERING | CHAIN | PENDANT | SET | OTHER",
  "gemstone":     "Primary gemstone visible (e.g. 'Diamond', 'Ruby', 'Kundan', 'Pearl') or empty string",
  "color":        "Primary color (e.g. 'Yellow Gold', 'Rose Gold', 'Silver', 'Multi-Color')",
  "subType":      "Specific style (e.g. 'Jhumka', 'Stud', 'Hoop', 'Choker', 'Kada', 'Layered')",
  "style":        "TRADITIONAL | MODERN | FUSION | BRIDAL | MINIMALIST",
  "occasion":     ["WEDDING","FESTIVE","PARTY","CASUAL","DAILY_WEAR"],
  "tags":         ["descriptive","keyword","tags"],
  "confidence":   0.0
}

Type guide: GOLD=yellow/rose/white gold look · SILVER=silver/rhodium/platinum · ARTIFICIAL=fashion/imitation/oxidised · CUSTOM=mixed/unique`;

  try {
    const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
    const imageBuffer = fs.readFileSync(imagePath);
    const ext = path.extname(imagePath).toLowerCase();
    const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';

    for (const modelName of JEWELLERY_VISION_MODELS) {
      try {
        const model = genAI.getGenerativeModel({ model: modelName });
        const result = await model.generateContent([
          prompt,
          { inlineData: { mimeType, data: imageBuffer.toString('base64') } },
        ]);

        const text = result.response.text().trim();
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (!jsonMatch) continue;

        const parsed = JSON.parse(jsonMatch[0]);
        console.log(`[JewelleryAI] Gemini (${modelName}) analysed: "${parsed.name}" (${parsed.categoryCode}, confidence: ${parsed.confidence})`);
        return { ...JEWELLERY_FALLBACK, ...parsed, _model: modelName };
      } catch (mErr) {
        console.warn(`[JewelleryAI] Model ${modelName} failed (${mErr.message.slice(0, 100)}), trying next fallback...`);
      }
    }
    return JEWELLERY_FALLBACK;
  } catch (err) {
    console.warn('[JewelleryAI] Gemini analysis failed:', err.message);
    return JEWELLERY_FALLBACK;
  }
};

// ---------------------------------------------------------------------------
// Public: processAndSaveJewelleryItem
// ---------------------------------------------------------------------------

/**
 * Called by the controller for each uploaded photo.
 * 1. Duplicate-checks by SHA-256 hash of the raw file.
 * 2. Creates an instant DB record (processingStatus: PROCESSING).
 * 3. Dispatches background AI job via BullMQ (or setImmediate fallback).
 * 4. Returns immediately — UI shows loader.
 */
const processAndSaveJewelleryItem = async (userId, file, options = {}) => {
  if (!file) throw Object.assign(new Error('Please upload a jewellery photo'), { statusCode: 400 });

  const sourceImageHash = calculateSourceImageHash(file.path);
  const originalImageUrl = formatUploadUrl(`/uploads/${file.filename}`);

  // ── Duplicate check ──────────────────────────────────────────────────────
  if (sourceImageHash) {
    const existing = await Jewellery.findOne({ userId, sourceImageHash });
    if (existing) {
      return { success: true, isDuplicate: true, item: existing.toObject ? existing.toObject() : existing };
    }
  }

  // ── Resolve target box ───────────────────────────────────────────────────
  const jewelleryBoxId = await resolveBox(userId, options.jewelleryBoxId || null);

  // ── Instant DB record ────────────────────────────────────────────────────
  const initialItem = await Jewellery.create({
    userId,
    jewelleryBoxId,
    name:             'Analysing Jewellery...',
    status:           'IN_LOCKER',
    processingStatus: 'PROCESSING',
    sourceImage:      { url: originalImageUrl, filename: file.filename },
    sourcePhotoUrl:   originalImageUrl,
    sourceImageHash,
    lastModifiedBy:   userId,
  });

  require('../../../queues/core/itemProgress').emitItemProgress({
    userId,
    itemId: initialItem._id,
    type: 'jewellery',
    event: 'jewellery:status',
    status: 'PROCESSING',
    progress: 0,
  });

  // ── Dispatch to background ───────────────────────────────────────────────
  const jobPayload = { itemId: initialItem._id, userId, file, options };

  if (isRedisAvailable()) {
    console.log(`[JewelleryPipeline] 🟢 BullMQ — queuing item ${initialItem._id}`);
    enqueueJewelleryJob(jobPayload).catch((qErr) => {
      console.warn('[JewelleryPipeline] ⚠️ BullMQ enqueue failed — falling back to setImmediate:', qErr.message);
      setImmediate(() => runBackgroundJewelleryPipeline(initialItem._id, userId, file, options)
        .catch(err => console.error('[JewelleryPipeline] setImmediate error:', err.message)));
    });
  } else {
    console.warn(`[JewelleryPipeline] 🔴 Redis offline — running item ${initialItem._id} via setImmediate`);
    setImmediate(() => runBackgroundJewelleryPipeline(initialItem._id, userId, file, options)
      .catch(err => console.error('[JewelleryPipeline] setImmediate error:', err.message)));
  }

  return { success: true, isProcessing: true, queueEngine: isRedisAvailable() ? 'BULLMQ_REDIS' : 'IN_MEMORY_FALLBACK', item: initialItem };
};

// ---------------------------------------------------------------------------
// Python Jewelry Studio API (/api/generate-jewelry)
// ---------------------------------------------------------------------------

const mapPythonJewelryCategoryToDbCode = (pyCategory) => {
  if (!pyCategory) return null;
  const c = String(pyCategory).toLowerCase().trim();
  if (c === 'jewelry_set' || c === 'set') return 'SET';
  if (c === 'necklace' || c === 'choker') return 'NECKLACE';
  if (c === 'earrings' || c === 'earring' || c === 'jhumkas' || c === 'jhumka') return 'EARRING';
  if (c === 'ring') return 'RING';
  if (c === 'bangles' || c === 'bangle' || c === 'kada') return 'BANGLE';
  if (c === 'bracelet') return 'BRACELET';
  if (c === 'pendant') return 'PENDANT';
  if (c === 'anklet') return 'ANKLET';
  if (c === 'maangtika') return 'MAANGTIKA';
  if (c === 'nosering') return 'NOSERING';
  if (c === 'chain') return 'CHAIN';
  return null;
};

const getPythonErrorMessage = async (response, serviceName) => {
  const body = await response.text().catch(() => '');
  if (response.status >= 500) {
    console.warn(`[${serviceName}] Python API error HTTP ${response.status}: ${body.slice(0, 200)}`);
    return `${serviceName} failed (HTTP ${response.status}).`;
  }

  try {
    const parsed = JSON.parse(body);
    if (typeof parsed?.detail === 'string' && parsed.detail) return parsed.detail;
    if (typeof parsed?.message === 'string' && parsed.message) return parsed.message;
  } catch (_) {}

  return body.slice(0, 300) || `${serviceName} rejected the request (HTTP ${response.status}).`;
};

/**
 * Materializes a single garment/jewelry item from the Python Jewelry Studio API
 * response (either base64 data URI or remote output_png_url) into a local WebP file.
 */
const materializeJewelryOutput = async (item, index, cropsDir, rawBase) => {
  const aiTitle = item?.title || null;
  const rawCategory = item?.category || null;
  const dbCategoryCode = mapPythonJewelryCategoryToDbCode(rawCategory);
  const base64Data = item?.output_png_base64 || item?.image || item?.imageBase64 || null;

  const metadata = {
    garmentId: item?.garment_id || null,
    category: rawCategory,
    dbCategoryCode,
    title: aiTitle,
    standType: item?.stand_type || null,
    gpuJobId: item?.gpu_job_id || null,
    detectedItemCount: item?.detected_item_count ?? null,
    sourceUploadIndex: item?.source_upload_index ?? 0,
    resolution: item?.resolution || null,
    viewsAnalyzed: item?.views_analyzed ?? null,
    sourceAngle: item?.source_angle || null,
    angleGallery: Array.isArray(item?.angle_gallery) ? item.angle_gallery : null,
    suggestedAngles: Array.isArray(item?.suggested_angles) ? item.suggested_angles : null,
  };

  if (base64Data && typeof base64Data === 'string' && (base64Data.startsWith('data:') || base64Data.length > 200)) {
    const cleanBase64 = base64Data.replace(/^data:image\/\w+;base64,/, '');
    const buf = Buffer.from(cleanBase64, 'base64');
    const outName = `jewellery_${Date.now()}_${index}.webp`;
    const outPath = path.join(cropsDir, outName);
    await sharp(buf).webp({ quality: 92 }).toFile(outPath);

    return {
      localPath: outPath,
      url: formatUploadUrl(`/uploads/crops/${outName}`),
      filename: outName,
      ...metadata,
    };
  }

  const rawUrl = item?.output_png_url || item?.url || item?.imageUrl || item?.output_url;
  if (rawUrl) {
    let fullUrl = rawUrl.startsWith('http') ? rawUrl : `${rawBase}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
    if (!rawBase.includes('127.0.0.1') && !rawBase.includes('localhost')) {
      fullUrl = fullUrl.replace(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i, rawBase);
    }
    let savedLocalPath = null;
    let savedFilename = path.basename(fullUrl);

    try {
      const dlRes = await fetch(fullUrl);
      if (dlRes.ok) {
        const dlBuf = Buffer.from(await dlRes.arrayBuffer());
        const outName = `jewellery_${Date.now()}_${index}.webp`;
        const outPath = path.join(cropsDir, outName);
        await sharp(dlBuf).webp({ quality: 92 }).toFile(outPath);
        savedLocalPath = outPath;
        savedFilename = outName;
      }
    } catch (dlErr) {
      console.warn(`[PythonJewelryAI] Could not download remote studio image from ${fullUrl}:`, dlErr.message);
    }

    return {
      localPath: savedLocalPath,
      url: savedLocalPath ? formatUploadUrl(`/uploads/crops/${savedFilename}`) : fullUrl,
      filename: savedFilename,
      ...metadata,
    };
  }

  return null;
};

/**
 * Calls Python Jewelry Studio API (POST /api/generate-jewelry).
 * Supports single photo (`file`) or multiple photos (`files`, e.g. `same_product_views`).
 * Generates 2048x2048 studio PNGs on a white background per visible jewelry product.
 * Strictly rejects clothing/non-jewelry uploads with HTTP 400/413/415/422.
 */
const callPythonJewelryService = async (imagePathOrPaths, options = {}) => {
  const imagePaths = Array.isArray(imagePathOrPaths) ? imagePathOrPaths : [imagePathOrPaths];
  if (!imagePaths.length) {
    throw new ApiError(400, 'At least one jewelry image path is required');
  }
  for (const p of imagePaths) {
    if (!fs.existsSync(p)) {
      throw new ApiError(400, `Image file not found: ${p}`);
    }
  }

  const rawBase = (PYTHON_SERVICE_URL || 'https://bg.arangtik.com')
    .replace(/\/+$/, '')
    .replace(/\/api\/(background-removal|generate-cloth|generate-jewelry)$/i, '');
  const jewelryEndpoint = (PYTHON_JEWELRY_API_URL || `${rawBase}/api/generate-jewelry`).replace(/\/+$/, '');

  const uploadMode = options.uploadMode || options.upload_mode || 'source_angles';
  const generationMode = options.generationMode || options.generation_mode || 'seedream';
  const jewelryType = options.jewelryType || options.jewelry_type || 'auto';
  const responseFormat = options.responseFormat || options.response_format || 'json';
  if (!['source_angles', 'same_product_views'].includes(uploadMode)) {
    throw new ApiError(422, 'upload_mode must be source_angles or same_product_views');
  }
  if (!['seedream', 'cutout'].includes(generationMode)) {
    throw new ApiError(422, 'generation_mode must be seedream or cutout');
  }
  if (!['json', 'image_direct', 'stream_json'].includes(responseFormat)) {
    throw new ApiError(422, 'response_format must be json, image_direct, or stream_json');
  }
  if (uploadMode === 'same_product_views' && (imagePaths.length < 2 || imagePaths.length > 5)) {
    throw new ApiError(422, 'same_product_views requires between 2 and 5 image paths');
  }
  const includeBase64 = options.includeBase64 !== undefined
    ? String(Boolean(options.includeBase64))
    : (options.include_base64 !== undefined ? String(options.include_base64) : 'false');

  console.log(
    `[PythonJewelryAI] Calling Jewelry API (${jewelryEndpoint}, photos: ${imagePaths.length}, upload_mode: ${uploadMode}, generation_mode: ${generationMode}, jewelry_type: ${jewelryType})`
  );

  const configuredTimeout = parseInt(PYTHON_JEWELRY_TIMEOUT_MS, 10);
  const timeoutMs = !isNaN(configuredTimeout) && configuredTimeout >= 60000 ? configuredTimeout : 900000;
  let response = null;

  try {
    const formData = new FormData();
    const photoField = imagePaths.length === 1 ? 'file' : 'files';
    for (const p of imagePaths) {
      const fName = path.basename(p);
      const ext = path.extname(p).toLowerCase();
      const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      const fileBuffer = fs.readFileSync(p);
      formData.append(photoField, new Blob([fileBuffer], { type: mimeType }), fName);
    }

    formData.append('upload_mode', String(uploadMode));
    formData.append('generation_mode', String(generationMode));
    formData.append('jewelry_type', String(jewelryType));
    formData.append('response_format', String(responseFormat));
    formData.append('include_base64', includeBase64);

    if (options.customPrompt || options.custom_prompt) {
      formData.append('custom_prompt', String(options.customPrompt || options.custom_prompt));
    }
    const itemCount = options.itemCountOverride ?? options.item_count_override;
    if (itemCount !== undefined && itemCount !== null && itemCount !== '' && uploadMode !== 'same_product_views') {
      formData.append('item_count_override', String(itemCount));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers = buildPythonInternalHeaders(
      { Accept: 'application/json' },
      { ownerId: options.ownerId || '' },
    );
    try {
      response = await fetch(jewelryEndpoint, {
        method: 'POST',
        headers,
        body: formData,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const detailMsg = await getPythonErrorMessage(response, 'Jewellery AI');
      const apiError = new ApiError(response.status, detailMsg);
      apiError.isValidationError = response.status < 500;
      throw apiError;
    }
  } catch (err) {
    if (err.statusCode) {
      throw err;
    }
    const isTimeout = err.name === 'AbortError';
    console.error(`[PythonJewelryAI] Error calling ${jewelryEndpoint}:`, err.message);
    throw new ApiError(isTimeout ? 504 : 502, isTimeout
      ? `Jewellery AI timed out after ${timeoutMs / 1000} seconds.`
      : 'Could not connect to the Jewellery AI service.');
  }

  const cropsDir = path.join(__dirname, '../../../../uploads/crops');
  if (!fs.existsSync(cropsDir)) {
    fs.mkdirSync(cropsDir, { recursive: true });
  }

  const contentType = response.headers.get('content-type') || '';

  if (contentType.startsWith('image/')) {
    const arrayBuffer = await response.arrayBuffer();
    const outName = `jewellery_${Date.now()}_0.webp`;
    const outPath = path.join(cropsDir, outName);
    await sharp(Buffer.from(arrayBuffer)).webp({ quality: 92 }).toFile(outPath);

    const single = {
      localPath: outPath,
      url: formatUploadUrl(`/uploads/crops/${outName}`),
      filename: outName,
    };
    return {
      ...single,
      status: 'success',
      items: [single],
    };
  }

  try {
    let jsonResult;
    if (contentType.includes('application/x-ndjson') || responseFormat === 'stream_json') {
      const streamText = await response.text();
      const records = streamText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const parsedRecords = records.map((line) => {
        try { return JSON.parse(line); } catch (_) { return null; }
      }).filter(Boolean);
      jsonResult = parsedRecords.slice().reverse().find((record) =>
        Array.isArray(record.garments) || Array.isArray(record.items) || record.output_png_url || record.output_png_base64
      );
      if (!jsonResult) {
        throw new Error('Jewelry API stream contained no final result record');
      }
    } else {
      jsonResult = await response.json();
    }
    if (jsonResult?.success === false || jsonResult?.status === 'error') {
      throw new Error(jsonResult?.detail || jsonResult?.message || 'Jewellery AI reported a failed generation.');
    }
    const rawItems = jsonResult.garments || jsonResult.items || jsonResult.images || jsonResult.results || [];
    const itemList = Array.isArray(rawItems) && rawItems.length > 0 ? rawItems : [jsonResult];

    const materialized = (
      await Promise.all(itemList.map((item, idx) => materializeJewelryOutput(item, idx, cropsDir, rawBase)))
    ).filter(Boolean);

    if (materialized.length > 0) {
      return {
        ...materialized[0],
        items: materialized,
        status: jsonResult.status || 'success',
        success: jsonResult.success ?? true,
        jobId: jsonResult.job_id || null,
        totalGarments: jsonResult.total_garments ?? materialized.length,
        diagnostics: jsonResult.diagnostics || null,
        cutoutFailures: jsonResult.diagnostics?.cutout_failures || [],
      };
    }
  } catch (parseErr) {
    console.warn('[PythonJewelryAI] Error parsing Python JSON response:', parseErr.message);
    throw new ApiError(502, 'Jewellery AI returned an invalid or unusable success response.');
  }

  throw new ApiError(502, 'Jewellery AI returned no generated jewellery images.');
};

// ---------------------------------------------------------------------------
// Public: runBackgroundJewelleryPipeline
// ---------------------------------------------------------------------------

/**
 * Called by the BullMQ worker (or setImmediate fallback).
 * 1. Python Jewelry API (/api/generate-jewelry) generates a 2048x2048 studio PNG.
 * 2. Gemini analyses the clean image → fills all jewellery attributes.
 * 3. Updates the DB record to COMPLETED with all AI data.
 */
const runBackgroundJewelleryPipeline = async (itemId, userId, file, options = {}) => {
  console.log(`[JewelleryPipeline] Starting background pipeline for item: ${itemId}`);

  try {
    // Step 1 — Python Jewelry Studio API (may return 1 or more products per photo)
    const primaryImage = await callPythonJewelryService(file.path, {
      ...options,
      ownerId: userId ? String(userId) : (options.ownerId || ''),
    });
    const studioOutputs = Array.isArray(primaryImage.items) && primaryImage.items.length > 0
      ? primaryImage.items
      : [primaryImage];

    const existingItem = await Jewellery.findById(itemId).lean();

    const buildResolvedFields = async (studioImg) => {
      const ai = await analyzeJewelleryWithGemini(studioImg.localPath || file.path);
      const resolvedCategoryCode = (ai.categoryCode && ai.categoryCode !== 'OTHER')
        ? ai.categoryCode
        : (studioImg.dbCategoryCode || ai.categoryCode || 'OTHER');
      const categoryDoc = resolvedCategoryCode
        ? await JewelleryCategory.findOne({ code: resolvedCategoryCode.toUpperCase() })
        : null;
      const resolvedName = (ai.name && ai.name !== 'Jewellery Item')
        ? ai.name
        : (studioImg.title || ai.name || 'Jewellery Item');

      return {
        name: resolvedName,
        type: ai.type || 'GOLD',
        jewelleryCategory: categoryDoc?._id ?? null,
        gemstone: ai.gemstone || '',
        color: ai.color || '',
        generatedImage: {
          url: studioImg.url,
          filename: studioImg.filename || file.filename,
          generatedAt: studioImg.isFallback ? null : new Date(),
        },
        aiAnalysis: {
          model: ai._model || 'gemini-flash-latest',
          confidence: ai.confidence ?? 0,
          analyzedAt: new Date(),
        },
        processingStatus: 'COMPLETED',
        lastModifiedBy: userId,
        _resolvedCategoryCode: resolvedCategoryCode,
      };
    };

    // Update the primary DB record with the first detected product
    const primaryFields = await buildResolvedFields(studioOutputs[0]);
    const { _resolvedCategoryCode, ...primaryUpdate } = primaryFields;
    await Jewellery.findByIdAndUpdate(itemId, primaryUpdate);
    console.log(`✅ [JewelleryPipeline] Completed item ${itemId}: "${primaryUpdate.name}" (${_resolvedCategoryCode})`);

    // Create additional Jewellery records when a single photo contains multiple products (e.g. necklace + earrings)
    for (let i = 1; i < studioOutputs.length; i++) {
      const extraFields = await buildResolvedFields(studioOutputs[i]);
      const { _resolvedCategoryCode: extraCatCode, ...extraDoc } = extraFields;
      const createdExtra = await Jewellery.create({
        userId,
        jewelleryBoxId: existingItem?.jewelleryBoxId,
        status: existingItem?.status || 'IN_LOCKER',
        sourceImage: existingItem?.sourceImage || { url: formatUploadUrl(`/uploads/${file.filename}`), filename: file.filename },
        ...extraDoc,
      });
      console.log(`✅ [JewelleryPipeline] Created additional item ${createdExtra._id}: "${extraDoc.name}" (${extraCatCode})`);
    }
  } catch (err) {
    console.error(`❌ [JewelleryPipeline] Failed item ${itemId}:`, err.message);
    await Jewellery.findByIdAndUpdate(itemId, {
      processingStatus:        'FAILED',
      processingFailureReason: err.message,
    }).catch(() => {});
  }
};

// ---------------------------------------------------------------------------

module.exports = { processAndSaveJewelleryItem, runBackgroundJewelleryPipeline, callPythonJewelryService };
