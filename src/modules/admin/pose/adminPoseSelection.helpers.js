const crypto = require('crypto');

const DRAPE_SENSITIVE_SLUGS = new Set(['saree', 'lehenga']);

const EXPANSION_MAP = {
  shirt: ['formal-outfit', 'trousers', 'western-outfit', 'jeans', 'blazer', 'normal-outfit'],
  trousers: ['shirt', 'formal-outfit', 'western-outfit', 'jeans', 'blazer', 'normal-outfit'],
  't-shirt': ['jeans', 'shorts', 'western-outfit', 'shirt', 'trousers', 'hoodie', 'normal-outfit'],
  jeans: ['t-shirt', 'shirt', 'western-outfit', 'jacket', 'hoodie', 'sweater', 'trousers', 'normal-outfit'],
  shorts: ['t-shirt', 'western-outfit', 'jeans', 'normal-outfit'],
  hoodie: ['jeans', 't-shirt', 'western-outfit', 'jacket', 'normal-outfit'],
  sweater: ['jeans', 'trousers', 'western-outfit', 'shirt', 'coat', 'normal-outfit'],
  jacket: ['jeans', 'trousers', 'western-outfit', 'shirt', 't-shirt', 'normal-outfit'],
  coat: ['formal-outfit', 'trousers', 'blazer', 'western-outfit', 'normal-outfit'],
  blazer: ['formal-outfit', 'shirt', 'trousers', 'coat', 'western-outfit', 'normal-outfit'],
  'formal-outfit': ['shirt', 'trousers', 'blazer', 'coat', 'western-outfit', 'normal-outfit'],
  'western-outfit': ['shirt', 't-shirt', 'jeans', 'trousers', 'top', 'dress', 'normal-outfit'],
  'normal-outfit': ['western-outfit', 'jeans', 'trousers', 'shirt', 't-shirt'],
  kurta: ['formal-outfit', 'trousers', 'shirt', 'blouse', 'top', 'normal-outfit'],
  blouse: ['saree', 'lehenga', 'kurta', 'top', 'normal-outfit'],
  top: ['western-outfit', 'trousers', 'jeans', 'skirt', 'shirt', 'normal-outfit'],
  skirt: ['top', 'blouse', 'dress', 'western-outfit', 'normal-outfit'],
  dress: ['western-outfit', 'skirt', 'normal-outfit'],
  saree: ['saree', 'lehenga'],
  lehenga: ['lehenga', 'saree'],
};

const getPoseCategoryIds = (pose) => {
  const ids = [];
  if (Array.isArray(pose.clothCategoryIds)) {
    for (const cid of pose.clothCategoryIds) {
      if (cid) ids.push(String(typeof cid === 'object' && cid._id ? cid._id : cid));
    }
  }
  if (pose.clothCategoryId) {
    const primary = String(typeof pose.clothCategoryId === 'object' && pose.clothCategoryId._id ? pose.clothCategoryId._id : pose.clothCategoryId);
    if (!ids.includes(primary)) ids.unshift(primary);
  }
  return [...new Set(ids)];
};

const inferUnambiguousGender = (pose) => {
  if (pose.targetGender && ['MALE', 'FEMALE', 'UNISEX'].includes(String(pose.targetGender).toUpperCase())) {
    return { value: String(pose.targetGender).toUpperCase(), reason: 'explicit' };
  }
  const name = String(pose.name || '').trim();
  if (/^(?:men|male)\b/i.test(name) || /\b(?:his watch|male mannequin)\b/i.test(name)) {
    return { value: 'MALE', reason: 'unambiguous_name_prefix' };
  }
  if (/^(?:women|female)\b/i.test(name) || /\b(?:saree|lehenga|female mannequin)\b/i.test(name)) {
    return { value: 'FEMALE', reason: 'unambiguous_name_or_garment' };
  }
  if (/\bunisex\b/i.test(name)) {
    return { value: 'UNISEX', reason: 'unambiguous_unisex_label' };
  }
  return { value: null, reason: 'ambiguous_requires_admin_review' };
};

