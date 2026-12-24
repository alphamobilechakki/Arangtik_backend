const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const crypto = require('crypto');
const Wardrobe = require('../wardrobe/wardrobe.model');
const WardrobeItem = require('../wardrobe/wardrobeItem.model');
const clothCategoryService = require('../admin/clothCategory/clothCategory.service');
const ApiError = require('../../utils/apiError');
const aiVisionService = require('./aiVision.service');
const { formatUploadUrl } = require('../../utils/url.util');
const { buildPythonInternalHeaders } = require('../../utils/pythonTryon.helper');
const {
  PYTHON_SERVICE_URL,
  PYTHON_CLOTH_API_URL,
  PYTHON_CLOTH_TIMEOUT_MS,
  PYTHON_SERVICE_TIMEOUT_MS,
} = require('../../config/env.config');

/**
 * Deterministic SHA-256 canonical hash of original source image
 */
const calculateSourceImageHash = (filePathOrBuffer) => {
  if (!filePathOrBuffer) return null;
  try {
    const buffer = Buffer.isBuffer(filePathOrBuffer)
      ? filePathOrBuffer
      : fs.readFileSync(filePathOrBuffer);
    return crypto.createHash('sha256').update(buffer).digest('hex');
  } catch (e) {
    return null;
  }
};

/**
 * Analyze an uploaded photo from gallery or camera to detect garments, crop them, and match with wardrobe
 */

/**
 * Maps Arangtik Garment AI categories ('upper_clothes', 'pants', 'dress', 'skirt', etc.)
 * to MongoDB WardrobeItem schema categories.
 */
const mapAiCategoryToDbCategory = (aiCategory) => {
  if (!aiCategory) return null;
  const c = String(aiCategory).toLowerCase().trim();
  if (c.includes('upper') || c.includes('shirt') || c.includes('tshirt') || c.includes('top') || c.includes('blouse') || c.includes('kurta')) {
    return 'UPPER_WEAR';
  }
  if (c.includes('pant') || c.includes('jean') || c.includes('trouser') || c.includes('short') || c.includes('skirt') || c.includes('lower')) {
    return 'LOWER_WEAR';
  }
  if (c.includes('dress') || c.includes('saree') || c.includes('sari') || c.includes('lehenga') || c.includes('gown') || c.includes('anarkali') || c.includes('one_piece')) {
    return 'ONE_PIECE';
  }
  if (c.includes('jacket') || c.includes('coat') || c.includes('blazer') || c.includes('outerwear') || c.includes('cardigan') || c.includes('sweater')) {
    return 'OUTERWEAR';
  }
  if (c.includes('shoe') || c.includes('footwear') || c.includes('sneaker') || c.includes('heel') || c.includes('sandal')) {
    return 'FOOTWEAR';
  }
  if (c === 'tie' || c.includes('necktie') || c.includes('access') || c.includes('belt') || c.includes('bag') || c.includes('cap') || c.includes('hat') || c.includes('watch')) {
    return 'ACCESSORIES';
  }
  return null;
};

const getPythonErrorMessage = async (response) => {
  const body = await response.text().catch(() => '');
  if (response.status >= 500) {
    console.warn(`[PythonClothAI] Python API error HTTP ${response.status}: ${body.slice(0, 200)}`);
    return `Cloth AI service failed (HTTP ${response.status}).`;
  }

  try {
    const parsed = JSON.parse(body);
    if (typeof parsed?.detail === 'string' && parsed.detail) return parsed.detail;
    if (typeof parsed?.message === 'string' && parsed.message) return parsed.message;
  } catch (_) {}

  return body.slice(0, 300) || `Cloth AI request was rejected (HTTP ${response.status}).`;
};

/**
 * Calls Python Cloth Studio API (POST /api/generate-cloth)
 * Generates 2048x2048 white-background studio PNG(s) from a clothing photo.
 * Strictly rejects non-clothing/jewelry uploads with HTTP 422.
 *
 * @param {string} imagePath Local path to original image file
 * @param {object|string} optionsOrMode Options object ({ targetGarment, customPrompt, itemCountOverride }) or legacy mode string
 * @returns {Promise<Array<{ localPath: string, url: string, filename: string, garmentType?: string, category?: string, title?: string, presentationMode?: string, validationMetrics?: object, processingRoute?: string, isFallback?: boolean }>>}
 */
