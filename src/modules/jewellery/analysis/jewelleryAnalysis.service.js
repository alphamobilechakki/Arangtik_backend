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

/**
 * Calls Python Jewelry Studio API (POST /api/generate-jewelry).
 * Generates a native 2048x2048 studio PNG on a soft white background.
 * Strictly rejects clothing/non-jewelry uploads with HTTP 422.
 */
const callPythonJewelryService = async (imagePath, options = {}) => {
  if (!fs.existsSync(imagePath)) {
    throw new ApiError(400, `Image file not found: ${imagePath}`);
  }

  const rawBase = (PYTHON_SERVICE_URL || 'https://bg.arangtik.com')
    .replace(/\/+$/, '')
    .replace(/\/api\/(background-removal|generate-cloth|generate-jewelry)$/i, '');
  const jewelryEndpoint = (PYTHON_JEWELRY_API_URL || `${rawBase}/api/generate-jewelry`).replace(/\/+$/, '');

  const fileName = path.basename(imagePath);
  const ext = path.extname(imagePath).toLowerCase();
  const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  const fileBuffer = fs.readFileSync(imagePath);

  const jewelryType = options.jewelryType || options.jewelry_type || 'auto';
  console.log(`[PythonJewelryAI] Calling Jewelry API (${jewelryEndpoint}, file: ${fileName}, jewelry_type: ${jewelryType})`);

  let response = null;
  let lastError = null;

  try {
    const formData = new FormData();
    const fileBlob = new Blob([fileBuffer], { type: mimeType });
    formData.append('file', fileBlob, fileName);
    formData.append('jewelry_type', jewelryType);
    formData.append('include_base64', 'false');
    formData.append('response_format', 'json');
    if (options.customPrompt || options.custom_prompt) {
      formData.append('custom_prompt', String(options.customPrompt || options.custom_prompt));
    }
    const itemCount = options.itemCountOverride ?? options.item_count_override;
    if (itemCount !== undefined && itemCount !== null && itemCount !== '') {
      formData.append('item_count_override', String(itemCount));
    }

    const controller = new AbortController();
    const configuredTimeout = parseInt(PYTHON_JEWELRY_TIMEOUT_MS, 10);
    const timeoutMs = !isNaN(configuredTimeout) && configuredTimeout >= 60000 ? configuredTimeout : 900000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const res = await fetch(jewelryEndpoint, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: formData,
      signal: controller.signal,
    });
    clearTimeout(timer);

    if ([400, 413, 415, 422].includes(res.status)) {
      let detailMsg = `Upload rejected by Jewelry API (HTTP ${res.status}).`;
      try {
        const errJson = await res.json();
        if (typeof errJson?.detail === 'string' && errJson.detail) detailMsg = errJson.detail;
      } catch (_) {
        const errText = await res.text().catch(() => '');
        if (errText) detailMsg = errText.slice(0, 300);
      }
      const valErr = new ApiError(res.status, detailMsg);
      valErr.isValidationError = true;
      throw valErr;
    }

    if (res.ok) {
      response = res;
    } else {
      const errText = await res.text().catch(() => '');
      console.warn(`[PythonJewelryAI] Endpoint ${jewelryEndpoint} returned HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
  } catch (err) {
    if (err.isValidationError || err.statusCode === 422) {
      throw err;
    }
    lastError = err;
    console.warn(`[PythonJewelryAI] Error calling ${jewelryEndpoint}:`, err.message);
  }

  if (!response) {
    console.warn(`[PythonJewelryAI] Python service unreachable at ${jewelryEndpoint} (${lastError?.message || 'Check connection'}). Fallback to original image.`);
    return {
      localPath: imagePath,
      url: formatUploadUrl(`/uploads/${fileName}`),
      filename: fileName,
      isFallback: true,
    };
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

    return {
      localPath: outPath,
      url: formatUploadUrl(`/uploads/crops/${outName}`),
      filename: outName,
    };
  }

  try {
    const jsonResult = await response.json();
    const items = jsonResult.garments || jsonResult.items || jsonResult.images || jsonResult.results || [];
    const primary = Array.isArray(items) && items.length > 0 ? items[0] : jsonResult;

    const aiTitle = primary?.title || null;
    const rawCategory = primary?.category || null;
    const dbCategoryCode = mapPythonJewelryCategoryToDbCode(rawCategory);
    const base64Data = primary?.output_png_base64 || primary?.image || primary?.imageBase64 || null;

    if (base64Data && typeof base64Data === 'string' && (base64Data.startsWith('data:') || base64Data.length > 200)) {
      const cleanBase64 = base64Data.replace(/^data:image\/\w+;base64,/, '');
      const buf = Buffer.from(cleanBase64, 'base64');
      const outName = `jewellery_${Date.now()}_0.webp`;
      const outPath = path.join(cropsDir, outName);
      await sharp(buf).webp({ quality: 92 }).toFile(outPath);

      return {
        localPath: outPath,
        url: formatUploadUrl(`/uploads/crops/${outName}`),
        filename: outName,
        category: rawCategory,
        dbCategoryCode,
        title: aiTitle,
        standType: primary?.stand_type || null,
        detectedItemCount: primary?.detected_item_count ?? null,
      };
    }

    const rawUrl = primary?.output_png_url || primary?.url || primary?.imageUrl || primary?.output_url;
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
          const outName = `jewellery_${Date.now()}_0.webp`;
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
        category: rawCategory,
        dbCategoryCode,
        title: aiTitle,
        standType: primary?.stand_type || null,
        detectedItemCount: primary?.detected_item_count ?? null,
      };
    }
  } catch (parseErr) {
    console.warn('[PythonJewelryAI] Error parsing Python JSON response:', parseErr.message);
  }

  return {
    localPath: imagePath,
    url: formatUploadUrl(`/uploads/${fileName}`),
    filename: fileName,
    isFallback: true,
  };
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
    // Step 1 — Python Jewelry Studio API
    const primaryImage = await callPythonJewelryService(file.path, options);

    // Step 2 — Gemini analyses the clean studio image
    const ai = await analyzeJewelleryWithGemini(primaryImage.localPath || file.path);

    // Step 3 — Resolve DB category (prefer Gemini categoryCode unless OTHER, else Python category)
    const resolvedCategoryCode = (ai.categoryCode && ai.categoryCode !== 'OTHER')
      ? ai.categoryCode
      : (primaryImage.dbCategoryCode || ai.categoryCode || 'OTHER');

    const categoryDoc = resolvedCategoryCode
      ? await JewelleryCategory.findOne({ code: resolvedCategoryCode.toUpperCase() })
      : null;

    const resolvedName = (ai.name && ai.name !== 'Jewellery Item')
      ? ai.name
      : (primaryImage.title || ai.name || 'Jewellery Item');

    // Step 4 — Write final data to DB
    await Jewellery.findByIdAndUpdate(itemId, {
      name:              resolvedName,
      type:              ai.type         || 'GOLD',
      jewelleryCategory: categoryDoc?._id ?? null,
      gemstone:          ai.gemstone     || '',
      color:             ai.color        || '',
      generatedImage: {
        url:         primaryImage.url,
        filename:    primaryImage.filename || file.filename,
        generatedAt: primaryImage.isFallback ? null : new Date(),
      },
      aiAnalysis: {
        model:       ai._model || 'gemini-flash-latest',
        confidence:  ai.confidence ?? 0,
        analyzedAt:  new Date(),
      },
      processingStatus: 'COMPLETED',
      lastModifiedBy:   userId,
    });

    console.log(`✅ [JewelleryPipeline] Completed item ${itemId}: "${resolvedName}" (${resolvedCategoryCode})`);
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
