const AiSuggestion = require('./aiSuggestion.model');
const AiLook = require('../aiStylist/aiLook.model');
const { mapEventToPythonOccasion, resolvePoseCategory } = require('../aiStylist/aiStylist.service');
const User = require('../auth/user.model');
const Wardrobe = require('../wardrobe/wardrobe.model');
const WardrobeItem = require('../wardrobe/wardrobeItem.model');
const Jewellery = require('../jewellery/item/jewellery.model');
const ApiError = require('../../utils/apiError');
const coinService = require('../subscription/coins/coin.service');
const redisConfig = require('../../config/redis.config');
const { enqueueAiSuggestionJob } = require('../../queues/aiSuggestion/aiSuggestion.queue');
const poseService = require('../admin/pose/adminPose.service');
const clothCategoryService = require('../admin/clothCategory/clothCategory.service');
const {
  classifyGarmentSlot,
  getPrimaryImageUrl,
  buildCombinationKey,
  generateSuggestedCombinations,
} = require('./aiSuggestion.prompt');

const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const SUGGESTION_POPULATE = [
  { path: 'wardrobeId', select: 'name type' },
  { path: 'topWearId', select: 'name category subCategory color images' },
  { path: 'bottomWearId', select: 'name category subCategory color images' },
  { path: 'outerwearId', select: 'name category subCategory color images' },
  { path: 'jewelleryIds', select: 'name type color sourceImage generatedImage' },
  { path: 'combinations.topWearId', select: 'name category subCategory color images' },
  { path: 'combinations.bottomWearId', select: 'name category subCategory color images' },
  { path: 'combinations.outerwearId', select: 'name category subCategory color images' },
  { path: 'combinations.jewelleryIds', select: 'name type color sourceImage generatedImage' },
];

const getJewelleryImageUrl = (jItem) =>
  jItem?.generatedImage?.url || jItem?.sourceImage?.url || '';

const resolveProfileAvatar = async (userId) => {
  const user = await User.findById(userId).select('avatar referenceFace.imagePath gender');
  if (!user) {
    throw new ApiError(404, 'User not found');
  }
  const avatarUrl = user.avatar || user.referenceFace?.imagePath || '';
  if (!avatarUrl) {
    throw new ApiError(400, 'Please upload or set a profile avatar first');
  }
  return { avatarUrl, userGender: user.gender || 'UNSPECIFIED' };
};

const resolveTargetWardrobe = async (userId, wardrobeId) => {
  if (wardrobeId) {
    const wardrobe = await Wardrobe.findOne({
      _id: wardrobeId,
      userId,
      isDeleted: { $ne: true },
      isActive: true,
    }).select('_id name type');
    if (!wardrobe) {
      throw new ApiError(404, 'Selected wardrobe not found');
    }
    return wardrobe;
  }

  const defaultWardrobe =
    (await Wardrobe.findOne({ userId, isDefault: true, isDeleted: { $ne: true }, isActive: true }).select(
      '_id name type'
    )) ||
    (await Wardrobe.findOne({ userId, isDeleted: { $ne: true }, isActive: true })
      .sort({ createdAt: 1 })
      .select('_id name type'));

  if (!defaultWardrobe) {
    throw new ApiError(404, 'No active wardrobe found. Please create a wardrobe first.');
  }
  return defaultWardrobe;
};

const fetchWardrobeAndJewellery = async (userId, wardrobeId) => {
  const [items, jewelleryItems] = await Promise.all([
    WardrobeItem.find({
      userId,
      wardrobeId,
      status: 'ACTIVE',
      processingStatus: 'COMPLETED',
    }),
    Jewellery.find({
      userId,
      status: { $nin: ['LEND', 'CLEANING'] },
    }).populate('jewelleryCategory', 'name'),
  ]);

  const usableJewellery = jewelleryItems.filter((j) => Boolean(getJewelleryImageUrl(j)));
  return { items, jewelleryItems: usableJewellery };
};