const callPythonGarmentService = async (imagePath, optionsOrMode = {}) => {
  if (!fs.existsSync(imagePath)) {
    throw new ApiError(400, `Image file not found: ${imagePath}`);
  }

  const options = typeof optionsOrMode === 'string' ? { mode: optionsOrMode } : (optionsOrMode || {});
  const rawBase = (PYTHON_SERVICE_URL || 'https://bg.arangtik.com')
    .replace(/\/+$/, '')
    .replace(/\/api\/(background-removal|generate-cloth|generate-jewelry)$/i, '');
  const clothEndpoint = (PYTHON_CLOTH_API_URL || `${rawBase}/api/generate-cloth`).replace(/\/+$/, '');

  const fileName = path.basename(imagePath);
  const ext = path.extname(imagePath).toLowerCase();
  const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  const fileBuffer = fs.readFileSync(imagePath);

  console.log(`[PythonClothAI] Calling Cloth API (${clothEndpoint}, file: ${fileName}, target_garment: ${options.targetGarment || 'all'})`);

  let response = null;
  const configuredClothTimeout = parseInt(PYTHON_CLOTH_TIMEOUT_MS, 10);
  const configuredServiceTimeout = parseInt(PYTHON_SERVICE_TIMEOUT_MS, 10);
  // A multi-piece photo creates several provider images sequentially or in parallel.
  // Do not abort the HTTP request while Python is still finishing; BullMQ would retry
  // and the original request could then save a second set of generated images.
  const timeoutMs = Number.isFinite(configuredClothTimeout) && configuredClothTimeout >= 30000
    ? configuredClothTimeout
    : Math.max(Number.isFinite(configuredServiceTimeout) ? configuredServiceTimeout : 120000, 600000);

  try {
    const formData = new FormData();
    const fileBlob = new Blob([fileBuffer], { type: mimeType });
    formData.append('file', fileBlob, fileName);
    formData.append('target_garment', options.targetGarment || 'all');
    formData.append('include_base64', 'false');
    formData.append('response_format', 'json');
    if (options.customPrompt) {
      formData.append('custom_prompt', String(options.customPrompt));
    }
    if (options.itemCountOverride !== undefined && options.itemCountOverride !== null && options.itemCountOverride !== '') {
      formData.append('item_count_override', String(options.itemCountOverride));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers = buildPythonInternalHeaders(
      options.idempotencyKey ? { 'Idempotency-Key': String(options.idempotencyKey) } : {},
      { ownerId: options.ownerId || '' },
    );
    try {
      response = await fetch(clothEndpoint, {
        method: 'POST',
        body: formData,
        headers: Object.keys(headers).length ? headers : undefined,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const detailMsg = await getPythonErrorMessage(response);
      const apiError = new ApiError(response.status, detailMsg);
      apiError.isValidationError = response.status < 500;
      throw apiError;
    }
  } catch (err) {
    if (err.statusCode) {
      throw err;
    }
    console.warn(`[PythonClothAI] Error calling ${clothEndpoint}:`, err.message);
    const isTimeout = err.name === 'AbortError';
    throw new ApiError(isTimeout ? 504 : 502, isTimeout
      ? `Cloth AI timed out after ${timeoutMs / 1000} seconds.`
      : 'Could not connect to the Cloth AI service.');
  }

  const cropsDir = path.join(__dirname, '../../../uploads/crops');
  if (!fs.existsSync(cropsDir)) {
    fs.mkdirSync(cropsDir, { recursive: true });
  }

  const contentType = response.headers.get('content-type') || '';

  // Case A: Binary image stream returned directly
  if (contentType.startsWith('image/')) {
    const arrayBuffer = await response.arrayBuffer();
    const outFilename = `garment_${Date.now()}_0.webp`;
    const outPath = path.join(cropsDir, outFilename);
    await sharp(Buffer.from(arrayBuffer)).webp({ quality: 90 }).toFile(outPath);

    return [
      {
        localPath: outPath,
        url: formatUploadUrl(`/uploads/crops/${outFilename}`),
        filename: outFilename,
      },
    ];
  }

  // Case B: JSON Response
  try {
    const jsonResult = await response.json();
    if (jsonResult?.success === false || jsonResult?.status === 'error') {
      throw new ApiError(502, 'Cloth AI reported a failed generation.');
    }
    const items = jsonResult.garments || jsonResult.items || jsonResult.images || jsonResult.results || [];
    const processingRoute = jsonResult.processing_route || null;
    const processedList = [];

    if (Array.isArray(items) && items.length > 0) {
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const base64Data = it.output_png_base64 || it.image || it.imageBase64 || it.data || (typeof it === 'string' ? it : null);
        const aiTitle = it.title || it.recognized_label || it.name || null;
        const rawAiCategory = it.category || it.garmentType || it.type || it.label || null;
        const mappedDbCategory = mapAiCategoryToDbCategory(rawAiCategory);
        const garmentType = mappedDbCategory || rawAiCategory;

        if (base64Data && typeof base64Data === 'string' && (base64Data.startsWith('data:') || base64Data.length > 200)) {
          const cleanBase64 = base64Data.replace(/^data:image\/\w+;base64,/, '');
          const buf = Buffer.from(cleanBase64, 'base64');
          const outName = `garment_${Date.now()}_${i}.webp`;
          const outPath = path.join(cropsDir, outName);
          await sharp(buf).webp({ quality: 90 }).toFile(outPath);

          processedList.push({
            localPath: outPath,
            url: formatUploadUrl(`/uploads/crops/${outName}`),
            filename: outName,
            garmentType,
            category: mappedDbCategory,
            title: aiTitle,
            presentationMode: it.presentation_mode || null,
            validationMetrics: it.validation_metrics || null,
            processingRoute,
            jobId: jsonResult.job_id || null,
            status: jsonResult.status || null,
            success: jsonResult.success ?? null,
            totalGarments: jsonResult.total_garments ?? items.length,
            garmentId: it.garment_id || null,
            resolution: it.resolution || null,
            detectedItemCount: it.detected_item_count ?? null,
            sourceUploadIndex: it.source_upload_index ?? 0,
          });
        } else if (it.output_png_url || it.url || it.imageUrl || it.png_url || it.output_url) {
          const rawUrl = it.output_png_url || it.url || it.png_url || it.output_url || it.imageUrl;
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
              const outName = `garment_${Date.now()}_${i}.webp`;
              const outPath = path.join(cropsDir, outName);
              await sharp(dlBuf).webp({ quality: 90 }).toFile(outPath);
              savedLocalPath = outPath;
              savedFilename = outName;
            }
          } catch (dlErr) {
            console.warn(`[PythonClothAI] Could not download remote cutout from ${fullUrl}:`, dlErr.message);
          }

          processedList.push({
            localPath: savedLocalPath,
            url: savedLocalPath ? formatUploadUrl(`/uploads/crops/${savedFilename}`) : fullUrl,
            filename: savedFilename,
            garmentType,
            category: mappedDbCategory,
            title: aiTitle,
            presentationMode: it.presentation_mode || null,
            validationMetrics: it.validation_metrics || null,
            processingRoute,
            jobId: jsonResult.job_id || null,
            status: jsonResult.status || null,
            success: jsonResult.success ?? null,
            totalGarments: jsonResult.total_garments ?? items.length,
            garmentId: it.garment_id || null,
            resolution: it.resolution || null,
            detectedItemCount: it.detected_item_count ?? null,
            sourceUploadIndex: it.source_upload_index ?? 0,
          });
        }
      }
    } else if (jsonResult.image || jsonResult.imageUrl || jsonResult.output_png_url || jsonResult.png_url || jsonResult.imageBase64 || jsonResult.output_image || jsonResult.processed_image || jsonResult.result) {
      const singleData = jsonResult.image || jsonResult.imageBase64 || jsonResult.output_image || jsonResult.processed_image || (typeof jsonResult.result === 'string' ? jsonResult.result : null);
      const singleAiTitle = jsonResult.title || jsonResult.recognized_label || jsonResult.name || null;
      const singleAiCategory = jsonResult.category || jsonResult.garmentType || jsonResult.type || null;
      const singleMappedCat = mapAiCategoryToDbCategory(singleAiCategory);

      if (singleData && typeof singleData === 'string' && (singleData.startsWith('data:') || singleData.length > 200)) {
        const cleanBase64 = singleData.replace(/^data:image\/\w+;base64,/, '');
        const buf = Buffer.from(cleanBase64, 'base64');
        const outName = `garment_${Date.now()}_0.webp`;
        const outPath = path.join(cropsDir, outName);
        await sharp(buf).webp({ quality: 90 }).toFile(outPath);

        processedList.push({
          localPath: outPath,
          url: formatUploadUrl(`/uploads/crops/${outName}`),
          filename: outName,
          garmentType: singleMappedCat || singleAiCategory,
          category: singleMappedCat,
          title: singleAiTitle,
          jobId: jsonResult.job_id || null,
          status: jsonResult.status || null,
          success: jsonResult.success ?? null,
          totalGarments: jsonResult.total_garments ?? 1,
          garmentId: jsonResult.garment_id || null,
          resolution: jsonResult.resolution || null,
          detectedItemCount: jsonResult.detected_item_count ?? null,
          sourceUploadIndex: jsonResult.source_upload_index ?? 0,
        });
      } else {
        const rawSingleUrl = jsonResult.output_png_url || jsonResult.png_url || jsonResult.output_url || jsonResult.imageUrl || jsonResult.url;
        if (rawSingleUrl) {
          const fullSingleUrl = rawSingleUrl.startsWith('http') ? rawSingleUrl : `${rawBase}${rawSingleUrl.startsWith('/') ? '' : '/'}${rawSingleUrl}`;
          let savedLocalPath = null;
          let savedFilename = path.basename(fullSingleUrl);

          try {
            const dlRes = await fetch(fullSingleUrl);
            if (dlRes.ok) {
              const dlBuf = Buffer.from(await dlRes.arrayBuffer());
              const outName = `garment_${Date.now()}_0.webp`;
              const outPath = path.join(cropsDir, outName);
              await sharp(dlBuf).webp({ quality: 90 }).toFile(outPath);
              savedLocalPath = outPath;
              savedFilename = outName;
            }
          } catch (dlErr) {
            console.warn(`[PythonGarmentAI] Could not download remote cutout from ${fullSingleUrl}:`, dlErr.message);
          }

          processedList.push({
            localPath: savedLocalPath,
            url: savedLocalPath ? formatUploadUrl(`/uploads/crops/${savedFilename}`) : fullSingleUrl,
            filename: savedFilename,
            garmentType: singleMappedCat || singleAiCategory,
            category: singleMappedCat,
            title: singleAiTitle,
            jobId: jsonResult.job_id || null,
            status: jsonResult.status || null,
            success: jsonResult.success ?? null,
            totalGarments: jsonResult.total_garments ?? 1,
            garmentId: jsonResult.garment_id || null,
            resolution: jsonResult.resolution || null,
            detectedItemCount: jsonResult.detected_item_count ?? null,
            sourceUploadIndex: jsonResult.source_upload_index ?? 0,
          });
        }
      }
    }

    if (processedList.length > 0) {
      return processedList;
    }
  } catch (parseErr) {
    console.warn('[PythonGarmentAI] Error parsing Python JSON response:', parseErr.message);
    if (parseErr.statusCode) throw parseErr;
    throw new ApiError(502, 'Cloth AI returned an invalid or unusable success response.');
  }

  throw new ApiError(502, 'Cloth AI returned no generated garment images.');
};

/**
 * Universal Wardrobe Item Processing & Persistence Pipeline:
 * 1. Takes uploaded image + mode ('with_person' | 'without_person')
 * 2. If 'with_person', Python handles person parsing, garment splitting & inpainting
 * 3. Node.js analyzes clean garment images with Gemini Vision for fashion taxonomy & attributes
 * 4. Checks duplicate & saves WardrobeItem to MongoDB
 */
/**
 * Asynchronously processes garment with Python & Gemini in the background
 * without blocking user response.
 */
