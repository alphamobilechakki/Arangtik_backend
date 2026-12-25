const AiLook = require('./aiLook.model');
const AiSuggestion = require('../aiSuggestion/aiSuggestion.model');
const User = require('../auth/user.model');
const WardrobeItem = require('../wardrobe/wardrobeItem.model');
const Jewellery = require('../jewellery/item/jewellery.model');
const Event = require('../event/event.model');
const ApiError = require('../../utils/apiError');
const coinService = require('../subscription/coins/coin.service');
const { enqueueAiStylistJob } = require('../../queues/aiStylist/aiStylist.queue');
const poseService = require('../admin/pose/adminPose.service');
const clothCategoryService = require('../admin/clothCategory/clothCategory.service');

const TOP_CATEGORIES = ['UPPER_WEAR', 'FULL_BODY', 'OUTERWEAR', 'ONE_PIECE'];
const BOTTOM_CATEGORIES = ['LOWER_WEAR'];

const EVENT_TO_PYTHON_OCCASION = {
  WEDDING: 'ethnic',
  FESTIVAL: 'ethnic',
  PARTY: 'party',
  BIRTHDAY: 'party',
  DATE_NIGHT: 'party',
  FORMAL_MEETING: 'formal',
  CASUAL_OUTING: 'smart_casual',
  VACATION: 'smart_casual',
  SPORTS: 'smart_casual',
};

const mapEventToPythonOccasion = (eventTypeCode) =>
  EVENT_TO_PYTHON_OCCASION[String(eventTypeCode || '').trim().toUpperCase()] || 'smart_casual';

/**
 * Extract primary image URL from a WardrobeItem
 */
const getGarmentImageUrl = (item) => {
  if (!Array.isArray(item.images) || item.images.length === 0) return '';
  const primary = item.images.find((img) => img.isPrimary) || item.images[0];
  return primary?.url || '';
};

/**
 * Validate and resolve a WardrobeItem belonging to the user
 */
const resolveWardrobeGarment = async (itemId, userId, allowedCategories, label) => {
  const item = await WardrobeItem.findOne({ _id: itemId, userId });
  if (!item) {
    throw new ApiError(404, `${label} not found in your wardrobe`);
  }
  if (item.status !== 'ACTIVE') {
    throw new ApiError(400, `${label} is currently inactive or in laundry`);
  }
  if (item.processingStatus === 'PROCESSING') {
    throw new ApiError(400, `${label} is still being processed`);
  }
  if (allowedCategories.length && item.category && !allowedCategories.includes(item.category.toUpperCase())) {
    throw new ApiError(400, `${label} has invalid category (${item.category})`);
  }
  const imageUrl = getGarmentImageUrl(item);
  if (!imageUrl) {
    throw new ApiError(400, `${label} has no image available`);
  }
  return {
    imageUrl, name: item.name, category: item.category, subCategory: item.subCategory,
    type: item.type, clothCategoryId: item.clothCategoryId,
    clothCategoryMatchStatus: item.attributes?.get?.('clothCategoryMatchStatus')
      || item.attributes?.clothCategoryMatchStatus || '',
  };
};

const resolvePoseCategory = (garments) => {
  const text = garments.map((item) => [item.name, item.category, item.subCategory, item.type].filter(Boolean).join(' ')).join(' ').toLowerCase();
  if (/\b(saree|sari)\b/.test(text)) return 'SAREE';
  if (/\blehenga\b/.test(text)) return 'LEHENGA';
  if (/\b(kurta|kurti)\b/.test(text)) return 'KURTA';
  if (/\b(formal|office|business|blazer|suit)\b/.test(text)) return 'FORMAL';
  if (/\b(western|jeans?|gown|skirt|t-?shirt|dress)\b/.test(text)) return 'WESTERN';
  return 'NORMAL';
};

/**
 * Create an AiLook record and enqueue the Python Virtual Try-On job
 */
