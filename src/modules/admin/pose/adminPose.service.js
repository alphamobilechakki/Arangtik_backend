const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');
const axios = require('axios');
const Pose = require('./pose.model');
const ClothCategory = require('../clothCategory/clothCategory.model');
const AiLook = require('../../aiStylist/aiLook.model');
const AiSuggestion = require('../../aiSuggestion/aiSuggestion.model');
const ApiError = require('../../../utils/apiError');
const { formatUploadUrl } = require('../../../utils/url.util');
const { PYTHON_TRYON_URL, POSE_MANAGEMENT_API_KEY } = require('../../../config/env.config');
const upload = require('../../../middlewares/upload.middleware');
const redisConfig = require('../../../config/redis.config');
const poseGeometryFamilies = require('./poseGeometryFamilies.json');
const poseSemanticProfiles = require('./poseSemanticProfiles.json');
const poseImageHashCache = new Map();

const userPoseSelectionQueues = new Map();
const attachPoseGeometry = (pose) => {
  const measured = poseGeometryFamilies[String(pose._id)];
  if (!measured || measured.imageFilename !== pose.imageFilename) {
    return { ...pose, geometryFamilyId: null, geometryConfidence: null, geometryStatus: 'unknown' };
  }
  return { ...pose, ...measured };
};