const inferPoseMetadata = (pose) => {
  const name = String(pose.name || '').toLowerCase();
  const prompt = String(pose.prompt || '').toLowerCase();
  const combined = `${name} ${prompt}`;

  let postureType = pose.postureType && pose.postureType !== 'unknown' ? pose.postureType : 'standing';
  if (postureType === 'standing' || !pose.postureType || pose.postureType === 'unknown') {
    if (/\b(?:seated|sitting|armchair|chair|wooden stool|on the ground|low platform)\b/i.test(combined)) {
      postureType = 'seated';
    } else if (/\bwalking\b/i.test(prompt)) {
      postureType = 'walking';
    } else if (/\bleaning\b/i.test(combined)) {
      postureType = 'leaning';
    } else {
      postureType = 'standing';
    }
  }

  let requiredProp = pose.requiredProp && pose.requiredProp !== 'none' ? pose.requiredProp : 'none';
  if (requiredProp === 'none') {
    if (/\b(?:briefcase|holding a bag)\b/i.test(combined)) requiredProp = 'bag';
    else if (/\b(?:garment draped|pallu|holding .* saree)\b/i.test(combined)) requiredProp = 'drape';
    else if (/\b(?:armchair|chair)\b/i.test(combined)) requiredProp = 'chair';
    else if (/\bwooden stool\b/i.test(combined)) requiredProp = 'stool';
    else if (/\bpedestal|cube|low platform\b/i.test(combined)) requiredProp = 'pedestal';
  }

  let framingType = pose.framingType && pose.framingType !== 'unknown' ? pose.framingType : 'unknown';
  if (framingType === 'unknown') {
    const explicitlyCroppedUpper = /\bfrom (?:the )?waist up\b|\bcapture the upper body\b/i.test(prompt)
      && !/\bfrom head to shoes\b|\bfrom head to toe\b|\bfull length\b|\bshoes\b|\bpants\b/i.test(prompt);
    const hasFullSignals = /\bfrom head to shoes\b|\bfrom head to toe\b|\bfull-?length\b|\bentire figure\b|\bcomplete outfit\b|\blower half of the body\b/i.test(combined)
      || (/\btrousers are fully visible\b/i.test(prompt) && /\bstanding pose\b/i.test(name));
    if (postureType === 'seated' || explicitlyCroppedUpper) {
      framingType = 'upper_body';
    } else if (hasFullSignals) {
      framingType = 'full_body';
    } else if (/\bmid-?thigh up\b/i.test(prompt)) {
      framingType = 'mid_thigh';
    } else {
      framingType = 'full_body';
    }
  }

  const requiresOuterwear = /\bjacket button\b|\bsuit front\b/i.test(prompt);

  return { framingType, postureType, requiredProp, requiresOuterwear };
};

const isPoseGenderCompatible = (pose, targetGender) => {
  const normalized = String(targetGender || '').toUpperCase();
  if (!['MALE', 'FEMALE'].includes(normalized)) return true;
  if (pose.targetGender) {
    return pose.targetGender === normalized || pose.targetGender === 'UNISEX';
  }
  const oppositePrefix = normalized === 'MALE' ? /^women\b/i : /^men\b/i;
  return !oppositePrefix.test(String(pose.name || '').trim());
};

const isPoseCompatibleWithOutfit = (pose, {
  targetGender,
  needsFullBody = true,
  isDrapeSensitive = false,
  hasBag = false,
  hasDrape = false,
  hasOuterwear = false,
  occasion = '',
  allowSeated = false,
} = {}) => {
  if (pose.isActive === false) return false;
  if (!isPoseGenderCompatible(pose, targetGender)) return false;

  const meta = inferPoseMetadata(pose);
  if (needsFullBody) {
    if (meta.framingType === 'upper_body' || meta.framingType === 'mid_thigh') return false;
    if (!allowSeated && meta.postureType === 'seated') return false;
  }
  if (meta.requiredProp === 'bag' && !hasBag) return false;
  if (meta.requiredProp === 'drape' && !hasDrape && !isDrapeSensitive) return false;
  if (meta.requiresOuterwear && !hasOuterwear && String(occasion || '').toLowerCase() !== 'formal') {
    return false;
  }
  return true;
};