const generateLook = async (userId, payload) => {
  const {
    topWearId, bottomWearId, jewelleryIds = [], eventId, maxCombinations = 1,
    photographyStyle, posePreference, quality, customPrompt, seed, idempotencyKey,
  } = payload;

  // 1. Resolve user avatar, event & garments first (read-only validations)
  const user = await User.findById(userId).select('avatar gender referenceFace.imagePath');
  const avatarUrl = user?.avatar || user?.referenceFace?.imagePath || '';
  if (!avatarUrl) {
    throw new ApiError(400, 'Please upload or set a profile avatar first');
  }

  let pythonOccasion = 'smart_casual';
  if (eventId) {
    const event = await Event.findOne({ _id: eventId, userId }).select('eventTypeCode');
    if (!event) {
      throw new ApiError(404, 'Selected event not found');
    }
    pythonOccasion = mapEventToPythonOccasion(event.eventTypeCode);
  }

  const garmentUrls = [];
  const selectedGarments = [];
  if (topWearId) {
    const garment = await resolveWardrobeGarment(topWearId, userId, TOP_CATEGORIES, 'Top Wear');
    selectedGarments.push(garment);
    garmentUrls.push(garment.imageUrl);
  }
  if (bottomWearId) {
    const garment = await resolveWardrobeGarment(bottomWearId, userId, BOTTOM_CATEGORIES, 'Bottom Wear');
    selectedGarments.push(garment);
    garmentUrls.push(garment.imageUrl);
  }

  if (jewelleryIds.length > 0) {
    const jewelleryItems = await Jewellery.find({ _id: { $in: jewelleryIds }, userId });
    if (jewelleryItems.length !== jewelleryIds.length) {
      throw new ApiError(404, 'One or more selected jewellery items were not found');
    }
    for (const jItem of jewelleryItems) {
      if (jItem.status === 'LEND' || jItem.status === 'CLEANING') {
        throw new ApiError(400, `Jewellery "${jItem.name || 'item'}" is currently ${jItem.status.toLowerCase()}`);
      }
      const jUrl = jItem.generatedImage?.url || jItem.sourceImage?.url || '';
      if (!jUrl) {
        throw new ApiError(400, `Jewellery "${jItem.name || 'item'}" has no image available`);
      }
      garmentUrls.push(jUrl);
    }
  }

  const poseCategory = resolvePoseCategory(selectedGarments);
  const poseCategoryIds = [];
  for (const garment of selectedGarments) {
    if (garment.clothCategoryId) {
      poseCategoryIds.push(garment.clothCategoryId);
      continue;
    }
    if (garment.clothCategoryMatchStatus === 'UNMATCHED') continue;
    const matched = await clothCategoryService.matchForGarment({
      name: garment.name,
      subCategory: garment.subCategory,
      category: garment.category,
      tags: garment.type ? [garment.type] : [],
    });
    if (matched?._id) poseCategoryIds.push(matched._id);
  }
  const needsFullBody = Boolean(
    bottomWearId || selectedGarments.some((g) => ['FULL_BODY', 'ONE_PIECE'].includes(String(g.category || '').toUpperCase()))
  );

  // 2. Serialize per-user lock across AI Stylist & AI Suggestion:
  //    check active locks, enforce idempotent retry pose reuse, select pose, and create PENDING record atomically.
  let selectedPose = null;
  let idempotentReturn = null;
  let createdAiLook = null;
  let aiLook;
  try {
    aiLook = await poseService.withUserPoseSelectionLock(userId, async ({ assertOwnership }) => {
    let existingFailedPoseId = null;
    if (idempotencyKey) {
      const prior = await AiLook.findOne({
        userId,
        idempotencyKey,
        isDeleted: { $ne: true },
      }).select('_id status poseId');
      if (prior) {
        if (['PENDING', 'PROCESSING', 'COMPLETED'].includes(prior.status)) {
          idempotentReturn = { lookId: prior._id, status: prior.status, poseId: prior.poseId || null, idempotent: true };
          return null;
        }
        if (prior.status === 'FAILED' && prior.poseId) {
          existingFailedPoseId = prior.poseId;
        }
      }
    }

    const [activeLook, activeSuggestion] = await Promise.all([
      AiLook.findOne({
        userId,
        isDeleted: { $ne: true },
        status: { $in: ['PENDING', 'PROCESSING'] },
      }).select('_id status'),
      AiSuggestion.findOne({
        userId,
        isDeleted: { $ne: true },
        status: { $in: ['PENDING', 'PROCESSING'] },
      }).select('_id status'),
    ]);

    if (activeLook || activeSuggestion) {
      throw new ApiError(409, 'Another AI look is already being generated. Please wait for it to finish.');
    }

    selectedPose = await poseService.chooseForOutfit({
      userId,
      clothCategoryIds: poseCategoryIds,
      garments: selectedGarments,
      legacyCategory: poseCategory,
      targetGender: user?.gender,
      occasion: pythonOccasion,
      needsFullBody,
      existingPoseId: existingFailedPoseId,
    });

    try {
      await assertOwnership();
      createdAiLook = await AiLook.create({
        userId,
        activeUserId: userId,
        eventId: eventId || null,
        topWearId: topWearId || null,
        bottomWearId: bottomWearId || null,
        poseId: selectedPose?._id || null,
        poseSelection: selectedPose?._selectionMeta || undefined,
        ...(idempotencyKey && !existingFailedPoseId ? { idempotencyKey } : {}),
        jewelleryIds,
        avatarUrl,
        status: 'PENDING',
      });
      return createdAiLook;
    } catch (err) {
      if (err.code === 11000) {
        throw new ApiError(409, 'An AI look is already being generated. Please wait for it to finish.');
      }
      throw err;
    }
    });
  } catch (err) {
    if (createdAiLook?._id) {
      await AiLook.deleteOne({ _id: createdAiLook._id, status: 'PENDING' }).catch(() => {});
    }
    throw err;
  }

  if (idempotentReturn) {
    return idempotentReturn;
  }

  let charge;
  let jobEnqueued = false;
  try {
    return await poseService.withUserPoseSelectionLock(userId, async ({ assertOwnership }) => {
      await assertOwnership();
      charge = await coinService.chargeAction(userId, {
        action: 'tryOnImage',
        referenceId: String(aiLook._id),
        metadata: { lookId: String(aiLook._id) },
      });
      await assertOwnership();

      const job = await enqueueAiStylistJob({
        lookId: aiLook._id.toString(),
        userId: userId.toString(),
        avatarUrl,
        garmentUrls,
        occasion: pythonOccasion,
        maxCombinations,
        photographyStyle: photographyStyle || payload.photography_style,
        posePreference: posePreference || payload.pose_preference,
        quality,
        customPrompt: customPrompt || payload.custom_prompt,
        poseUrl: selectedPose?.imageUrl || '',
        posePrompt: selectedPose?.prompt || '',
        seed,
      });
      jobEnqueued = true;
      await assertOwnership();
      await AiLook.findOneAndUpdate(
        { _id: aiLook._id, userId, status: 'PENDING', activeUserId: userId },
        { $set: { bullmqJobId: job.id ? String(job.id) : '' } }
      );
      return { lookId: aiLook._id, status: aiLook.status };
    });
  } catch (err) {
    if (jobEnqueued) throw err;
    if (charge?.debitedAmount) {
      await coinService.creditCoins(userId, {
        amount: charge.debitedAmount,
        reason: 'Refund: try-on job could not be queued',
        referenceId: String(aiLook._id),
        metadata: { action: 'tryOnImage', lookId: String(aiLook._id), refund: true },
        idempotencyKey: `ai-stylist-refund:${aiLook._id}`,
      });
    }
    await AiLook.deleteOne({ _id: aiLook._id, status: 'PENDING' });
    throw err;
  }
};