const getPoseImageSha256 = async (imageFilename) => {
  const filename = String(imageFilename || '');
  if (!filename || path.basename(filename) !== filename) return null;
  const imagePath = path.resolve(upload.UPLOAD_DIR, filename);
  if (!imagePath.startsWith(`${path.resolve(upload.UPLOAD_DIR)}${path.sep}`)) return null;
  try {
    const stats = await fs.stat(imagePath);
    const fileVersion = `${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
    const cached = poseImageHashCache.get(filename);
    if (cached?.fileVersion === fileVersion) return cached.sha256;
    const sha256 = crypto.createHash('sha256').update(await fs.readFile(imagePath)).digest('hex');
    poseImageHashCache.set(filename, { fileVersion, sha256 });
    return sha256;
  } catch (err) {
    poseImageHashCache.delete(filename);
    return null;
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const withRedisTimeout = (operation, timeoutMs) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Redis command timed out')), timeoutMs);
  Promise.resolve(operation).then(resolve, reject).finally(() => clearTimeout(timer));
});
const LOCK_RENEW_SCRIPT = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end';
const LOCK_RELEASE_SCRIPT = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

const withUserPoseSelectionLock = async (userId, fn, { ttlMs = 15_000, waitMs = 4_000, redisClientOverride = null } = {}) => {
  const key = userId ? String(userId) : 'anonymous';
  const prev = userPoseSelectionQueues.get(key) || Promise.resolve();
  let releaseLocal;
  const current = new Promise((resolve) => { releaseLocal = resolve; });
  const chained = prev.then(() => current, () => current);
  userPoseSelectionQueues.set(key, chained);

  await prev.catch(() => {});
  let redisLockKey = null;
  let redisToken = null;
  let client = null;
  let renewTimer = null;
  let ownershipLost = false;
  let renewing = false;
  try {
    client = redisClientOverride || redisConfig.getRedisClient();
    if (!client || typeof client.set !== 'function' || typeof client.eval !== 'function') {
      throw new ApiError(503, 'Distributed AI generation lock is unavailable. Please try again shortly.');
    }
    redisLockKey = `pose:user-lock:${key}`;
    redisToken = `${process.pid}-${Date.now()}-${require('crypto').randomUUID()}`;
    const deadline = Date.now() + waitMs;
    let acquired = false;
    while (Date.now() < deadline) {
      if (redisLockOverrideReady(client) === false) {
        await sleep(Math.min(40, Math.max(1, deadline - Date.now())));
        continue;
      }
      try {
        const remainingMs = Math.max(1, deadline - Date.now());
        const result = await withRedisTimeout(
          client.set(redisLockKey, redisToken, 'PX', ttlMs, 'NX'),
          Math.min(1_000, remainingMs)
        );
        if (result === 'OK') {
          acquired = true;
          break;
        }
      } catch (err) {
        throw new ApiError(503, 'Distributed AI generation lock could not be confirmed. Please retry the request.');
      }
      await sleep(Math.min(40, Math.max(1, deadline - Date.now())));
    }
    if (!acquired) {
      throw new ApiError(409, 'Another AI look is already being generated. Please wait for it to finish.');
    }

    const assertOwnership = async () => {
      if (ownershipLost || !client || (client.status && client.status !== 'ready')) {
        ownershipLost = true;
        throw new ApiError(503, 'Distributed AI generation lock was lost. Please retry the request.');
      }
      try {
        const renewed = await withRedisTimeout(
          client.eval(LOCK_RENEW_SCRIPT, 1, redisLockKey, redisToken, String(ttlMs)),
          Math.min(2_000, Math.floor(ttlMs / 2))
        );
        if (Number(renewed) !== 1) throw new Error('Redis lock ownership changed');
      } catch {
        ownershipLost = true;
        throw new ApiError(503, 'Distributed AI generation lock was lost. Please retry the request.');
      }
    };

    renewTimer = setInterval(() => {
      if (renewing || ownershipLost) return;
      renewing = true;
      assertOwnership().catch(() => { ownershipLost = true; }).finally(() => { renewing = false; });
    }, Math.max(25, Math.floor(ttlMs / 3)));
    renewTimer.unref?.();

    const result = await fn({ assertOwnership, ownershipToken: redisToken });
    await assertOwnership();
    return result;
  } finally {
    if (renewTimer) clearInterval(renewTimer);
    if (client && redisLockKey && redisToken) {
      try {
        await withRedisTimeout(client.eval(LOCK_RELEASE_SCRIPT, 1, redisLockKey, redisToken), 1_000);
      } catch {
        // The ownership token prevents release of another worker's lock; TTL remains the fallback.
      }
    }
    releaseLocal();
    if (userPoseSelectionQueues.get(key) === chained) {
      userPoseSelectionQueues.delete(key);
    }
  }
};

const redisLockOverrideReady = (client) => !client.status || client.status === 'ready';
const {
  DRAPE_SENSITIVE_SLUGS,
  getPoseCategoryIds,
  inferUnambiguousGender,
  inferPoseMetadata,
  buildCandidatePools,
  attachPoseSemantics,
  selectDeterministicHybridPose,
} = require('./adminPoseSelection.helpers');

const parseCategoryIdsInput = (primaryId, multiInput) => {
  let raw = [];
  if (Array.isArray(multiInput)) {
    raw = multiInput;
  } else if (typeof multiInput === 'string' && multiInput.trim()) {
    try {
      const parsed = JSON.parse(multiInput);
      raw = Array.isArray(parsed) ? parsed : multiInput.split(',');
    } catch {
      raw = multiInput.split(',');
    }
  }
  const merged = [primaryId, ...raw].map((v) => String(v || '').trim()).filter(Boolean);
  return [...new Set(merged)];
};

const parseOccasionTagsInput = (input) => {
  if (Array.isArray(input)) return [...new Set(input.map((v) => String(v || '').trim().toLowerCase()).filter(Boolean))];
  if (typeof input === 'string') {
    return [...new Set(input.split(',').map((v) => v.trim().toLowerCase()).filter(Boolean))];
  }
  return [];
};

const analyzePoseImage = async (file, category) => {
  const key = POSE_MANAGEMENT_API_KEY.trim();
  if (!key) throw new ApiError(503, 'POSE_MANAGEMENT_API_KEY is not configured');
  const form = new FormData();
  form.append('image', new Blob([await fs.readFile(file.path)], { type: file.mimetype }), file.originalname);
  form.append('category', category.toLowerCase());
  try {
    const response = await axios.post(`${PYTHON_TRYON_URL.replace(/\/+$/, '')}/api/admin/poses/analyze`, form, {
      headers: { 'x-pose-management-key': key }, timeout: 90_000,
    });
    if (!response.data?.prompt) throw new Error('Empty prompt');
    return response.data;
  } catch (error) {
    const status = error.response?.status === 401 ? 503 : 502;
    throw new ApiError(status, error.response?.data?.detail || 'Python pose analysis failed');
  }
};

const create = async (file, body = {}) => {
  const {
    name, clothCategoryId, clothCategoryIds: rawMultiIds, targetGender,
    framingType, postureType, occasionTags, requiredProp, selectionMode, priority,
  } = body;
  if (!file) throw new ApiError(400, 'Please upload a JPG, PNG, or WEBP pose image');
  const categoryIds = parseCategoryIdsInput(clothCategoryId, rawMultiIds);
  if (!categoryIds.length || categoryIds.some((cid) => !mongoose.isValidObjectId(cid))) {
    throw new ApiError(400, 'Select at least one valid cloth category');
  }
  const categories = await ClothCategory.find({ _id: { $in: categoryIds }, isActive: true });
  if (categories.length !== categoryIds.length) {
    throw new ApiError(404, 'One or more active cloth categories were not found');
  }
  const primaryCategoryId = clothCategoryId && mongoose.isValidObjectId(clothCategoryId)
    ? clothCategoryId
    : categoryIds[0];
  const primaryCategory = categories.find((c) => String(c._id) === String(primaryCategoryId)) || categories[0];

  if (!String(name || '').trim()) throw new ApiError(400, 'Pose name is required');
  const gender = String(targetGender || '').toUpperCase();
  if (!['MALE', 'FEMALE', 'UNISEX'].includes(gender)) throw new ApiError(400, 'Select whether this pose is for men, women, or unisex');
  let analysis;
  try {
    analysis = await analyzePoseImage(file, primaryCategory.name);
    const inferred = inferPoseMetadata({ name, prompt: analysis.prompt, framingType, postureType, requiredProp });
    const pose = await Pose.create({
      name: String(name).trim(),
      targetGender: gender,
      clothCategoryId: primaryCategory._id,
      clothCategoryIds: categoryIds.map((id) => new mongoose.Types.ObjectId(id)),
      framingType: inferred.framingType,
      postureType: inferred.postureType,
      requiredProp: inferred.requiredProp,
      occasionTags: parseOccasionTagsInput(occasionTags),
      selectionMode: selectionMode === 'fixed' ? 'fixed' : 'auto',
      priority: Number(priority) || 0,
      imageUrl: formatUploadUrl(`/uploads/${file.filename}`),
      imageFilename: file.filename,
      prompt: analysis.prompt,
      promptModel: analysis.model || '',
    });
    return pose.populate([
      { path: 'clothCategoryId', select: 'name slug tryOnRole' },
      { path: 'clothCategoryIds', select: 'name slug tryOnRole' },
    ]);
  } catch (error) {
    await upload.deleteUploadedImage(file.filename);
    throw error;
  }
};

const list = async ({
  clothCategoryId, category, targetGender, selectionMode, page = 1, limit = 24, includeInactive = 'false',
} = {}) => {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 24));
  const andConditions = [];
  if (clothCategoryId && clothCategoryId !== 'ALL') {
    andConditions.push({ $or: [{ clothCategoryId }, { clothCategoryIds: clothCategoryId }] });
  } else if (category && category !== 'ALL') {
    andConditions.push({ category: String(category).toUpperCase() });
  }
  if (targetGender && targetGender !== 'ALL') {
    const g = String(targetGender).toUpperCase();
    if (g === 'UNSET') {
      andConditions.push({ $or: [{ targetGender: { $exists: false } }, { targetGender: null }, { targetGender: '' }] });
    } else if (['MALE', 'FEMALE', 'UNISEX'].includes(g)) {
      andConditions.push({ targetGender: g });
    }
  }
  if (selectionMode && ['auto', 'fixed'].includes(String(selectionMode).toLowerCase())) {
    andConditions.push({ selectionMode: String(selectionMode).toLowerCase() });
  }
  if (includeInactive !== 'true') andConditions.push({ isActive: true });
  const filter = andConditions.length > 1 ? { $and: andConditions } : (andConditions[0] || {});

  const [items, total] = await Promise.all([
    Pose.find(filter)
      .populate('clothCategoryId', 'name slug tryOnRole')
      .populate('clothCategoryIds', 'name slug tryOnRole')
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit),
    Pose.countDocuments(filter),
  ]);
  return { items, pagination: { page: safePage, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) } };
};

const update = async (id, patch = {}) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid pose ID');
  const allowed = {};
  for (const field of ['name', 'prompt', 'isActive']) {
    if (patch[field] !== undefined) allowed[field] = patch[field];
  }
  if (patch.targetGender !== undefined) {
    const gender = String(patch.targetGender).toUpperCase();
    if (!['MALE', 'FEMALE', 'UNISEX'].includes(gender)) throw new ApiError(400, 'targetGender must be MALE, FEMALE, or UNISEX');
    allowed.targetGender = gender;
  }
  if (patch.framingType !== undefined && Pose.FRAMING_TYPES.includes(patch.framingType)) {
    allowed.framingType = patch.framingType;
  }
  if (patch.postureType !== undefined && Pose.POSTURE_TYPES.includes(patch.postureType)) {
    allowed.postureType = patch.postureType;
  }
  if (patch.requiredProp !== undefined) allowed.requiredProp = String(patch.requiredProp || 'none').trim();
  if (patch.occasionTags !== undefined) allowed.occasionTags = parseOccasionTagsInput(patch.occasionTags);
  if (patch.selectionMode !== undefined) {
    if (!Pose.SELECTION_MODES.includes(patch.selectionMode)) throw new ApiError(400, 'selectionMode must be auto or fixed');
    allowed.selectionMode = patch.selectionMode;
  }
  if (patch.priority !== undefined) allowed.priority = Number(patch.priority) || 0;

  const hasMultiCategoryPatch = patch.clothCategoryIds !== undefined;
  const hasPrimaryCategoryPatch = patch.clothCategoryId !== undefined;
  if (hasMultiCategoryPatch || hasPrimaryCategoryPatch) {
    const existing = await Pose.findById(id).select('clothCategoryId clothCategoryIds').lean();
    if (!existing) throw new ApiError(404, 'Pose not found');
    const targetPrimary = hasPrimaryCategoryPatch ? patch.clothCategoryId : existing.clothCategoryId;
    const categoryIds = hasMultiCategoryPatch
      ? parseCategoryIdsInput(
          targetPrimary && Array.isArray(patch.clothCategoryIds) && patch.clothCategoryIds.map(String).includes(String(targetPrimary))
            ? targetPrimary
            : null,
          patch.clothCategoryIds
        )
      : parseCategoryIdsInput(targetPrimary, existing.clothCategoryIds);
    if (!categoryIds.length || categoryIds.some((cid) => !mongoose.isValidObjectId(cid))) {
      throw new ApiError(400, 'Invalid cloth category ID');
    }
    const categories = await ClothCategory.find({ _id: { $in: categoryIds }, isActive: true }).select('_id');
    if (categories.length !== categoryIds.length) throw new ApiError(404, 'One or more active cloth categories were not found');
    allowed.clothCategoryIds = categoryIds.map((cid) => new mongoose.Types.ObjectId(cid));
    allowed.clothCategoryId = hasPrimaryCategoryPatch && categoryIds.includes(String(patch.clothCategoryId))
      ? new mongoose.Types.ObjectId(patch.clothCategoryId)
      : allowed.clothCategoryIds[0];
  }
  if (typeof allowed.name === 'string') allowed.name = allowed.name.trim();
  if (typeof allowed.prompt === 'string') allowed.prompt = allowed.prompt.trim();
  if (allowed.name !== undefined && !allowed.name) throw new ApiError(400, 'Pose name is required');
  if (allowed.prompt !== undefined && !allowed.prompt) throw new ApiError(400, 'Pose prompt is required');
  const updateDoc = { $set: allowed };
  if (hasMultiCategoryPatch || hasPrimaryCategoryPatch) updateDoc.$unset = { category: 1 };
  const pose = await Pose.findByIdAndUpdate(id, updateDoc, { new: true, runValidators: true })
    .populate('clothCategoryId', 'name slug tryOnRole')
    .populate('clothCategoryIds', 'name slug tryOnRole');
  if (!pose) throw new ApiError(404, 'Pose not found');
  return pose;
};

const remove = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid pose ID');
  const pose = await Pose.findByIdAndUpdate(id, { $set: { isActive: false } }, { new: true });
  if (!pose) throw new ApiError(404, 'Pose not found');
  return pose;
};

const getRecentUserPoseIds = async (userId, limit = 15) => {
  if (!userId || !mongoose.isValidObjectId(userId)) return [];
  const [looks, suggestions] = await Promise.all([
    AiLook.find({ userId, isDeleted: { $ne: true }, poseId: { $ne: null } })
      .sort({ createdAt: -1 })
      .limit(limit)
      .select('poseId createdAt')
      .lean(),
    AiSuggestion.find({ userId, isDeleted: { $ne: true }, poseId: { $ne: null } })
      .sort({ createdAt: -1 })
      .limit(limit)
      .select('poseId createdAt')
      .lean(),
  ]);
  return [...looks, ...suggestions]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, limit)
    .map((entry) => String(entry.poseId));
};

const getCoverage = async () => {
  const [categories, allPoseRecords] = await Promise.all([
    ClothCategory.find({ isActive: true }).sort({ sortOrder: 1, name: 1 }).lean(),
    Pose.find({}).select('name targetGender clothCategoryId clothCategoryIds framingType postureType selectionMode isActive imageFilename').lean(),
  ]);
  const poses = allPoseRecords.filter((pose) => pose.isActive !== false).map(attachPoseGeometry);
  const countsByCatId = new Map();
  for (const cat of categories) {
    countsByCatId.set(String(cat._id), {
      _id: cat._id,
      name: cat.name,
      slug: cat.slug,
      tryOnRole: cat.tryOnRole,
      total: 0,
      male: 0,
      female: 0,
      unisex: 0,
      unsetGender: 0,
      fixedCount: 0,
      geometryFamilyCount: 0,
      nearDuplicateGroupCount: 0,
      unknownGeometryCount: 0,
      poseIds: [],
      geometryFamilies: new Set(),
    });
  }
  for (const pose of poses) {
    const g = String(pose.targetGender || '').toUpperCase();
    for (const cid of getPoseCategoryIds(pose)) {
      const row = countsByCatId.get(String(cid));
      if (!row) continue;
      row.total += 1;
      row.poseIds.push(String(pose._id));
      if (pose.geometryFamilyId) row.geometryFamilies.add(pose.geometryFamilyId);
      else row.unknownGeometryCount += 1;
      if (g === 'MALE') row.male += 1;
      else if (g === 'FEMALE') row.female += 1;
      else if (g === 'UNISEX') row.unisex += 1;
      else row.unsetGender += 1;
      if (pose.selectionMode === 'fixed') row.fixedCount += 1;
    }
  }
  const categoryCoverage = [...countsByCatId.values()].map((row) => {
    const groupCounts = new Map();
    for (const pose of poses) {
      if (!row.poseIds.includes(String(pose._id)) || !pose.geometryFamilyId) continue;
      groupCounts.set(pose.geometryFamilyId, (groupCounts.get(pose.geometryFamilyId) || 0) + 1);
    }
    return {
      ...row,
      poseIds: undefined,
      geometryFamilies: undefined,
      geometryFamilyCount: row.geometryFamilies.size,
      nearDuplicateGroupCount: [...groupCounts.values()].filter((count) => count > 1).length,
    };
  });
  const familyCounts = new Map();
  for (const pose of poses) {
    if (pose.geometryFamilyId) familyCounts.set(pose.geometryFamilyId, (familyCounts.get(pose.geometryFamilyId) || 0) + 1);
  }
  const compatiblePoseIds = new Set(poses
    .filter((pose) => getPoseCategoryIds(pose).length && inferUnambiguousGender(pose).value)
    .map((pose) => String(pose._id)));
  const uniqueGeometryFamilies = familyCounts.size;
  return {
    totalPoseRecords: allPoseRecords.length,
    totalActivePoses: poses.length,
    compatiblePoseIds: compatiblePoseIds.size,
    uniqueGeometryFamilies,
    nearDuplicatePoseGroups: [...familyCounts.values()].filter((count) => count > 1).length,
    unknownOrLowConfidenceGeometryRecords: poses.filter((pose) => !pose.geometryFamilyId).length,
    uncoveredCategories: categoryCoverage.filter((c) => c.total === 0).map((c) => c.name),
    lowDiversityCategories: categoryCoverage.filter((c) => c.total > 0 && c.geometryFamilyCount < 3).map((c) => c.name),
    categoryCoverage,
  };
};

const getBackfillPreview = async () => {
  const poses = await Pose.find({})
    .populate('clothCategoryId', 'name slug tryOnRole')
    .sort({ createdAt: 1 })
    .lean();
  let genderAlreadyExplicit = 0;
  let genderProposedMale = 0;
  let genderProposedFemale = 0;
  let genderProposedUnisex = 0;
  let genderAmbiguous = 0;
  let clothCategoryIdsToSync = 0;

  const items = poses.map((pose) => {
    const genderCheck = inferUnambiguousGender(pose);
    const meta = inferPoseMetadata(pose);
    const existingMultiIds = Array.isArray(pose.clothCategoryIds) ? pose.clothCategoryIds.map(String) : [];
    const proposedClothCategoryIds = existingMultiIds.length
      ? existingMultiIds
      : (pose.clothCategoryId?._id ? [String(pose.clothCategoryId._id)] : []);
    if (!existingMultiIds.length && proposedClothCategoryIds.length) clothCategoryIdsToSync += 1;

    if (genderCheck.reason === 'explicit') genderAlreadyExplicit += 1;
    else if (genderCheck.value === 'MALE') genderProposedMale += 1;
    else if (genderCheck.value === 'FEMALE') genderProposedFemale += 1;
    else if (genderCheck.value === 'UNISEX') genderProposedUnisex += 1;
    else genderAmbiguous += 1;

    return {
      poseId: pose._id,
      name: pose.name,
      currentCategory: pose.clothCategoryId?.name || pose.category || null,
      currentTargetGender: pose.targetGender || null,
      proposedTargetGender: genderCheck.value,
      genderReason: genderCheck.reason,
      proposedClothCategoryIds,
      proposedMetadata: meta,
    };
  });

  return {
    dryRun: true,
    summary: {
      totalPoses: poses.length,
      genderAlreadyExplicit,
      genderProposedMale,
      genderProposedFemale,
      genderProposedUnisex,
      genderAmbiguous,
      clothCategoryIdsToSync,
    },
    items,
  };
};

const chooseForOutfit = async ({
  userId = null,
  clothCategoryIds = [],
  garments = [],
  legacyCategory,
  targetGender = '',
  occasion = '',
  needsFullBody,
  hasBag,
  hasDrape,
  allowSeated = false,
  existingPoseId = null,
} = {}) => {
  const normalizedIds = [...new Set((clothCategoryIds || []).filter(Boolean).map(String))];
  const [allCategories, rawPoses, recentUserPoseIds] = await Promise.all([
    ClothCategory.find({ isActive: true }).select('_id name slug tryOnRole').lean(),
    Pose.find({ isActive: true }).lean(),
    getRecentUserPoseIds(userId, 15),
  ]);
  const allPoses = rawPoses.map(attachPoseGeometry);

  const categoriesById = new Map(allCategories.map((c) => [String(c._id), c]));
  let primaryCategoryIds = normalizedIds.filter((id) => categoriesById.has(id));
  if (!primaryCategoryIds.length && legacyCategory) {
    primaryCategoryIds = allCategories
      .filter((c) => String(c.tryOnRole || '').toUpperCase() === String(legacyCategory).toUpperCase())
      .map((c) => String(c._id));
  }

  const primaryCategorySlugs = primaryCategoryIds
    .map((id) => String(categoriesById.get(id)?.slug || '').toLowerCase())
    .filter(Boolean);
  const garmentText = (garments || [])
    .map((g) => [g.name, g.category, g.subCategory, g.type].filter(Boolean).join(' '))
    .join(' ')
    .toLowerCase();

  const isDrapeSensitive = primaryCategorySlugs.some((slug) => DRAPE_SENSITIVE_SLUGS.has(slug))
    || /\b(saree|sari|lehenga)\b/i.test(garmentText);
  const resolvedNeedsFullBody = needsFullBody !== undefined
    ? Boolean(needsFullBody)
    : (garments || []).some((g) => ['LOWER_WEAR', 'FULL_BODY', 'ONE_PIECE'].includes(String(g.category || '').toUpperCase()));
  const hasOuterwear = (garments || []).some((g) => String(g.category || '').toUpperCase() === 'OUTERWEAR')
    || /\b(blazer|jacket|coat|suit)\b/i.test(garmentText);

  const pools = buildCandidatePools({
    allPoses,
    primaryCategoryIds,
    primaryCategorySlugs,
    categoriesById,
    targetGender,
    needsFullBody: resolvedNeedsFullBody,
    isDrapeSensitive,
    hasBag: Boolean(hasBag),
    hasDrape: Boolean(hasDrape || /\b(dupatta|pallu|stole|shawl)\b/i.test(garmentText)),
    hasOuterwear,
    occasion,
    allowSeated: Boolean(allowSeated),
    minExpandedThreshold: 3,
  });

  const semanticValidationIds = new Set([
    ...pools.combinedCandidates.map((pose) => String(pose._id)),
    ...recentUserPoseIds,
  ]);
  const semanticPoseById = new Map();
  await Promise.all([...semanticValidationIds].map(async (poseId) => {
    const candidate = allPoses.find((pose) => String(pose._id) === poseId);
    if (!candidate) return;
    const profile = poseSemanticProfiles.profiles[poseId];
    const currentImageSha256 = profile ? await getPoseImageSha256(candidate.imageFilename) : null;
    semanticPoseById.set(poseId, attachPoseSemantics(candidate, profile, currentImageSha256));
  }));
  const enrichPool = (poses) => poses.map((pose) => semanticPoseById.get(String(pose._id)) || attachPoseSemantics(pose, null, null));
  const combinedCandidates = enrichPool(pools.combinedCandidates);
  const primaryCandidates = enrichPool(pools.primaryCandidates);
  const recentUserSemanticStyles = recentUserPoseIds
    .slice(0, 5)
    .map((poseId) => semanticPoseById.get(String(poseId)))
    .filter((pose) => pose?.semanticStyleVerified)
    .map((pose) => pose.semanticStyleId);

  const { pose, meta } = selectDeterministicHybridPose({
    primaryCandidates,
    combinedCandidates,
    recentUserPoseIds,
    recentUserSemanticStyles,
    existingPoseId,
  });
  if (!pose) return null;

  const updated = await Pose.findByIdAndUpdate(
    pose._id,
    { $set: { lastUsedAt: new Date() } },
    { new: true }
  );
  if (updated) {
    updated._selectionMeta = {
      ...meta,
      occasion: occasion || '',
      isDrapeSensitive,
      needsFullBody: resolvedNeedsFullBody,
    };
  }
  return updated;
};

const chooseForCategory = async (category, targetGender, options = {}) =>
  chooseForOutfit({ legacyCategory: category, targetGender, ...options });

const chooseForClothCategory = async (clothCategoryId, legacyCategory, targetGender, options = {}) =>
  chooseForOutfit({
    clothCategoryIds: clothCategoryId ? [clothCategoryId] : [],
    legacyCategory,
    targetGender,
    ...options,
  });

const chooseForClothCategories = async (clothCategoryIds = [], legacyCategory, targetGender, options = {}) =>
  chooseForOutfit({ clothCategoryIds, legacyCategory, targetGender, ...options });

module.exports = {
  create,
  list,
  update,
  remove,
  getCoverage,
  getBackfillPreview,
  getRecentUserPoseIds,
  withUserPoseSelectionLock,
  chooseForOutfit,
  chooseForCategory,
  chooseForClothCategory,
  chooseForClothCategories,
};