const runBackgroundClothingPipeline = async (itemId, userId, file, options = {}) => {
  const mode = options.mode || options.personMode || options.type || (options.withPerson === 'true' || options.withPerson === true ? 'with_person' : 'without_person');
  const targetWardrobeId = options.wardrobeId || null;
  const originalImageUrl = formatUploadUrl(`/uploads/${file.filename}`);

  console.log(`[BackgroundWorker] Starting clothing processing for itemId: ${itemId}, mode: ${mode}`);

  try {
    const existingItem = await WardrobeItem.findById(itemId).select('processingStatus').lean();
    if (existingItem?.processingStatus === 'COMPLETED') {
      console.log(`[BackgroundWorker] Skipping completed garment item ${itemId}; this is a duplicate queue delivery.`);
      return;
    }

    // 1. Send image to Python Cloth Studio API (/api/generate-cloth)
    const processedGarments = await callPythonGarmentService(file.path, {
      mode,
      targetGarment: options.targetGarment || options.target_garment || 'all',
      customPrompt: options.customPrompt || options.custom_prompt || null,
      itemCountOverride: options.itemCountOverride ?? options.item_count_override ?? null,
      idempotencyKey: `wardrobe-item-${itemId}`,
      ownerId: userId ? String(userId) : '',
    });
    if (!processedGarments.length) {
      throw new ApiError(502, 'Cloth AI returned no generated garment images.');
    }
    const primaryGarment = processedGarments[0];

    // 2. Analyze primary clean garment with Gemini Vision (Node.js)
    let aiAttributes = {};
    try {
      aiAttributes = await aiVisionService.analyzeSingleClothWithGemini(primaryGarment.localPath || file.path);
    } catch (gErr) {
      console.warn(`[BackgroundWorker] Gemini analysis warning for item ${itemId}: ${gErr.message}`);
      aiAttributes = {
        name: options.name || 'Dress Item',
        category: options.category || (primaryGarment.garmentType === 'lower_wear' ? 'LOWER_WEAR' : 'UPPER_WEAR'),
        subCategory: options.subCategory || 'Other',
        color: options.color || 'Multi-Color',
        attributes: {},
        tags: ['Cloth'],
      };
    }

    const finalName = options.name || primaryGarment.title || aiAttributes.name || 'Dress Item';
    const finalSubCategory = options.subCategory || aiAttributes.subCategory || '';
    const matchedClothCategory = await clothCategoryService.matchForGarment({
      name: finalName,
      subCategory: finalSubCategory,
      category: primaryGarment.category || aiAttributes.category,
      tags: aiAttributes.tags,
    });
    const finalCategory = matchedClothCategory?.tryOnRole
      || options.category
      || mapAiCategoryToDbCategory(primaryGarment.category)
      || primaryGarment.category
      || mapAiCategoryToDbCategory(aiAttributes.category)
      || aiAttributes.category
      || 'UPPER_WEAR';
    const finalColor = options.color || aiAttributes.color || aiAttributes.attributes?.primaryColor || '';
    const primaryImgUrl = primaryGarment.url || originalImageUrl;

    // 3. Update initial WardrobeItem to COMPLETED
    await WardrobeItem.findByIdAndUpdate(itemId, {
      name: finalName,
      category: finalCategory,
      subCategory: finalSubCategory,
      color: finalColor,
      pattern: options.pattern || aiAttributes.attributes?.pattern || 'SOLID',
      fabric: options.fabric || aiAttributes.attributes?.fabric || 'COTTON',
      fit: options.fit || aiAttributes.attributes?.fit || 'REGULAR_FIT',
      neckline: options.neckline || aiAttributes.attributes?.neckline || 'Round Neck',
      sleeveLength: options.sleeveLength || aiAttributes.attributes?.sleeveLength || 'HALF_SLEEVE',
      sleeveStyle: options.sleeveStyle || aiAttributes.attributes?.sleeveStyle || 'HALF_SLEEVE',
      occasion: options.occasion || aiAttributes.attributes?.occasions || ['CASUAL'],
      season: options.season || aiAttributes.attributes?.seasons || ['ALL_SEASON'],
      style: options.style || aiAttributes.attributes?.styleAesthetic || 'CASUAL',
      tags: options.tags || aiAttributes.tags || [],
      clothCategoryId: matchedClothCategory?._id || null,
      attributes: {
        ...(aiAttributes.attributes || {}),
        clothCategoryMatchStatus: matchedClothCategory ? 'MATCHED' : 'UNMATCHED',
        clothCategoryMatchValue: matchedClothCategory?.name || finalSubCategory || finalName,
      },
      images: [
        {
          url: primaryImgUrl,
          type: primaryGarment.isFallback ? 'ORIGINAL' : 'SEGMENTED',
          isPrimary: true,
          filename: primaryGarment.filename || file.filename,
        },
        {
          url: originalImageUrl,
          type: 'ORIGINAL',
          isPrimary: false,
          filename: file.filename,
        },
      ],
      processingStatus: 'COMPLETED',
    });

    console.log(`✅ [BackgroundWorker] Completed processing item ${itemId}: "${finalName}" (${finalCategory})`);

    // 4. If Python split multiple garments (e.g. Upper wear + Lower wear separated from 1 photo)
    if (processedGarments.length > 1) {
      for (let idx = 1; idx < processedGarments.length; idx++) {
        const extraGarment = processedGarments[idx];
        try {
          const extraAi = await aiVisionService.analyzeSingleClothWithGemini(extraGarment.localPath || file.path);
          const extraSubCategory = extraAi.subCategory || '';
          const extraName = extraGarment.title || extraAi.name || 'Dress Item';
          const extraClothCategory = await clothCategoryService.matchForGarment({
            name: extraName, subCategory: extraSubCategory,
            category: extraGarment.category || extraAi.category, tags: extraAi.tags,
          });
          await WardrobeItem.create({
            userId,
            wardrobeId: targetWardrobeId,
            name: extraName,
            category: extraClothCategory?.tryOnRole || options.category || mapAiCategoryToDbCategory(extraGarment.category || extraAi.category) || extraGarment.category || extraAi.category || (extraGarment.garmentType === 'lower_wear' ? 'LOWER_WEAR' : 'UPPER_WEAR'),
            clothCategoryId: extraClothCategory?._id || null,
            subCategory: extraSubCategory,
            color: extraAi.color || '',
            pattern: extraAi.attributes?.pattern || 'SOLID',
            fabric: extraAi.attributes?.fabric || 'COTTON',
            fit: extraAi.attributes?.fit || 'REGULAR_FIT',
            neckline: extraAi.attributes?.neckline || 'Round Neck',
            sleeveLength: extraAi.attributes?.sleeveLength || 'HALF_SLEEVE',
            sleeveStyle: extraAi.attributes?.sleeveStyle || 'HALF_SLEEVE',
            occasion: extraAi.attributes?.occasions || ['CASUAL'],
            season: extraAi.attributes?.seasons || ['ALL_SEASON'],
            style: extraAi.attributes?.styleAesthetic || 'CASUAL',
            tags: extraAi.tags || [],
            attributes: {
              ...(extraAi.attributes || {}),
              clothCategoryMatchStatus: extraClothCategory ? 'MATCHED' : 'UNMATCHED',
              clothCategoryMatchValue: extraClothCategory?.name || extraSubCategory || extraName,
            },
            images: [
              {
                url: extraGarment.url || originalImageUrl,
                type: 'SEGMENTED',
                isPrimary: true,
                filename: extraGarment.filename || file.filename,
              },
            ],
            sourceType: options.sourceType || 'CAMERA_CAPTURE',
            sourcePhotoUrl: originalImageUrl,
            sourceImageIndex: idx,
            processingStatus: 'COMPLETED',
            isActive: true,
          });
          console.log(`✅ [BackgroundWorker] Extra split garment created from photo: "${extraAi.name}"`);
        } catch (extraErr) {
          console.warn('[BackgroundWorker] Extra garment creation warning:', extraErr.message);
        }
      }
    }
  } catch (err) {
    console.error(`❌ [BackgroundWorker] Failed to process item ${itemId}: ${err.message}`);
    await WardrobeItem.findByIdAndUpdate(itemId, {
      processingStatus: 'FAILED',
      failureReason: err.message || 'Cloth AI processing failed',
      name: options.name || 'Dress Item',
      category: options.category || 'UPPER_WEAR',
    });
  }
};

/**
 * Universal Wardrobe Item Processing & Persistence Pipeline:
 * 1. Takes uploaded image + mode ('with_person' | 'without_person')
 * 2. Immediately saves item with status='PROCESSING' and returns to UI in <200ms
 * 3. Asynchronously triggers Python parsing, garment split, and Gemini cloth analysis
 */