const expandCompatibleCategorySlugs = (primarySlugs = [], { isDrapeSensitive = false } = {}) => {
  const expanded = new Set();
  for (const slug of primarySlugs) {
    const neighbors = EXPANSION_MAP[String(slug || '').toLowerCase()] || ['normal-outfit'];
    for (const n of neighbors) expanded.add(n);
  }
  if (!isDrapeSensitive) {
    expanded.add('normal-outfit');
  } else {
    // Never pull casual jeans/t-shirt/shorts poses into drape-sensitive saree/lehenga looks
    expanded.delete('jeans');
    expanded.delete('shorts');
    expanded.delete('hoodie');
    expanded.delete('t-shirt');
    expanded.delete('normal-outfit');
  }
  for (const slug of primarySlugs) expanded.delete(String(slug || '').toLowerCase());
  return [...expanded];
};

const buildCandidatePools = ({
  allPoses = [],
  primaryCategoryIds = [],
  primaryCategorySlugs = [],
  categoriesById = new Map(),
  targetGender = '',
  needsFullBody = true,
  isDrapeSensitive = false,
  hasBag = false,
  hasDrape = false,
  hasOuterwear = false,
  occasion = '',
  allowSeated = false,
  minExpandedThreshold = 3,
} = {}) => {
  const primaryIdSet = new Set((primaryCategoryIds || []).map(String));
  const compatOpts = { targetGender, needsFullBody, isDrapeSensitive, hasBag, hasDrape, hasOuterwear, occasion, allowSeated };

  const primaryCandidates = allPoses.filter((p) => {
    const pCats = getPoseCategoryIds(p);
    return pCats.some((id) => primaryIdSet.has(id)) && isPoseCompatibleWithOutfit(p, compatOpts);
  });

  let expandedCandidates = [];
  let expandedUsed = false;
  const resolvedSlugs = primaryCategorySlugs.length
    ? primaryCategorySlugs
    : [...primaryIdSet].map((id) => categoriesById.get(id)?.slug).filter(Boolean);

  if (primaryCandidates.length < minExpandedThreshold) {
    expandedUsed = true;
    const neighborSlugs = new Set(expandCompatibleCategorySlugs(resolvedSlugs, { isDrapeSensitive }));
    expandedCandidates = allPoses.filter((p) => {
      if (primaryCandidates.some((pc) => String(pc._id) === String(p._id))) return false;
      const pCats = getPoseCategoryIds(p);
      const belongsToNeighbor = pCats.some((id) => {
        const slug = String(categoriesById.get(id)?.slug || '').toLowerCase();
        return neighborSlugs.has(slug);
      });
      return belongsToNeighbor && isPoseCompatibleWithOutfit(p, compatOpts);
    });
  }

  let combined = [...primaryCandidates, ...expandedCandidates];
  if (!combined.length && !isDrapeSensitive) {
    // Conservative fallback to full-body Normal Outfit / gender-safe standing poses
    combined = allPoses.filter((p) => {
      const pCats = getPoseCategoryIds(p);
      const isNormal = pCats.some((id) => String(categoriesById.get(id)?.slug || '').toLowerCase() === 'normal-outfit')
        || String(p.category || '').toUpperCase() === 'NORMAL';
      return isNormal && isPoseCompatibleWithOutfit(p, compatOpts);
    });
  }
  if (!combined.length) {
    // Last-resort fallback preserving strict active + gender check
    combined = allPoses.filter((p) => p.isActive !== false && isPoseGenderCompatible(p, targetGender));
  }

  return {
    primaryCandidates,
    expandedCandidates,
    combinedCandidates: combined,
    expandedUsed,
  };
};

const VERIFIED_SEMANTIC_EVIDENCE = new Set(['image_confirmed', 'landmark_supported']);
const VERIFIED_SEMANTIC_CONFIDENCE = new Set(['high', 'medium']);

const hashPosePrompt = (prompt) => crypto.createHash('sha256').update(String(prompt || '').trim()).digest('hex');