/**
 * List user's non-deleted AI looks (paginated)
 */
const getSavedLooks = async (userId, query = {}) => {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(query.limit, 10) || 20));
  const skip = (page - 1) * limit;

  const filter = { userId, isDeleted: { $ne: true } };
  if (query.status) {
    filter.status = query.status.toUpperCase();
  }

  // Return the saved pose reference so app clients can show what was used for this look.
  const [looks, total] = await Promise.all([
    AiLook.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('topWearId', 'name category images')
      .populate('bottomWearId', 'name category images')
      .populate('jewelleryIds', 'name type sourceImage generatedImage')
      .populate('eventId', 'title eventDate eventTypeCode')
      .populate({
        path: 'poseId', select: 'name imageUrl targetGender clothCategoryId',
        populate: { path: 'clothCategoryId', select: 'name slug' },
      }),
    AiLook.countDocuments(filter),
  ]);

  return {
    looks,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

/**
 * Get a single AI look by ID (used for detail view & status polling)
 */
const getLookById = async (userId, lookId) => {
  const look = await AiLook.findOne({ _id: lookId, userId, isDeleted: { $ne: true } })
    .populate('topWearId', 'name category images')
    .populate('bottomWearId', 'name category images')
    .populate('jewelleryIds', 'name type sourceImage generatedImage')
    .populate('eventId', 'title eventDate eventTypeCode')
    .populate({
      path: 'poseId', select: 'name imageUrl targetGender clothCategoryId',
      populate: { path: 'clothCategoryId', select: 'name slug' },
    });

  if (!look) {
    throw new ApiError(404, 'AI look not found');
  }
  return look;
};

/**
 * Soft delete an AI look
 */
const softDeleteLook = async (userId, lookId) => {
  const look = await AiLook.findOneAndUpdate(
    { _id: lookId, userId, isDeleted: { $ne: true } },
    { $set: { isDeleted: true, deletedAt: new Date() } },
    { new: true }
  );

  if (!look) {
    throw new ApiError(404, 'AI look not found');
  }
  return null;
};

module.exports = {
  mapEventToPythonOccasion,
  resolvePoseCategory,
  generateLook,
  getSavedLooks,
  getLookById,
  softDeleteLook,
};