const processAndSaveWardrobeItem = async (userId, file, options = {}) => {
  if (!file) {
    throw new ApiError(400, 'Please upload an image');
  }

  const mode = options.mode || options.personMode || options.type || (options.withPerson === 'true' || options.withPerson === true ? 'with_person' : 'without_person');
  let targetWardrobeId = options.wardrobeId || null;
  if (!targetWardrobeId) {
    const defaultW = (await Wardrobe.findOne({ userId, isDefault: true })) || (await Wardrobe.findOne({ userId }));
    if (defaultW) targetWardrobeId = defaultW._id;
  }

  const sourceImageHash = calculateSourceImageHash(file.path);
  const originalImageUrl = formatUploadUrl(`/uploads/${file.filename}`);

  // Duplicate check
  const isOverride = options.allowDuplicate === true || options.allowDuplicate === 'true' || options.forceAdd === true || options.forceAdd === 'true';
  if (sourceImageHash && !isOverride) {
    const existing = await WardrobeItem.findOne({
      userId,
      ...(targetWardrobeId ? { wardrobeId: targetWardrobeId } : {}),
      sourceImageHash,
    });

    if (existing) {
      const doc = existing.toObject ? existing.toObject() : existing;
      doc.isDuplicate = true;
      doc.isExistingItem = true;
      return {
        success: true,
        isDuplicate: true,
        item: doc,
        items: [],
        duplicates: [doc],
      };
    }
  }

  // Create immediate item with PROCESSING status
  const initialItem = await WardrobeItem.create({
    userId,
    wardrobeId: targetWardrobeId,
    name: options.name || 'Analyzing Outfit...',
    category: options.category || 'PENDING',
    subCategory: options.subCategory || '',
    color: options.color || '',
    processingStatus: 'PROCESSING',
    images: [
      {
        url: originalImageUrl,
        type: 'ORIGINAL',
        isPrimary: true,
        filename: file.filename,
      },
    ],
    sourceType: options.sourceType || 'CAMERA_CAPTURE',
    sourcePhotoUrl: originalImageUrl,
    sourceImageHash,
    isActive: true,
  });

  require('../../queues/core/itemProgress').emitItemProgress({
    userId,
    itemId: initialItem._id,
    type: 'cloth',
    event: 'cloth:status',
    status: 'PROCESSING',
    progress: 0,
  });

  // Dispatch background 3D Ghost-Mannequin job:
  // 1. If Redis is available, enqueue via BullMQ with automatic retries, backoff, and concurrency
  // 2. If Redis is offline/fallback, execute smoothly via setImmediate in-memory worker
  const { enqueueGarmentJob } = require('../../queues');
  const { isRedisAvailable } = require('../../config/redis.config');

  const jobPayload = {
    itemId: initialItem._id,
    userId,
    file,
    options: { ...options, mode, wardrobeId: targetWardrobeId },
  };

  const redisOnline = isRedisAvailable();
  const queueEngine = redisOnline ? 'BULLMQ_REDIS' : 'IN_MEMORY_FALLBACK';

  if (redisOnline) {
    console.log(`[WardrobePipeline] 🟢 [BULLMQ] Enqueueing item ${initialItem._id} to Redis queue "garment-ai-queue"`);
    enqueueGarmentJob(jobPayload).catch((qErr) => {
      console.warn('[WardrobePipeline] ⚠️ Enqueue failed, falling back to in-memory worker:', qErr.message);
      setImmediate(() => {
        runBackgroundClothingPipeline(initialItem._id, userId, file, { ...options, mode, wardrobeId: targetWardrobeId })
          .catch((err) => console.error('[BackgroundWorker] Uncaught async error:', err.message));
      });
    });
  } else {
    console.warn(`[WardrobePipeline] ⚠️ [BYPASS] Redis is offline. Running item ${initialItem._id} via in-memory setImmediate fallback.`);
    setImmediate(() => {
      runBackgroundClothingPipeline(initialItem._id, userId, file, { ...options, mode, wardrobeId: targetWardrobeId })
        .catch((err) => console.error('[BackgroundWorker] Uncaught async error:', err.message));
    });
  }

  return {
    success: true,
    isProcessing: true,
    queueEngine,
    mode,
    item: initialItem,
    items: [initialItem],
    duplicates: [],
  };
};

const analyzePhoto = async (userId, file, options = {}) => {
  if (!file) {
    throw new ApiError(400, 'Please upload an image to analyze');
  }

  const originalImageUrl = formatUploadUrl(`/uploads/${file.filename}`);
  const sourceImageHash = calculateSourceImageHash(file.path);

  let targetWardrobeId = options.wardrobeId || null;
  if (!targetWardrobeId) {
    const defaultW = (await Wardrobe.findOne({ userId, isDefault: true })) || (await Wardrobe.findOne({ userId }));
    if (defaultW) targetWardrobeId = defaultW._id;
  }

  const wardrobeFilter = { userId };
  if (targetWardrobeId) {
    wardrobeFilter.wardrobeId = targetWardrobeId;
  }

  // LEVEL 1: Exact Source Image Duplicate Check (Scoped to target Almari, then full wardrobe)
  if (sourceImageHash) {
    let existingExactItems = await WardrobeItem.find({
      ...wardrobeFilter,
      sourceImageHash,
    }).sort({ sourceImageIndex: 1, createdAt: 1 });

    if (existingExactItems.length === 0 && targetWardrobeId) {
      existingExactItems = await WardrobeItem.find({
        userId,
        sourceImageHash,
      }).sort({ sourceImageIndex: 1, createdAt: 1 });
    }

    if (existingExactItems.length > 0) {
      console.log(`[ClothAnalysis] [DUPLICATE_CHECK] Exact source image match found for user: ${userId}, wardrobe: ${targetWardrobeId}, hash: ${sourceImageHash.slice(0, 12)}... Reusing ${existingExactItems.length} existing wardrobe item(s).`);
      const primaryEx = existingExactItems[0];
      const exAttrs = primaryEx.attributes ? (typeof primaryEx.attributes.toJSON === 'function' ? primaryEx.attributes.toJSON() : primaryEx.attributes) : {};
      const autoFilledFields = {
        name: primaryEx.name || '',
        category: primaryEx.category || '',
        subCategory: primaryEx.subCategory || '',
        color: primaryEx.color || exAttrs.primaryColor || '',
        fabric: primaryEx.fabric || exAttrs.fabric || '',
        pattern: primaryEx.pattern || exAttrs.pattern || '',
        fit: primaryEx.fit || exAttrs.fit || '',
        neckline: primaryEx.neckline || exAttrs.neckline || '',
        sleeveLength: primaryEx.sleeveLength || exAttrs.sleeveLength || '',
        occasion: primaryEx.occasion || exAttrs.occasions || [],
        season: primaryEx.season || exAttrs.seasons || [],
        style: primaryEx.style || exAttrs.styleAesthetic || '',
        croppedImageUrl: primaryEx.images?.[0]?.url || originalImageUrl,
        originalImageUrl,
        attributes: exAttrs,
        tags: primaryEx.tags || [],
      };
      return {
        originalImageUrl,
        sourceImageHash,
        isExactDuplicateImage: true,
        detectedItemsCount: existingExactItems.length,
        autoFilledFields,
        analysis: existingExactItems.map((ex) => ({
          tempDetectionId: `det_exact_${ex._id}`,
          name: ex.name,
          category: ex.category,
          subCategory: ex.subCategory,
          croppedImageUrl: ex.images?.[0]?.url || originalImageUrl,
          attributes: ex.attributes ? (typeof ex.attributes.toJSON === 'function' ? ex.attributes.toJSON() : ex.attributes) : {},
          matchType: 'EXISTING_ITEM',
          matchedItem: ex,
          matchResult: {
            status: 'EXACT_MATCH',
            matchType: 'IMAGE_HASH',
            confidenceScore: 1.0,
            message: `Exact duplicate photo detected in this Almari. Reusing existing wardrobe item "${ex.name}".`,
            existingItem: ex,
          },
        })),
      };
    }
  }

  // 1. Detect garments and extract attributes
  const userFaceBoxes = [];
  const rawDetections = await aiVisionService.analyzeImageWithGemini(file.path, userFaceBoxes);

  // 2. Crop detected clothing pieces from the original image
  const croppedDetections = await aiVisionService.cropDetectedItems(file.path, rawDetections, options);

  // 3. Fetch existing wardrobe items for THIS specific Almari to check for duplicates/matches
  let existingItems = await WardrobeItem.find(wardrobeFilter);
  if (existingItems.length === 0 && targetWardrobeId) {
    existingItems = await WardrobeItem.find({ userId });
  }

  // 4. Perform hybrid matching (Exact match, Ambiguous match, New item)
  const matchedDetections = aiVisionService.matchAgainstWardrobe(croppedDetections, existingItems);

  // Enrich each detected garment with its own structured autoFilledFields for multi-item selection in UI
  const formattedDetections = matchedDetections.map((item, idx) => {
    const itemAttrs = item.attributes || {};
    const isExactDuplicate = item.matchResult?.status === 'EXACT_MATCH';
    const isAmbiguous = item.matchResult?.status === 'AMBIGUOUS_MATCH';
    return {
      ...item,
      detectionIndex: idx,
      selected: !isExactDuplicate, // Exact duplicates auto-deselected by default to prevent duplicate adds
      isDuplicate: isExactDuplicate,
      isAmbiguous: isAmbiguous,
      autoFilledFields: {
        name: item.name || '',
        category: item.category || '',
        subCategory: item.subCategory || '',
        color: itemAttrs.primaryColor || '',
        fabric: itemAttrs.fabric || '',
        pattern: itemAttrs.pattern || itemAttrs.designPattern || '',
        fit: itemAttrs.fit || '',
        neckline: itemAttrs.neckline || '',
        sleeveLength: itemAttrs.sleeveLength || itemAttrs.sleeveStyle || '',
        sleeveStyle: itemAttrs.sleeveStyle || '',
        occasion: itemAttrs.occasions || itemAttrs.occasion || [],
        season: itemAttrs.seasons || itemAttrs.season || [],
        style: itemAttrs.styleAesthetic || itemAttrs.style || '',
        croppedImageUrl: item.croppedImageUrl || originalImageUrl,
        originalImageUrl,
        attributes: itemAttrs,
        tags: [
          itemAttrs.primaryColor,
          item.subCategory,
          item.category,
          ...(itemAttrs.occasions || []),
        ].filter(Boolean),
      },
    };
  });

  // Extract clean, structured autoFilledFields from the primary detected garment for backward compatibility
  const primaryItem = formattedDetections[0] || {};
  const attrs = primaryItem.attributes || {};
  const autoFilledFields = primaryItem.autoFilledFields || {
    name: primaryItem.name || '',
    category: primaryItem.category || '',
    subCategory: primaryItem.subCategory || '',
    color: attrs.primaryColor || '',
    fabric: attrs.fabric || '',
    pattern: attrs.pattern || attrs.designPattern || '',
    fit: attrs.fit || '',
    neckline: attrs.neckline || '',
    sleeveLength: attrs.sleeveLength || attrs.sleeveStyle || '',
    sleeveStyle: attrs.sleeveStyle || '',
    occasion: attrs.occasions || attrs.occasion || [],
    season: attrs.seasons || attrs.season || [],
    style: attrs.styleAesthetic || attrs.style || '',
    croppedImageUrl: primaryItem.croppedImageUrl || originalImageUrl,
    originalImageUrl,
    attributes: attrs,
    tags: [
      attrs.primaryColor,
      primaryItem.subCategory,
      primaryItem.category,
      ...(attrs.occasions || []),
    ].filter(Boolean),
  };

  return {
    originalImageUrl,
    sourceImageHash,
    detectedItemsCount: formattedDetections.length,
    autoFilledFields,
    analysis: formattedDetections,
    items: formattedDetections,
    matchResult: primaryItem.matchResult || null,
    matchedItem: primaryItem.matchedItem || null,
    isDuplicate: !!primaryItem.isDuplicate,
    isAmbiguous: !!primaryItem.isAmbiguous,
  };
};