const buildSlotAlternatives = (items, jewelleryItems) => {
  const alternatives = {
    UPPER_WEAR: [],
    LOWER_WEAR: [],
    ONE_PIECE: [],
    OUTERWEAR: [],
    JEWELLERY: [],
  };

  for (const item of items) {
    const slot = classifyGarmentSlot(item);
    const imageUrl = getPrimaryImageUrl(item);
    if (!imageUrl || !alternatives[slot]) continue;
    alternatives[slot].push({
      _id: item._id,
      name: item.name,
      category: item.category,
      subCategory: item.subCategory || '',
      color: item.color || '',
      imageUrl,
    });
  }

  for (const jItem of jewelleryItems) {
    const imageUrl = getJewelleryImageUrl(jItem);
    if (!imageUrl) continue;
    alternatives.JEWELLERY.push({
      _id: jItem._id,
      name: jItem.name || 'Jewellery',
      type: jItem.type,
      category: jItem.jewelleryCategory?.name || 'Accessory',
      color: jItem.color || '',
      imageUrl,
    });
  }

  return alternatives;
};

const populateSuggestionById = (id) => AiSuggestion.findById(id).populate(SUGGESTION_POPULATE);

/**
 * Step 1: Analyze wardrobe + jewellery metadata with Gemini and save SUGGESTED combinations
 */
const suggestCombinations = async (userId, payload = {}) => {
  const { wardrobeId, eventType = '', season = '', timeOfDay = '', customPrompt = '' } = payload;

  const [{ avatarUrl, userGender }, wardrobe] = await Promise.all([
    resolveProfileAvatar(userId),
    resolveTargetWardrobe(userId, wardrobeId),
  ]);

  const { items, jewelleryItems } = await fetchWardrobeAndJewellery(userId, wardrobe._id);
  if (items.length === 0) {
    throw new ApiError(400, 'Your selected wardrobe has no active items');
  }

  const charge = await coinService.chargeAction(userId, { action: 'suggestion' });
  let combinations;
  try {
    combinations = await generateSuggestedCombinations({
      items,
      jewelleryItems,
      eventType: String(eventType || '').trim().toUpperCase(),
      season: String(season || '').trim().toUpperCase(),
      timeOfDay: String(timeOfDay || '').trim().toUpperCase(),
      customPrompt: String(customPrompt || '').trim(),
      userGender,
    });
  } catch (err) {
    if (charge.debitedAmount) await coinService.creditCoins(userId, { amount: charge.debitedAmount, reason: 'Refund: suggestion generation failed', metadata: { action: 'suggestion', refund: true } });
    throw err;
  }

  if (combinations.length === 0) {
    if (charge.debitedAmount) await coinService.creditCoins(userId, { amount: charge.debitedAmount, reason: 'Refund: no suggestion was generated', metadata: { action: 'suggestion', refund: true } });
    throw new ApiError(
      400,
      'Could not form a complete outfit from this wardrobe. Please add at least a Top & Bottom or a One-Piece item.'
    );
  }

  const primary = combinations[0];
  let suggestion;
  try {
    suggestion = await AiSuggestion.create({
    userId,
    wardrobeId: wardrobe._id,
    eventType: String(eventType || '').trim().toUpperCase(),
    season: String(season || '').trim().toUpperCase(),
    timeOfDay: String(timeOfDay || '').trim().toUpperCase(),
    customPrompt: String(customPrompt || '').trim(),
    avatarUrl,
    combinations,
    selectedCombinationIndex: 0,
    topWearId: primary.topWearId,
    bottomWearId: primary.bottomWearId,
    outerwearId: primary.outerwearId,
    jewelleryIds: primary.jewelleryIds || [],
    suggestionTitle: primary.title,
    styleNotes: primary.styleNotes,
    matchScore: primary.matchScore,
    status: 'SUGGESTED',
    expiresAt: new Date(Date.now() + DRAFT_TTL_MS),
    });
  } catch (err) {
    if (charge.debitedAmount) {
      await coinService.creditCoins(userId, {
        amount: charge.debitedAmount,
        reason: 'Refund: suggestion could not be saved',
        metadata: { action: 'suggestion', refund: true },
      });
    }
    throw err;
  }

  const populated = await populateSuggestionById(suggestion._id);
  const alternatives = buildSlotAlternatives(items, jewelleryItems);

  return { suggestion: populated, alternatives };
};

/**
 * Step 1b: 1-tap refresh/shuffle combinations without repeating prior ones
 */