const attachPoseSemantics = (pose, profile, currentImageSha256) => {
  const current = Boolean(
    profile
    && profile.profileVersion === 1
    && profile.poseId === String(pose._id)
    && profile.imageFilename === pose.imageFilename
    && profile.imageSha256
    && profile.imageSha256 === currentImageSha256
    && profile.promptSha256 === hashPosePrompt(pose.prompt)
  );
  if (!current) {
    return {
      ...pose,
      semanticProfileStatus: profile ? 'stale_or_unavailable' : 'missing',
      semanticProfileConfidence: 'unknown',
      semanticStyleId: null,
      semanticStyleVerified: false,
    };
  }

  const style = profile.primarySemanticStyle || {};
  const semanticStyleVerified = Boolean(
    style.value
    && VERIFIED_SEMANTIC_EVIDENCE.has(style.evidenceSource)
    && VERIFIED_SEMANTIC_CONFIDENCE.has(style.confidence)
  );
  return {
    ...pose,
    semanticProfileStatus: 'current',
    semanticProfileConfidence: style.confidence || 'unknown',
    semanticStyleId: semanticStyleVerified ? style.value : null,
    semanticStyleVerified,
    semanticProfile: profile,
  };
};

const selectDeterministicHybridPose = ({
  primaryCandidates = [],
  combinedCandidates = [],
  recentUserPoseIds = [],
  recentUserSemanticStyles = [],
  existingPoseId = null,
} = {}) => {
  const startMs = Date.now();
  const primaryIds = new Set(primaryCandidates.map((p) => String(p._id)));
  const knownGeometryFamilies = new Set(combinedCandidates
    .filter((p) => p.geometryStatus === 'measured' && p.geometryFamilyId)
    .map((p) => String(p.geometryFamilyId)));
  const familyByPoseId = new Map(combinedCandidates
    .filter((p) => p.geometryStatus === 'measured' && p.geometryFamilyId)
    .map((p) => [String(p._id), String(p.geometryFamilyId)]));
  const recentGeometryFamilies = new Set(recentUserPoseIds
    .map((id) => familyByPoseId.get(String(id)))
    .filter(Boolean));
  const recentSemanticStyles = [...new Set((recentUserSemanticStyles || []).filter((style) => typeof style === 'string' && style))];
  const recentSemanticSet = new Set(recentSemanticStyles);
  const knownSemanticStyles = new Set(combinedCandidates
    .filter((pose) => pose.semanticStyleVerified && pose.semanticStyleId)
    .map((pose) => pose.semanticStyleId));
  const familySizes = new Map();
  for (const pose of combinedCandidates) {
    if (pose.geometryStatus === 'measured' && pose.geometryFamilyId) {
      const family = String(pose.geometryFamilyId);
      familySizes.set(family, (familySizes.get(family) || 0) + 1);
    }
  }
  const geometryMeta = (pose, geometryDiversityApplied = false) => ({
    compatiblePoseIdCount: combinedCandidates.length,
    compatibleGeometryFamilyCount: knownGeometryFamilies.size,
    compatibleNearDuplicateGroupCount: [...familySizes.values()].filter((size) => size > 1).length,
    unknownGeometryCount: combinedCandidates.filter((p) => p.geometryStatus !== 'measured' || !p.geometryFamilyId).length,
    geometryFamilyId: pose?.geometryFamilyId || null,
    geometryConfidence: pose?.geometryConfidence ?? null,
    geometryDiversityApplied,
    geometryRepeat: Boolean(pose?.geometryFamilyId && recentGeometryFamilies.has(String(pose.geometryFamilyId))),
  });
  const semanticMeta = (pose, semanticDiversityApplied = false, fallbackReason = '') => ({
    semanticStyleId: pose?.semanticStyleVerified ? pose.semanticStyleId : null,
    semanticProfileConfidence: pose?.semanticProfileConfidence || 'unknown',
    compatibleSemanticStyleCount: knownSemanticStyles.size,
    recentlyUsedSemanticStyles: recentSemanticStyles.slice(0, 5),
    semanticRepeat: pose?.semanticStyleVerified ? recentSemanticSet.has(pose.semanticStyleId) : null,
    semanticDiversityApplied,
    fallbackReason,
  });

  // 1. Preserve pose on idempotent retry if still valid
  if (existingPoseId) {
    const match = combinedCandidates.find((p) => String(p._id) === String(existingPoseId));
    if (match) {
      return {
        pose: match,
        meta: {
          mode: 'idempotent_reuse',
          reason: 'Preserved existing pose assignment for idempotent retry.',
          primaryPoolSize: primaryCandidates.length,
          expandedPoolSize: combinedCandidates.length - primaryCandidates.length,
          candidatePoolSize: combinedCandidates.length,
          recentExcludedCount: 0,
          ...geometryMeta(match),
          ...semanticMeta(match),
          selectionMs: Date.now() - startMs,
        },
      };
    }
  }

  if (!combinedCandidates.length) {
    return {
      pose: null,
      meta: {
        mode: 'none',
        reason: 'No active gender-compatible pose available.',
        primaryPoolSize: 0,
        expandedPoolSize: 0,
        candidatePoolSize: 0,
        recentExcludedCount: 0,
        ...geometryMeta(null),
        ...semanticMeta(null, false, 'No compatible pose candidate was available.'),
        selectionMs: Date.now() - startMs,
      },
    };
  }

  // 2. Respect mandatory fixed pose in primary category first, then combined pool
  const fixedPrimary = primaryCandidates
    .filter((p) => p.selectionMode === 'fixed')
    .sort((a, b) => (b.priority || 0) - (a.priority || 0) || String(a._id).localeCompare(String(b._id)))[0];
  const fixedAny = fixedPrimary || combinedCandidates
    .filter((p) => p.selectionMode === 'fixed')
    .sort((a, b) => (b.priority || 0) - (a.priority || 0) || String(a._id).localeCompare(String(b._id)))[0];
  if (fixedAny) {
    return {
      pose: fixedAny,
      meta: {
        mode: 'admin_fixed',
        reason: 'Mandatory admin fixed pose selected.',
        primaryPoolSize: primaryCandidates.length,
        expandedPoolSize: Math.max(0, combinedCandidates.length - primaryCandidates.length),
        candidatePoolSize: combinedCandidates.length,
        recentExcludedCount: 0,
        ...geometryMeta(fixedAny),
        ...semanticMeta(fixedAny),
        selectionMs: Date.now() - startMs,
      },
    };
  }

  // 3. Single available pose safe fallback
  if (combinedCandidates.length === 1) {
    return {
      pose: combinedCandidates[0],
      meta: {
        mode: 'single_available',
        reason: 'Only one compatible pose exists; safely reused without exclusion collapse.',
        primaryPoolSize: primaryCandidates.length,
        expandedPoolSize: 0,
        candidatePoolSize: 1,
        recentExcludedCount: 0,
        ...geometryMeta(combinedCandidates[0]),
        ...semanticMeta(combinedCandidates[0], false, knownSemanticStyles.size ? 'Only one compatible pose was available.' : 'Only one compatible pose was available; no verified semantic style was available.'),
        selectionMs: Date.now() - startMs,
      },
    };
  }

  // 4. Prefer a verified semantic style not present in recent history.
  const freshSemanticCandidates = combinedCandidates.filter((pose) =>
    pose.semanticStyleVerified && pose.semanticStyleId && !recentSemanticSet.has(pose.semanticStyleId)
  );
  const semanticPool = recentSemanticStyles.length && freshSemanticCandidates.length
    ? freshSemanticCandidates
    : combinedCandidates;
  const semanticDiversityApplied = recentSemanticStyles.length > 0 && freshSemanticCandidates.length > 0;
  const semanticFallbackReason = !knownSemanticStyles.size
    ? 'No compatible pose has a current verified semantic profile.'
    : (recentSemanticStyles.length && !freshSemanticCandidates.length
      ? 'All compatible verified semantic styles were recently used; using geometry and LRU fallback.'
      : '');

  // 5. Then prefer a verified geometry family not present in recent history.
  const differentFamilyCandidates = semanticPool.filter((pose) =>
    pose.geometryStatus === 'measured' && pose.geometryFamilyId
    && !recentGeometryFamilies.has(String(pose.geometryFamilyId))
  );
  const geometryPool = recentGeometryFamilies.size && differentFamilyCandidates.length
    ? differentFamilyCandidates
    : semanticPool;
  const geometryDiversityApplied = differentFamilyCandidates.length > 0 && recentGeometryFamilies.size > 0;

  // 6. Cap recent exclusions strictly below pool size so immediately previous pose is NEVER repeated
  const normalizedRecent = recentUserPoseIds.map(String);
  const candidateIdSet = new Set(geometryPool.map((p) => String(p._id)));
  const relevantRecent = [];
  for (const id of normalizedRecent) {
    if (candidateIdSet.has(id) && !relevantRecent.includes(id)) relevantRecent.push(id);
  }
  const maxExclude = Math.min(relevantRecent.length, geometryPool.length - 1);
  const excludedSet = new Set(relevantRecent.slice(0, maxExclude));
  const filtered = geometryPool.filter((p) => !excludedSet.has(String(p._id)));
  const poolToScore = filtered.length ? filtered : geometryPool;

  // 7. Compute user-specific usage counts & most-recent index across all history
  const userUseCount = new Map();
  const userLastRank = new Map();
  normalizedRecent.forEach((id, idx) => {
    userUseCount.set(id, (userUseCount.get(id) || 0) + 1);
    if (!userLastRank.has(id)) userLastRank.set(id, idx); // lower index = more recent
  });

  // 8. Deterministic LRU + priority sort
  const scored = [...poolToScore].sort((a, b) => {
    const aid = String(a._id);
    const bid = String(b._id);
    // 1. Prefer never-used or least-used by this user
    const countDiff = (userUseCount.get(aid) || 0) - (userUseCount.get(bid) || 0);
    if (countDiff !== 0) return countDiff;
    // 2. If both were used earlier by this user, pick the older one (larger recent index = older)
    const aRank = userLastRank.has(aid) ? userLastRank.get(aid) : Number.MAX_SAFE_INTEGER;
    const bRank = userLastRank.has(bid) ? userLastRank.get(bid) : Number.MAX_SAFE_INTEGER;
    if (aRank !== bRank) return bRank - aRank;
    // 3. Global LRU tie-breaker (null lastUsedAt first, then oldest date)
    const aLast = a.lastUsedAt ? new Date(a.lastUsedAt).getTime() : 0;
    const bLast = b.lastUsedAt ? new Date(b.lastUsedAt).getTime() : 0;
    if (aLast !== bLast) return aLast - bLast;
    // 4. Primary category affinity before expanded category
    const aPrim = primaryIds.has(aid) ? 0 : 1;
    const bPrim = primaryIds.has(bid) ? 0 : 1;
    if (aPrim !== bPrim) return aPrim - bPrim;
    // 5. Higher admin priority, then deterministic ObjectId string order
    const prioDiff = (b.priority || 0) - (a.priority || 0);
    if (prioDiff !== 0) return prioDiff;
    return aid.localeCompare(bid);
  });

  const chosen = scored[0];
  const expandedCount = Math.max(0, combinedCandidates.length - primaryCandidates.length);
  return {
    pose: chosen,
    meta: {
      mode: expandedCount > 0 ? 'hybrid_expanded_lru' : 'hybrid_primary_lru',
      reason: excludedSet.size > 0
        ? `Excluded ${excludedSet.size} recent pose(s); picked LRU compatible candidate.`
        : 'Picked least-recently-used compatible candidate.',
      primaryPoolSize: primaryCandidates.length,
      expandedPoolSize: expandedCount,
      candidatePoolSize: combinedCandidates.length,
      recentExcludedCount: excludedSet.size,
      usedSavedPosePrompt: Boolean(chosen?.prompt),
      ...geometryMeta(chosen, geometryDiversityApplied),
      ...semanticMeta(chosen, semanticDiversityApplied, semanticFallbackReason),
      reason: semanticDiversityApplied && geometryDiversityApplied
        ? 'Chose a verified semantic style and a different compatible geometry family, then applied per-user history and least-recently-used ordering.'
        : (semanticDiversityApplied
          ? 'Chose a verified semantic style not recently used by this user, then applied geometry and least-recently-used ordering.'
          : (geometryDiversityApplied
            ? 'Chose a different compatible geometry family, then applied per-user history and least-recently-used ordering.'
            : (excludedSet.size > 0
          ? `Excluded ${excludedSet.size} recent pose(s); picked LRU compatible candidate.`
              : 'Picked least-recently-used compatible candidate.'))),
      selectionMs: Date.now() - startMs,
    },
  };
};

module.exports = {
  DRAPE_SENSITIVE_SLUGS,
  EXPANSION_MAP,
  getPoseCategoryIds,
  inferUnambiguousGender,
  inferPoseMetadata,
  isPoseGenderCompatible,
  isPoseCompatibleWithOutfit,
  expandCompatibleCategorySlugs,
  buildCandidatePools,
  hashPosePrompt,
  attachPoseSemantics,
  selectDeterministicHybridPose,
};