/**
 * Scan a single user gallery photo, verify authenticated user presence using reference face,
 * and extract user-specific clothing with segmentation, duplicate prevention, and intelligent wardrobe persistence.
 */
const scanGalleryPhoto = async (userId, file, options = {}) => {
  if (!file) {
    throw new ApiError(400, 'Please upload a gallery photo to scan');
  }

  const sourceImageHash = calculateSourceImageHash(file.path);
  const autoPersist = options.autoPersist !== false;

  let targetWardrobeId = options.wardrobeId || null;
  if (!targetWardrobeId) {
    const defaultW = (await Wardrobe.findOne({ userId, isDefault: true })) || (await Wardrobe.findOne({ userId }));
    if (defaultW) targetWardrobeId = defaultW._id;
  }

  const wardrobeFilter = { userId };
  if (targetWardrobeId) {
    wardrobeFilter.wardrobeId = targetWardrobeId;
  }

  console.log(`[ClothAnalysis] Scan initiated for user: ${userId}, wardrobe: ${targetWardrobeId}, file: ${file.filename}, hash: ${sourceImageHash ? sourceImageHash.slice(0, 12) : 'null'}`);

  // LEVEL 1: Exact Source Image Duplicate Check (Scoped to target Almari, then full wardrobe)
  if (sourceImageHash) {
    let existingExactItems = await WardrobeItem.find({
      ...wardrobeFilter,
      sourceImageHash,
    }).sort({ sourceImageIndex: 1, createdAt: 1 });

    if (existingExactItems.length === 0 && targetWardrobeId) {
      existingExactItems = await WardrobeItem.find({
        userId,
        sourceImageHash,
      }).sort({ sourceImageIndex: 1, createdAt: 1 });
    }

    if (existingExactItems.length > 0) {
      console.log(`[ClothAnalysis] [DUPLICATE_CHECK] Exact source image match found for user: ${userId}, wardrobe: ${targetWardrobeId}, hash: ${sourceImageHash.slice(0, 12)}... Reusing ${existingExactItems.length} existing wardrobe item(s).`);

      const processedItems = [];
      for (const ex of existingExactItems) {
        const persistedGarment = ex;

        processedItems.push({
          tempDetectionId: `det_exact_${ex._id}`,
          name: ex.name,
          category: ex.category,
          subCategory: ex.subCategory,
          croppedImageUrl: ex.images?.[0]?.url || formatUploadUrl(`/uploads/${file.filename}`),
          attributes: ex.attributes ? (typeof ex.attributes.toJSON === 'function' ? ex.attributes.toJSON() : ex.attributes) : {},
          matchType: 'EXISTING_ITEM',
          matchedItem: persistedGarment,
          status: 'EXACT_MATCH',
          wardrobeItemId: ex._id,
          similarity: 1.0,
          garment: persistedGarment,
          matchResult: {
            status: 'EXACT_MATCH',
            matchType: 'IMAGE_HASH',
            confidenceScore: 1.0,
            message: `Exact duplicate photo detected in this Almari. Reusing existing wardrobe item "${ex.name}".`,
            existingItem: ex,
          },
        });
      }

      return {
        matched: true,
        isExactDuplicateImage: true,
        sourceImageHash,
        matchedFace: {
          confidence: 1.0,
          similarity: 1.0,
        },
        facesDetected: 1,
        originalImageUrl: formatUploadUrl(`/uploads/${file.filename}`),
        detectedItemsCount: processedItems.length,
        items: processedItems,
      };
    }
  }

    const fileMeta = {
    filename: file.filename,
    size: file.size,
    mimetype: file.mimetype,
    path: file.path,
  };

  // 1. Detect all faces in photo and compare against authenticated user's reference face
  const scanResult = await faceRecognitionService.scanGalleryImage(
    userId,
    file.path,
    fileMeta,
    options.threshold || null,
    options.wardrobeId || null
  );

  // If user is not present in the photo
  if (!scanResult.matched || !scanResult.matchedFaces || scanResult.matchedFaces.length === 0) {
    console.log(`[ClothAnalysis] Target person for wardrobe ${options.wardrobeId || 'default'} NOT detected in ${file.filename}. Skipped clothing extraction.`);
    return {
      matched: false,
      reason: 'USER_NOT_FOUND',
      facesDetected: scanResult.facesDetected || 0,
      originalImageUrl: formatUploadUrl(`/uploads/${file.filename}`),
      items: [],
    };
  }

  // Authenticated user IS present!
  const primaryMatchedFace = scanResult.matchedFaces[0];
  const userFaceBoxes = scanResult.matchedFaces.map((f) => f.boundingBox);
  console.log(`[ClothAnalysis] Target person verified (Faces detected: ${scanResult.facesDetected}, confidence: ${primaryMatchedFace.confidence || primaryMatchedFace.similarity})`);

  // 2. Gemini Clothing Detection (targeted specifically to authenticated user face coordinates)
  const rawDetections = await aiVisionService.analyzeImageWithGemini(file.path, userFaceBoxes);

  // 3. Sharp Crop + Segmentation (ISNet/U2Net via @imgly/background-removal-node -> transparent WebP)
  const croppedDetections = await aiVisionService.cropDetectedItems(file.path, rawDetections, options);
  console.log(`[ClothAnalysis] Detected & segmented ${croppedDetections.length} garments for user ${userId}`);

  // 4. Duplicate / Similarity matching against target Almari's existing items
  let existingItems = await WardrobeItem.find(wardrobeFilter);
  if (existingItems.length === 0 && targetWardrobeId) {
    existingItems = await WardrobeItem.find({ userId });
  }
  const inFlightItems = [...existingItems];

  const processedItems = [];

  for (let i = 0; i < croppedDetections.length; i++) {
    const rawDetection = croppedDetections[i];
    // Match against existing database items AND any items newly persisted in this same request
    const matchResults = aiVisionService.matchAgainstWardrobe([rawDetection], inFlightItems);
    const itemMatch = matchResults[0];

    const matchStatus = itemMatch.matchResult?.status || 'NEW_ITEM';
    const confidenceScore = itemMatch.matchResult?.confidenceScore || 0;
    const existingMatchedItem = itemMatch.matchResult?.existingItem || itemMatch.matchedItem;

    let finalStatus = 'NEW_ITEM';
    let wardrobeItemId = null;
    let persistedGarment = null;

    if (matchStatus === 'EXACT_MATCH' && existingMatchedItem) {
      finalStatus = 'EXACT_MATCH';
      wardrobeItemId = existingMatchedItem._id;
      persistedGarment = existingMatchedItem;
      console.log(`[ClothAnalysis] Garment "${itemMatch.name}": EXACT_MATCH with "${existingMatchedItem.name}" (ID: ${wardrobeItemId}, score: ${confidenceScore}). Duplicate skipped.`);
    } else if (matchStatus === 'AMBIGUOUS_MATCH') {
      finalStatus = 'AMBIGUOUS_MATCH';
      console.log(`[ClothAnalysis] Garment "${itemMatch.name}": AMBIGUOUS_MATCH (score: ${confidenceScore}). Preserving ambiguity for user confirmation.`);
    } else {
      // NEW_ITEM -> Persist new wardrobe record
      finalStatus = 'CREATED';
      console.log(`[ClothAnalysis] Garment "${itemMatch.name}": NEW_ITEM detected. Creating wardrobe record.`);

      if (autoPersist) {
        const primaryColor = rawDetection.attributes?.primaryColor || '';
        const subCat = rawDetection.subCategory || rawDetection.category || 'Garment';
        const defaultName = primaryColor ? `${primaryColor} ${subCat}` : `${rawDetection.category || 'Garment'} Item`;

        let finalWardrobeId = options.wardrobeId || null;
        if (!finalWardrobeId) {
          const defaultW = (await Wardrobe.findOne({ userId, isDefault: true })) || (await Wardrobe.findOne({ userId }));
          if (defaultW) finalWardrobeId = defaultW._id;
        }

        try {
          const newItem = await WardrobeItem.create({
            userId,
            wardrobeId: finalWardrobeId || null,
            name: rawDetection.name || defaultName,
            category: rawDetection.category || 'OTHER',
            subCategory: rawDetection.subCategory || 'Other',
            color: primaryColor,
            pattern: rawDetection.attributes?.pattern || rawDetection.attributes?.designPattern || '',
            fabric: rawDetection.attributes?.fabric || '',
            occasion: rawDetection.attributes?.occasions || rawDetection.occasion || [],
            season: rawDetection.attributes?.seasons || rawDetection.season || [],
            style: rawDetection.attributes?.styleAesthetic || rawDetection.style || '',
            sourceType: 'GALLERY_SCAN',
            sourcePhotoUrl: formatUploadUrl(`/uploads/${file.filename}`),
            sourceImageHash: sourceImageHash || null,
            sourceImageIndex: i,
            images: [
              {
                url: formatUploadUrl(rawDetection.croppedImageUrl || `/uploads/${file.filename}`),
                filename: rawDetection.croppedFilename || file.filename,
                isPrimary: true,
              },
            ],
            attributes: rawDetection.attributes || {},
            tags: ['Auto-Extracted', 'Gallery-Scan', primaryColor, rawDetection.category].filter(Boolean),
          });

          wardrobeItemId = newItem._id;
          persistedGarment = newItem;
          inFlightItems.push(newItem);
          console.log(`[ClothAnalysis] Created new wardrobe record "${newItem.name}" (ID: ${newItem._id})`);
        } catch (createErr) {
          console.error(`[ClothAnalysis] Error creating wardrobe item for "${rawDetection.name}":`, createErr);
          finalStatus = 'FAILED';
        }
      }
    }

    processedItems.push({
      ...itemMatch,
      status: finalStatus,
      wardrobeItemId: wardrobeItemId,
      similarity: confidenceScore,
      garment: persistedGarment,
    });
  }

  return {
    matched: true,
    matchedFace: {
      confidence: primaryMatchedFace.confidence || primaryMatchedFace.detectionConfidence,
      similarity: primaryMatchedFace.similarity,
      distance: primaryMatchedFace.distance,
      boundingBox: primaryMatchedFace.boundingBox,
    },
    facesDetected: scanResult.facesDetected,
    originalImageUrl: formatUploadUrl(`/uploads/${file.filename}`),
    detectedItemsCount: processedItems.length,
    items: processedItems,
  };
};