const refreshCombinations = async (userId, suggestionId) => {
  const suggestion = await AiSuggestion.findOne({
    _id: suggestionId,
    userId,
    isDeleted: { $ne: true },
  });
  if (!suggestion) {
    throw new ApiError(404, 'AI suggestion not found');
  }
  if (!['SUGGESTED', 'FAILED'].includes(suggestion.status)) {
    throw new ApiError(409, 'Cannot refresh combinations while look generation is active or completed');
  }

  const [{ userGender }, { items, jewelleryItems }] = await Promise.all([
    resolveProfileAvatar(userId),
    fetchWardrobeAndJewellery(userId, suggestion.wardrobeId),
  ]);

  const excludeCombinationKeys = (suggestion.combinations || []).map(buildCombinationKey);

  const charge = await coinService.chargeAction(userId, { action: 'suggestion', referenceId: String(suggestion._id), metadata: { refresh: true } });
  let combinations;
  try {
    combinations = await generateSuggestedCombinations({
      items,
      jewelleryItems,
      eventType: suggestion.eventType,
      season: suggestion.season,
      timeOfDay: suggestion.timeOfDay,
      customPrompt: suggestion.customPrompt,
      userGender,
      excludeCombinationKeys,
    });
  } catch (err) {
    if (charge.debitedAmount) await coinService.creditCoins(userId, { amount: charge.debitedAmount, reason: 'Refund: suggestion refresh failed', referenceId: String(suggestion._id), metadata: { action: 'suggestion', refresh: true, refund: true } });
    throw err;
  }

  // If wardrobe is small and all combos were excluded, allow fresh generation without exclusions
  if (combinations.length === 0) {
    try {
      combinations = await generateSuggestedCombinations({
      items,
      jewelleryItems,
      eventType: suggestion.eventType,
      season: suggestion.season,
      timeOfDay: suggestion.timeOfDay,
      customPrompt: suggestion.customPrompt,
      userGender,
      });
    } catch (err) {
      if (charge.debitedAmount) await coinService.creditCoins(userId, { amount: charge.debitedAmount, reason: 'Refund: suggestion refresh failed', referenceId: String(suggestion._id), metadata: { action: 'suggestion', refresh: true, refund: true } });
      throw err;
    }
  }

  if (combinations.length === 0) {
    if (charge.debitedAmount) await coinService.creditCoins(userId, { amount: charge.debitedAmount, reason: 'Refund: no refreshed suggestion was generated', referenceId: String(suggestion._id), metadata: { action: 'suggestion', refresh: true, refund: true } });
    throw new ApiError(400, 'No valid outfit combinations could be generated from this wardrobe');
  }

  const primary = combinations[0];
  suggestion.combinations = combinations;
  suggestion.selectedCombinationIndex = 0;
  suggestion.topWearId = primary.topWearId;
  suggestion.bottomWearId = primary.bottomWearId;
  suggestion.outerwearId = primary.outerwearId;
  suggestion.jewelleryIds = primary.jewelleryIds || [];
  suggestion.suggestionTitle = primary.title;
  suggestion.styleNotes = primary.styleNotes;
  suggestion.matchScore = primary.matchScore;
  suggestion.status = 'SUGGESTED';
  suggestion.errorMessage = '';
  suggestion.expiresAt = new Date(Date.now() + DRAFT_TTL_MS);
  try {
    await suggestion.save();
  } catch (err) {
    if (charge.debitedAmount) {
      await coinService.creditCoins(userId, {
        amount: charge.debitedAmount,
        reason: 'Refund: suggestion refresh could not be saved',
        referenceId: String(suggestion._id),
        metadata: { action: 'suggestion', refresh: true, refund: true },
      });
    }
    throw err;
  }

  const populated = await populateSuggestionById(suggestion._id);
  const alternatives = buildSlotAlternatives(items, jewelleryItems);

  return { suggestion: populated, alternatives };
};

/**
 * Fetch slot-grouped replacement candidates for an existing suggestion
 */