/**
 * Bulk add standalone dress photos (1 to 100 photos)
 * Automatically detects garments, crops clean cards, checks duplicates, and saves directly into wardrobe.
 */
const bulkAddDressPhotos = async (userId, files = [], options = {}) => {
  if (!files || files.length === 0) {
    throw new ApiError(400, 'Please upload at least one clothing photo to digitize');
  }

  let targetWardrobeId = options.wardrobeId || null;
  let targetWardrobeName = '';
  if (targetWardrobeId) {
    try {
      const targetWardrobe = await Wardrobe.findOne({ _id: targetWardrobeId, userId });
      if (targetWardrobe) {
        targetWardrobeName = targetWardrobe.name;
      }
    } catch (wErr) {
      console.warn(`[ClothAnalysis] Failed to fetch wardrobe for id ${targetWardrobeId}:`, wErr.message);
    }
  }
  if (!targetWardrobeId) {
    const defaultW = (await Wardrobe.findOne({ userId, isDefault: true })) || (await Wardrobe.findOne({ userId }));
    if (defaultW) {
      targetWardrobeId = defaultW._id;
      targetWardrobeName = defaultW.name;
    }
  }

  const wardrobeFilter = { userId };
  if (targetWardrobeId) {
    wardrobeFilter.wardrobeId = targetWardrobeId;
  }

  const results = {
    totalPhotosReceived: files.length,
    totalGarmentsExtracted: 0,
    targetWardrobeName: targetWardrobeName || null,
    newItemsCreated: [],
    existingMatches: [],
    details: [],
  };

  for (let idx = 0; idx < files.length; idx++) {
    const file = files[idx];
    const sourceImageHash = calculateSourceImageHash(file.path);

    // LEVEL 1: Exact Source Image Duplicate Check (Scoped to target Almari, then full wardrobe)
    if (sourceImageHash) {
      let existingExactItems = await WardrobeItem.find({
        ...wardrobeFilter,
        sourceImageHash,
      }).sort({ sourceImageIndex: 1, createdAt: 1 });

      if (existingExactItems.length === 0 && targetWardrobeId) {
        existingExactItems = await WardrobeItem.find({
          userId,
          sourceImageHash,
        }).sort({ sourceImageIndex: 1, createdAt: 1 });
      }

      if (existingExactItems.length > 0) {
        console.log(`[ClothAnalysis] [bulkAddDressPhotos] [DUPLICATE_CHECK] Exact duplicate image found for user: ${userId}, wardrobe: ${targetWardrobeId}, hash: ${sourceImageHash.slice(0, 12)}... Reusing ${existingExactItems.length} existing items (skipped duplicate addition).`);
        for (const ex of existingExactItems) {
          results.existingMatches.push(ex);
        }
        results.totalGarmentsExtracted += existingExactItems.length;
        results.details.push({
          filename: file.filename,
          originalImageUrl: `/uploads/${file.filename}`,
          garmentsFound: existingExactItems.length,
          createdItems: 0,
          matchedItems: existingExactItems.length,
          isExactDuplicateImage: true,
        });
        continue;
      }
    }

    try {
      // 1. Detect garments in this photo (standalone clothing item or flat lay)
      const rawDetections = await aiVisionService.analyzeImageWithGemini(file.path);
      const croppedDetections = await aiVisionService.cropDetectedItems(file.path, rawDetections, options);

      // 2. Fetch up-to-date closet items for this target Almari to prevent duplicate additions
      let existingItems = await WardrobeItem.find(wardrobeFilter);
      if (existingItems.length === 0 && targetWardrobeId) {
        existingItems = await WardrobeItem.find({ userId });
      }
      const inFlightItems = [...existingItems, ...results.newItemsCreated];
      const matchedDetections = aiVisionService.matchAgainstWardrobe(croppedDetections, inFlightItems);

      const fileCreatedItems = [];
      const fileMatchedItems = [];

      for (let itemIdx = 0; itemIdx < matchedDetections.length; itemIdx++) {
        const item = matchedDetections[itemIdx];
        if (item.matchResult?.status === 'EXACT_MATCH' && item.matchResult?.existingItem) {
          fileMatchedItems.push(item.matchResult.existingItem);
          results.existingMatches.push(item.matchResult.existingItem);
        } else {
          // Create new wardrobe item
          const primaryColor = item.attributes?.primaryColor || '';
          const subCat = item.subCategory || item.category || 'Dress';
          const defaultName = primaryColor ? `${primaryColor} ${subCat}` : `${item.category || 'Garment'} Item`;

          let finalWardrobeId = options.wardrobeId || null;
          if (!finalWardrobeId) {
            const defaultW = (await Wardrobe.findOne({ userId, isDefault: true })) || (await Wardrobe.findOne({ userId }));
            if (defaultW) finalWardrobeId = defaultW._id;
          }

          const newItem = await WardrobeItem.create({
            userId,
            wardrobeId: finalWardrobeId || null,
            name: item.name || defaultName,
            category: item.category || 'OTHER',
            subCategory: item.subCategory || 'Other',
            color: primaryColor,
            pattern: item.attributes?.pattern || item.attributes?.designPattern || '',
            fabric: item.attributes?.fabric || '',
            occasion: item.attributes?.occasions || item.occasion || [],
            season: item.attributes?.seasons || item.season || [],
            style: item.attributes?.styleAesthetic || item.style || '',
            sourceType: 'MANUAL_UPLOAD',
            sourcePhotoUrl: formatUploadUrl(`/uploads/${file.filename}`),
            sourceImageHash: sourceImageHash || null,
            sourceImageIndex: itemIdx,
            images: [
              {
                url: formatUploadUrl(item.croppedImageUrl || `/uploads/${file.filename}`),
                filename: item.croppedFilename || file.filename,
                isPrimary: true,
              },
            ],
            attributes: item.attributes || {},
            tags: ['Bulk-Digitized', primaryColor, item.category].filter(Boolean),
          });

          fileCreatedItems.push(newItem);
          results.newItemsCreated.push(newItem);
          inFlightItems.push(newItem);
        }
      }

      results.totalGarmentsExtracted += croppedDetections.length;
      results.details.push({
        filename: file.filename,
        originalImageUrl: formatUploadUrl(`/uploads/${file.filename}`),
        garmentsFound: croppedDetections.length,
        createdItems: fileCreatedItems,
        matchedItems: fileMatchedItems,
      });
    } catch (err) {
      console.error(`[ClothAnalysis] [bulkAddDressPhotos] Error on file ${file.filename}:`, err);
      results.details.push({
        filename: file.filename,
        error: err.message,
      });
    }
  }

  let summaryMessage = '';
  const almariLabel = targetWardrobeName ? `"${targetWardrobeName}"` : 'Almari';
  if (results.totalPhotosReceived === 0) {
    summaryMessage = 'No photos were uploaded to process.';
  } else if (results.totalGarmentsExtracted === 0) {
    summaryMessage = 'No garments could be detected from the uploaded photo(s).';
  } else if (results.newItemsCreated.length > 0 && results.existingMatches.length > 0) {
    summaryMessage = `Extracted ${results.totalGarmentsExtracted} garment(s): ${results.newItemsCreated.length} added to ${almariLabel}, ${results.existingMatches.length} duplicate(s) already exist (skipped duplicate additions).`;
  } else if (results.newItemsCreated.length > 0) {
    summaryMessage = `Successfully extracted and added ${results.newItemsCreated.length} garment(s) to ${almariLabel}.`;
  } else {
    summaryMessage = `Extracted ${results.totalGarmentsExtracted} garment(s), but all ${results.existingMatches.length} already exist in ${almariLabel} (skipped duplicate additions).`;
  }
  results.summaryMessage = summaryMessage;

  // Dispatch Centralized Dynamic FCM Push Notification if items were added
  if (results.newItemsCreated && results.newItemsCreated.length > 0) {
    try {
      const notificationDispatcher = require('../notification/dispatcher/notificationDispatcher');
      notificationDispatcher
        .send('AI_GARMENT_ANALYSIS_COMPLETED', {
          userId,
          resourceId: String(targetWardrobeId || Date.now()),
          variables: {
            garmentName: `${results.newItemsCreated.length} garment(s) in ${almariLabel}`,
            itemId: String(results.newItemsCreated[0]?._id || ''),
          },
          customData: {
            type: 'WARDROBE_DIGITIZED',
            count: String(results.newItemsCreated.length),
            wardrobeId: String(targetWardrobeId || ''),
          },
        })
        .catch((err) => console.warn('[FCM Digitization Notification Warning]:', err.message));
    } catch (fcmErr) {
      console.warn('[FCM Digitization Notification Warning]:', fcmErr.message);
    }
  }

  return results;
};

/**
 * Gallery Batch Ingestion Pipeline (Iterate over photos, Face Match -> Garment Segment -> Wardrobe Store)
 */
const ingestGalleryPhotos = async (userId, files = [], options = {}) => {
  if (!files || files.length === 0) {
    throw new ApiError(400, 'Please provide at least one photo from the gallery to ingest');
  }

    const autoCreateNewItems = options.autoCreateNewItems !== false;
  const threshold = options.threshold || null;

  let targetOwnerName = '';
  let targetWardrobeName = '';
  if (options.wardrobeId) {
    try {
      const targetWardrobe = await Wardrobe.findOne({ _id: options.wardrobeId, userId });
      if (targetWardrobe) {
        targetWardrobeName = targetWardrobe.name;
        targetOwnerName = targetWardrobe.ownerName || targetWardrobe.name;
      }
    } catch (wErr) {
      console.warn(`[ClothAnalysis] Failed to fetch wardrobe for id ${options.wardrobeId}:`, wErr.message);
    }
  }

  const results = {
    totalImagesReceived: files.length,
    matchedUserImagesCount: 0,
    unmatchedImagesCount: 0,
    targetOwnerName: targetOwnerName || null,
    targetWardrobeName: targetWardrobeName || null,
    newWardrobeItemsCreated: [],
    details: [],
  };

  let targetWardrobeId = options.wardrobeId || null;
  if (!targetWardrobeId) {
    const defaultW = (await Wardrobe.findOne({ userId, isDefault: true })) || (await Wardrobe.findOne({ userId }));
    if (defaultW) targetWardrobeId = defaultW._id;
  }

  const wardrobeFilter = { userId };
  if (targetWardrobeId) {
    wardrobeFilter.wardrobeId = targetWardrobeId;
  }

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const fileMeta = {
      filename: file.filename,
      size: file.size,
      mimetype: file.mimetype,
      path: file.path,
    };

    const sourceImageHash = calculateSourceImageHash(file.path);

    // Level 1: Exact Source Image Duplicate Check (Scoped to target Almari, then full wardrobe)
    if (sourceImageHash) {
      let existingExactItems = await WardrobeItem.find({
        ...wardrobeFilter,
        sourceImageHash,
      }).sort({ sourceImageIndex: 1, createdAt: 1 });

      if (existingExactItems.length === 0 && targetWardrobeId) {
        existingExactItems = await WardrobeItem.find({
          userId,
          sourceImageHash,
        }).sort({ sourceImageIndex: 1, createdAt: 1 });
      }

      if (existingExactItems.length > 0) {
        console.log(`[ClothAnalysis] [GalleryIngest] [DUPLICATE_CHECK] Exact duplicate image found for user: ${userId}, wardrobe: ${targetWardrobeId}, hash: ${sourceImageHash.slice(0, 12)}... Reusing ${existingExactItems.length} existing items (skipped duplicate addition).`);
        results.matchedUserImagesCount++;

        results.details.push({
          filename: file.filename,
          originalImageUrl: formatUploadUrl(`/uploads/${file.filename}`),
          isUserFound: true,
          isExactDuplicateImage: true,
          userFaceScore: 1.0,
          garmentsDetected: existingExactItems.length,
          newItemsAdded: 0,
          existingItemsMatched: existingExactItems.length,
          items: existingExactItems.map((ex) => ({
            name: ex.name,
            category: ex.category,
            subCategory: ex.subCategory,
            croppedImageUrl: ex.images?.[0]?.url || formatUploadUrl(`/uploads/${file.filename}`),
            matchType: 'EXISTING_ITEM',
            matchedItem: ex,
            status: 'EXACT_MATCH',
            matchResult: {
              status: 'EXACT_MATCH',
              matchType: 'IMAGE_HASH',
              confidenceScore: 1.0,
              message: 'Exact duplicate photo detected in this Almari (skipped duplicate addition).',
              existingItem: ex,
            },
          })),
        });

        continue;
      }
    }

    try {
      // 1. Face Recognition: Is the user in this photo?
      const scanResult = await faceRecognitionService.scanGalleryImage(
        userId,
        file.path,
        fileMeta,
        threshold,
        targetWardrobeId
      );

      if (!scanResult.matched) {
        results.unmatchedImagesCount++;
        results.details.push({
          filename: file.filename,
          originalImageUrl: formatUploadUrl(`/uploads/${file.filename}`),
          isUserFound: false,
          facesDetected: scanResult.facesDetected,
          message: 'User face not detected in this photo. Skipped wardrobe extraction.',
        });
        continue;
      }

      // User IS found in this photo!
      results.matchedUserImagesCount++;

      // 2. Vision AI: Extract clothing items specifically for the matched user in this photo
      const userFaceBoxes = (scanResult.matchedFaces || []).map((f) => f.boundingBox);
      const rawDetections = await aiVisionService.analyzeImageWithGemini(file.path, userFaceBoxes);
      const croppedDetections = await aiVisionService.cropDetectedItems(file.path, rawDetections, options);

      // 3. Match against target Almari's existing wardrobe items
      let existingItems = await WardrobeItem.find(wardrobeFilter);
      if (existingItems.length === 0 && targetWardrobeId) {
        existingItems = await WardrobeItem.find({ userId });
      }
      const inFlightItems = [...existingItems];

      const imageNewItems = [];
      const imageMatchedItemIds = [];
      const matchedDetections = [];

      for (let gIdx = 0; gIdx < croppedDetections.length; gIdx++) {
        const rawDetection = croppedDetections[gIdx];
        const matchRes = aiVisionService.matchAgainstWardrobe([rawDetection], inFlightItems);
        const item = matchRes[0];

        const matchedItem = item.matchResult?.existingItem || item.matchedItem;

        if (item.matchResult?.status === 'EXACT_MATCH' && matchedItem) {
          imageMatchedItemIds.push(matchedItem._id);
          item.status = 'EXACT_MATCH';
          item.garment = matchedItem;
          matchedDetections.push(item);
        } else if (autoCreateNewItems) {
          // Ingest new WardrobeItem
          const primaryColor = item.attributes?.primaryColor || rawDetection.color || '';
          const subCat = item.subCategory || item.category || 'Dress';
          const defaultName = primaryColor ? `${primaryColor} ${subCat}` : `${item.category || 'Garment'} Item`;

          let finalWardrobeId = options.wardrobeId || null;
          if (!finalWardrobeId) {
            const defaultW = (await Wardrobe.findOne({ userId, isDefault: true })) || (await Wardrobe.findOne({ userId }));
            if (defaultW) finalWardrobeId = defaultW._id;
          }

          const newItem = await WardrobeItem.create({
            userId,
            wardrobeId: finalWardrobeId || null,
            name: item.name || defaultName,
            category: item.category || 'OTHER',
            subCategory: item.subCategory || 'Other',
            color: primaryColor,
            pattern: item.attributes?.pattern || item.attributes?.designPattern || '',
            fabric: item.attributes?.fabric || '',
            occasion: item.attributes?.occasions || item.occasion || [],
            season: item.attributes?.seasons || item.season || [],
            style: item.attributes?.styleAesthetic || item.style || '',
            sourceType: 'GALLERY_SCAN',
            sourcePhotoUrl: formatUploadUrl(`/uploads/${file.filename}`),
            sourceImageHash: sourceImageHash || null,
            sourceImageIndex: gIdx,
            images: [
              {
                url: formatUploadUrl(item.croppedImageUrl || `/uploads/${file.filename}`),
                filename: item.croppedFilename || file.filename,
                isPrimary: true,
              },
            ],
            attributes: item.attributes || {},
            tags: ['Auto-Extracted', 'Gallery-Scan', primaryColor, item.category].filter(Boolean),
          });

          item.status = 'CREATED';
          item.garment = newItem;
          matchedDetections.push(item);

          inFlightItems.push(newItem);
          imageNewItems.push(newItem);
          results.newWardrobeItemsCreated.push(newItem);
        } else {
          matchedDetections.push(item);
        }
      }

      results.details.push({
        filename: file.filename,
        originalImageUrl: formatUploadUrl(`/uploads/${file.filename}`),
        isUserFound: true,
        userFaceScore: scanResult.matchedFaces?.[0]?.similarityScore || scanResult.matchedFaces?.[0]?.confidence || 1.0,
        garmentsDetected: croppedDetections.length,
        newItemsAdded: imageNewItems.length,
        existingItemsMatched: imageMatchedItemIds.length,
        items: matchedDetections.map((m) => ({
          name: m.name,
          category: m.category,
          subCategory: m.subCategory,
          color: m.attributes?.primaryColor || m.color || '',
          fabric: m.attributes?.fabric || m.fabric || '',
          croppedImageUrl: formatUploadUrl(m.croppedImageUrl || `/uploads/${file.filename}`),
          status: m.status || 'CREATED',
          matchStatus: m.matchResult?.status || 'NEW_ITEM',
        })),
      });
    } catch (err) {
      console.error(`[ClothAnalysis] [GalleryIngest] Error processing file ${file.filename}:`, err);
      results.details.push({
        filename: file.filename,
        error: err.message,
      });
    }
  }

  let summaryMessage = '';
  const personLabel = targetOwnerName
    ? (targetWardrobeName ? `${targetOwnerName} (${targetWardrobeName})` : targetOwnerName)
    : 'your face';
  const almariLabel = targetWardrobeName ? `"${targetWardrobeName}"` : 'wardrobe';

  const totalGarmentsDetected = results.details.reduce((acc, d) => acc + (d.garmentsDetected || 0), 0);
  const totalDuplicatesSkipped = results.details.reduce((acc, d) => acc + (d.existingItemsMatched || 0), 0);

  if (results.totalImagesReceived === 0) {
    summaryMessage = 'No gallery photos were uploaded to scan.';
  } else if (results.matchedUserImagesCount === 0) {
    summaryMessage = targetOwnerName
      ? `Gallery scan completed: 0 out of ${results.totalImagesReceived} photo(s) matched ${personLabel}.`
      : `Gallery scan completed: Your face was not detected in any of the ${results.totalImagesReceived} photo(s).`;
  } else if (results.newWardrobeItemsCreated.length > 0 && totalDuplicatesSkipped > 0) {
    summaryMessage = `Gallery scan completed: ${results.matchedUserImagesCount} photo(s) matched ${personLabel}. Extracted ${totalGarmentsDetected} garment(s): ${results.newWardrobeItemsCreated.length} added to ${almariLabel}, ${totalDuplicatesSkipped} duplicate(s) already exist (skipped duplicate additions).`;
  } else if (results.newWardrobeItemsCreated.length > 0) {
    summaryMessage = `Gallery scan completed: ${results.matchedUserImagesCount} photo(s) matched ${personLabel}. Extracted and added ${results.newWardrobeItemsCreated.length} new garment(s) to ${almariLabel}.`;
  } else {
    summaryMessage = `Gallery scan completed: ${results.matchedUserImagesCount} photo(s) matched ${personLabel}. Extracted ${totalGarmentsDetected || totalDuplicatesSkipped} garment(s), but all already exist in ${almariLabel} (skipped duplicate additions).`;
  }

  results.summaryMessage = summaryMessage;

  // Dispatch Centralized Dynamic FCM Push Notification if items were added
  if (results.newWardrobeItemsCreated && results.newWardrobeItemsCreated.length > 0) {
    try {
      const notificationDispatcher = require('../notification/dispatcher/notificationDispatcher');
      notificationDispatcher
        .send('AI_GARMENT_ANALYSIS_COMPLETED', {
          userId,
          resourceId: String(targetWardrobeId || Date.now()),
          variables: {
            garmentName: `${results.newWardrobeItemsCreated.length} garment(s) in ${almariLabel}`,
            itemId: String(results.newWardrobeItemsCreated[0]?._id || ''),
          },
          customData: {
            type: 'WARDROBE_DIGITIZED',
            count: String(results.newWardrobeItemsCreated.length),
            wardrobeId: String(targetWardrobeId || ''),
          },
        })
        .catch((err) => console.warn('[FCM Ingest Notification Warning]:', err.message));
    } catch (fcmErr) {
      console.warn('[FCM Ingest Notification Warning]:', fcmErr.message);
    }
  }

  return results;
};

module.exports = {
  runBackgroundClothingPipeline,
  callPythonGarmentService,
  processAndSaveWardrobeItem,
  calculateSourceImageHash,
  analyzePhoto,
  scanGalleryPhoto,
  bulkAddDressPhotos,
  ingestGalleryPhotos,
};