const getAlternatives = async (userId, suggestionId, slotFilter = '') => {
  const suggestion = await AiSuggestion.findOne({
    _id: suggestionId,
    userId,
    isDeleted: { $ne: true },
  }).select('wardrobeId');
  if (!suggestion) {
    throw new ApiError(404, 'AI suggestion not found');
  }

  const { items, jewelleryItems } = await fetchWardrobeAndJewellery(userId, suggestion.wardrobeId);
  const alternatives = buildSlotAlternatives(items, jewelleryItems);

  const normalizedSlot = String(slotFilter || '').trim().toUpperCase();
  if (normalizedSlot && alternatives[normalizedSlot]) {
    return { [normalizedSlot]: alternatives[normalizedSlot] };
  }
  return alternatives;
};

/**
 * Validate and apply combinationIndex + optional item replacement overrides
 */
const resolveUpdatedSelection = async (userId, suggestion, overrides = {}) => {
  let selectedIndex = suggestion.selectedCombinationIndex || 0;
  let topWearId = suggestion.topWearId;
  let bottomWearId = suggestion.bottomWearId;
  let outerwearId = suggestion.outerwearId;
  let jewelleryIds = suggestion.jewelleryIds || [];
  let suggestionTitle = suggestion.suggestionTitle || '';
  let styleNotes = suggestion.styleNotes || '';
  let matchScore = suggestion.matchScore || 85;

  if (overrides.combinationIndex !== undefined) {
    const idx = Number(overrides.combinationIndex);
    if (!suggestion.combinations || !suggestion.combinations[idx]) {
      throw new ApiError(400, 'Selected combinationIndex does not exist');
    }
    const combo = suggestion.combinations[idx];
    selectedIndex = idx;
    topWearId = combo.topWearId;
    bottomWearId = combo.bottomWearId;
    outerwearId = combo.outerwearId;
    jewelleryIds = combo.jewelleryIds || [];
    suggestionTitle = combo.title || suggestionTitle;
    styleNotes = combo.styleNotes || styleNotes;
    matchScore = combo.matchScore || matchScore;
  }

  if (overrides.topWearId !== undefined) topWearId = overrides.topWearId || null;
  if (overrides.bottomWearId !== undefined) bottomWearId = overrides.bottomWearId || null;
  if (overrides.outerwearId !== undefined) outerwearId = overrides.outerwearId || null;
  if (overrides.jewelleryIds !== undefined) jewelleryIds = overrides.jewelleryIds;

  if (!topWearId && !bottomWearId) {
    throw new ApiError(400, 'Outfit must include at least a Top Wear or One-Piece garment');
  }

  const garmentIdsToValidate = [topWearId, bottomWearId, outerwearId].filter(Boolean);
  const garments = await WardrobeItem.find({
    _id: { $in: garmentIdsToValidate },
    userId,
    status: 'ACTIVE',
    processingStatus: 'COMPLETED',
  });
  const garmentMap = new Map(garments.map((g) => [g._id.toString(), g]));

  const garmentUrls = [];

  if (topWearId) {
    const top = garmentMap.get(String(topWearId));
    if (!top) throw new ApiError(404, 'Selected Top Wear was not found or is inactive');
    const slot = classifyGarmentSlot(top);
    if (!['UPPER_WEAR', 'ONE_PIECE'].includes(slot)) {
      throw new ApiError(400, `Top Wear has invalid category (${top.category})`);
    }
    const url = getPrimaryImageUrl(top);
    if (!url) throw new ApiError(400, 'Selected Top Wear has no image available');
    garmentUrls.push(url);
  }

  if (bottomWearId) {
    const bottom = garmentMap.get(String(bottomWearId));
    if (!bottom) throw new ApiError(404, 'Selected Bottom Wear was not found or is inactive');
    if (classifyGarmentSlot(bottom) !== 'LOWER_WEAR') {
      throw new ApiError(400, `Bottom Wear has invalid category (${bottom.category})`);
    }
    const url = getPrimaryImageUrl(bottom);
    if (!url) throw new ApiError(400, 'Selected Bottom Wear has no image available');
    garmentUrls.push(url);
  }

  if (outerwearId) {
    const outer = garmentMap.get(String(outerwearId));
    if (!outer) throw new ApiError(404, 'Selected Outerwear was not found or is inactive');
    if (classifyGarmentSlot(outer) !== 'OUTERWEAR') {
      throw new ApiError(400, `Outerwear has invalid category (${outer.category})`);
    }
    const url = getPrimaryImageUrl(outer);
    if (!url) throw new ApiError(400, 'Selected Outerwear has no image available');
    garmentUrls.push(url);
  }

  if (Array.isArray(jewelleryIds) && jewelleryIds.length > 0) {
    const jItems = await Jewellery.find({ _id: { $in: jewelleryIds }, userId });
    if (jItems.length !== jewelleryIds.length) {
      throw new ApiError(404, 'One or more selected jewellery items were not found');
    }
    for (const jItem of jItems) {
      if (jItem.status === 'LEND' || jItem.status === 'CLEANING') {
        throw new ApiError(400, `Jewellery "${jItem.name || 'item'}" is currently ${jItem.status.toLowerCase()}`);
      }
      const jUrl = getJewelleryImageUrl(jItem);
      if (!jUrl) {
        throw new ApiError(400, `Jewellery "${jItem.name || 'item'}" has no image available`);
      }
      garmentUrls.push(jUrl);
    }
  }

  return {
    selectionFields: {
      selectedCombinationIndex: selectedIndex,
      topWearId,
      bottomWearId,
      outerwearId,
      jewelleryIds,
      suggestionTitle,
      styleNotes,
      matchScore,
    },
    garmentUrls,
    garments,
  };
};

/**
 * Step 2a: Save user's combination pick or item replacements prior to generation
 */
const updateSelection = async (userId, suggestionId, payload = {}) => {
  const suggestion = await AiSuggestion.findOne({
    _id: suggestionId,
    userId,
    isDeleted: { $ne: true },
  });
  if (!suggestion) {
    throw new ApiError(404, 'AI suggestion not found');
  }
  if (!['SUGGESTED', 'FAILED'].includes(suggestion.status)) {
    throw new ApiError(409, 'Cannot modify items after generation has started');
  }

  const { selectionFields } = await resolveUpdatedSelection(userId, suggestion, payload);
  Object.assign(suggestion, selectionFields);
  await suggestion.save();

  return populateSuggestionById(suggestion._id);
};

/**
 * Step 2b: Enqueue BullMQ virtual try-on job for the selected/replaced outfit
 */
const generateSuggestionLook = async (userId, suggestionId, payload = {}) => {
  if (!redisConfig.isRedisAvailable()) {
    throw new ApiError(503, 'Image generation queue is temporarily unavailable. Please try again shortly.');
  }

  const incomingKey = payload?.idempotencyKey ? String(payload.idempotencyKey).trim() : '';
  let previousStatusForCleanup = null;
  let generationAttemptForCleanup = null;

  let lockResult;
  try {
    lockResult = await poseService.withUserPoseSelectionLock(userId, async ({ assertOwnership }) => {
    const existing = await AiSuggestion.findOne({
      _id: suggestionId,
      userId,
      isDeleted: { $ne: true },
    });
    if (!existing) {
      throw new ApiError(404, 'AI suggestion not found');
    }
    if (incomingKey && existing.idempotencyKey === incomingKey && ['PENDING', 'PROCESSING', 'COMPLETED'].includes(existing.status)) {
      return {
        idempotentReturn: {
          suggestionId: existing._id,
          status: existing.status,
          poseId: existing.poseId || null,
          idempotent: true,
        },
      };
    }

    // Cross-queue concurrency guard across both AiLook and AiSuggestion
    const [activeLook, activeSuggestion] = await Promise.all([
      AiLook.findOne({
        userId,
        isDeleted: { $ne: true },
        status: { $in: ['PENDING', 'PROCESSING'] },
      }).select('_id'),
      AiSuggestion.findOne({
        userId,
        _id: { $ne: suggestionId },
        isDeleted: { $ne: true },
        status: { $in: ['PENDING', 'PROCESSING'] },
      }).select('_id'),
    ]);

    if (activeLook || activeSuggestion) {
      throw new ApiError(409, 'Another AI look is already being generated. Please wait for it to finish.');
    }

    if (!['SUGGESTED', 'FAILED'].includes(existing.status)) {
      throw new ApiError(409, `Suggestion is already ${existing.status.toLowerCase()}`);
    }
    previousStatusForCleanup = existing.status;
    generationAttemptForCleanup = (existing.generationAttempt || 0) + 1;

    const { avatarUrl, userGender } = await resolveProfileAvatar(userId);
    const { selectionFields, garmentUrls, garments } = await resolveUpdatedSelection(userId, existing, payload);
    const previousStatus = existing.status;

    const occasion = mapEventToPythonOccasion(existing.eventType);
    const poseCategoryIds = [];
    for (const garment of garments) {
      if (garment.clothCategoryId) {
        poseCategoryIds.push(garment.clothCategoryId);
        continue;
      }
      const matchStatus = garment.attributes?.get?.('clothCategoryMatchStatus')
        || garment.attributes?.clothCategoryMatchStatus || '';
      if (matchStatus === 'UNMATCHED') continue;
      const matched = await clothCategoryService.matchForGarment({
        name: garment.name,
        subCategory: garment.subCategory,
        category: garment.category,
        tags: garment.type ? [garment.type] : [],
      });
      if (matched?._id) poseCategoryIds.push(matched._id);
    }
    const sameOutfitAsRetry = existing.status === 'FAILED'
      && String(existing.topWearId || '') === String(selectionFields.topWearId || '')
      && String(existing.bottomWearId || '') === String(selectionFields.bottomWearId || '')
      && String(existing.outerwearId || '') === String(selectionFields.outerwearId || '');
    const needsFullBody = Boolean(
      selectionFields.bottomWearId
      || garments.some((g) => ['FULL_BODY', 'ONE_PIECE'].includes(String(g.category || '').toUpperCase()))
    );
    const selectedPose = await poseService.chooseForOutfit({
      userId,
      clothCategoryIds: poseCategoryIds,
      garments,
      legacyCategory: resolvePoseCategory(garments),
      targetGender: userGender,
      occasion,
      needsFullBody,
      existingPoseId: sameOutfitAsRetry ? existing.poseId : null,
    });

    // Atomic state transition prevents double-tap race conditions and removes draft TTL
    await assertOwnership();
    const locked = await AiSuggestion.findOneAndUpdate(
      {
        _id: suggestionId,
        userId,
        isDeleted: { $ne: true },
        status: { $in: ['SUGGESTED', 'FAILED'] },
      },
      {
        $set: {
          ...selectionFields,
          avatarUrl,
          poseId: selectedPose?._id || null,
          poseSelection: selectedPose?._selectionMeta || undefined,
          ...(incomingKey ? { idempotencyKey: incomingKey } : {}),
          status: 'PENDING',
          errorMessage: '',
        },
        $inc: { generationAttempt: 1 },
        $unset: { expiresAt: '' },
      },
      { new: true }
    );

    if (!locked) {
      throw new ApiError(409, 'Suggestion is already being processed');
    }
    await assertOwnership();

      return { locked, previousStatus, garmentUrls, occasion, selectedPose, generationAttempt: generationAttemptForCleanup };
    });
  } catch (err) {
    if (generationAttemptForCleanup !== null && previousStatusForCleanup) {
      await AiSuggestion.findOneAndUpdate(
        { _id: suggestionId, userId, status: 'PENDING', generationAttempt: generationAttemptForCleanup },
        { $set: { status: previousStatusForCleanup } }
      ).catch(() => {});
    }
    throw err;
  }

  if (lockResult.idempotentReturn) {
    return lockResult.idempotentReturn;
  }

  const { locked, previousStatus, garmentUrls, occasion, selectedPose, generationAttempt } = lockResult;

  let charge;
  let jobEnqueued = false;
  try {
    return await poseService.withUserPoseSelectionLock(userId, async ({ assertOwnership }) => {
      await assertOwnership();
      charge = await coinService.chargeAction(userId, {
        action: 'tryOnImage',
        referenceId: String(locked._id),
        metadata: { suggestionId: String(locked._id), generationAttempt },
      });
      await assertOwnership();

      const job = await enqueueAiSuggestionJob({
        suggestionId: locked._id.toString(),
        generationAttempt,
        userId: userId.toString(),
        avatarUrl: locked.avatarUrl,
        garmentUrls,
        occasion,
        maxCombinations: 1,
        poseUrl: selectedPose?.imageUrl || '',
        posePrompt: selectedPose?.prompt || '',
      });
      jobEnqueued = true;
      await assertOwnership();
      await AiSuggestion.findOneAndUpdate(
        { _id: locked._id, userId, status: 'PENDING' },
        { $set: { bullmqJobId: job.id ? String(job.id) : '' } }
      );
      return { suggestionId: locked._id, status: locked.status };
    });
  } catch (err) {
    if (jobEnqueued) throw err;
    if (charge?.debitedAmount) {
      await coinService.creditCoins(userId, {
        amount: charge.debitedAmount,
        reason: 'Refund: try-on job could not be queued',
        referenceId: String(locked._id),
        metadata: { action: 'tryOnImage', suggestionId: String(locked._id), refund: true },
        idempotencyKey: `ai-suggestion-refund:${locked._id}:${generationAttempt}`,
      });
    }
    await AiSuggestion.findByIdAndUpdate(locked._id, {
      $set: { status: charge ? 'FAILED' : previousStatus, errorMessage: charge ? (err.message || 'Failed to enqueue try-on job') : '' },
    });
    if (err instanceof ApiError) throw err;
    if (Number.isInteger(err?.statusCode)) throw new ApiError(err.statusCode, err.message || 'Unable to generate the AI look');
    throw new ApiError(503, 'Failed to enqueue image generation job. Please try again.');
  }
};

/**
 * Mark suggested/generated outfit as worn and increment WardrobeItem wearCount
 */
const markAsWorn = async (userId, suggestionId) => {
  const suggestion = await AiSuggestion.findOne({
    _id: suggestionId,
    userId,
    isDeleted: { $ne: true },
  });
  if (!suggestion) {
    throw new ApiError(404, 'AI suggestion not found');
  }

  const itemIds = [suggestion.topWearId, suggestion.bottomWearId, suggestion.outerwearId].filter(Boolean);
  const now = new Date();

  if (itemIds.length > 0) {
    await WardrobeItem.updateMany(
      { _id: { $in: itemIds }, userId },
      { $inc: { wearCount: 1 }, $set: { lastWornAt: now } }
    );
  }

  suggestion.wornAt = now;
  await suggestion.save();

  return populateSuggestionById(suggestion._id);
};

/**
 * Toggle favorite flag on a suggestion
 */
const toggleFavorite = async (userId, suggestionId) => {
  const suggestion = await AiSuggestion.findOne({
    _id: suggestionId,
    userId,
    isDeleted: { $ne: true },
  });
  if (!suggestion) {
    throw new ApiError(404, 'AI suggestion not found');
  }

  suggestion.isFavorite = !suggestion.isFavorite;
  await suggestion.save();

  return { _id: suggestion._id, isFavorite: suggestion.isFavorite };
};

const getSuggestions = async (userId, query = {}) => {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(query.limit, 10) || 20));
  const skip = (page - 1) * limit;

  const filter = { userId, isDeleted: { $ne: true } };
  if (query.status) {
    filter.status = String(query.status).toUpperCase();
  }
  if (query.isFavorite === 'true') {
    filter.isFavorite = true;
  }

  const [suggestions, total] = await Promise.all([
    AiSuggestion.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate(SUGGESTION_POPULATE),
    AiSuggestion.countDocuments(filter),
  ]);

  return {
    suggestions,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

const getSuggestionById = async (userId, suggestionId) => {
  const suggestion = await AiSuggestion.findOne({
    _id: suggestionId,
    userId,
    isDeleted: { $ne: true },
  }).populate(SUGGESTION_POPULATE);

  if (!suggestion) {
    throw new ApiError(404, 'AI suggestion not found');
  }
  return suggestion;
};

const softDeleteSuggestion = async (userId, suggestionId) => {
  const deleted = await AiSuggestion.findOneAndUpdate(
    { _id: suggestionId, userId, isDeleted: { $ne: true } },
    { $set: { isDeleted: true, deletedAt: new Date() } },
    { new: true }
  );
  if (!deleted) {
    throw new ApiError(404, 'AI suggestion not found');
  }
  return null;
};

module.exports = {
  suggestCombinations,
  refreshCombinations,
  getAlternatives,
  updateSelection,
  generateSuggestionLook,
  markAsWorn,
  toggleFavorite,
  getSuggestions,
  getSuggestionById,
  softDeleteSuggestion,
};
