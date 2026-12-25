const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

// Stub BullMQ base queue before importing queue modules so offline tests never open Redis sockets
const baseQueuePath = require.resolve('../src/queues/core/base.queue');
require.cache[baseQueuePath] = {
  id: baseQueuePath,
  filename: baseQueuePath,
  loaded: true,
  exports: {
    createQueue: () => ({
      add: async () => ({ id: 'mock-job-id' }),
      close: async () => {},
    }),
  },
};

const Pose = require('../src/modules/admin/pose/pose.model');
const ClothCategory = require('../src/modules/admin/clothCategory/clothCategory.model');
const AiLook = require('../src/modules/aiStylist/aiLook.model');
const AiSuggestion = require('../src/modules/aiSuggestion/aiSuggestion.model');
const WardrobeItem = require('../src/modules/wardrobe/wardrobeItem.model');
const User = require('../src/modules/auth/user.model');
const coinService = require('../src/modules/subscription/coins/coin.service');
const redisConfig = require('../src/config/redis.config');
const aiStylistQueue = require('../src/queues/aiStylist/aiStylist.queue');
const aiSuggestionQueue = require('../src/queues/aiSuggestion/aiSuggestion.queue');
// Clear service cache inside that test so queue stubs bind cleanly

const poseService = require('../src/modules/admin/pose/adminPose.service');
const clothCategoryService = require('../src/modules/admin/clothCategory/clothCategory.service');
const helpers = require('../src/modules/admin/pose/adminPoseSelection.helpers');

const makeId = (n) => new mongoose.Types.ObjectId(String(n).padStart(24, '0'));

const CAT_SHIRT = makeId(101);
const CAT_TSHIRT = makeId(102);
const CAT_TROUSERS = makeId(103);
const CAT_FORMAL = makeId(104);
const CAT_NORMAL = makeId(105);
const CAT_SAREE = makeId(106);
const CAT_LEHENGA = makeId(107);
const CAT_JEANS = makeId(108);

const SAMPLE_CATEGORIES = [
  { _id: CAT_SHIRT, name: 'Shirt', slug: 'shirt', tryOnRole: 'UPPER_WEAR', isActive: true },
  { _id: CAT_TSHIRT, name: 'T-shirt', slug: 't-shirt', tryOnRole: 'UPPER_WEAR', isActive: true },
  { _id: CAT_TROUSERS, name: 'Trousers', slug: 'trousers', tryOnRole: 'LOWER_WEAR', isActive: true },
  { _id: CAT_FORMAL, name: 'Formal Outfit', slug: 'formal-outfit', tryOnRole: 'FULL_BODY', isActive: true },
  { _id: CAT_NORMAL, name: 'Normal Outfit', slug: 'normal-outfit', tryOnRole: 'NORMAL', isActive: true },
  { _id: CAT_SAREE, name: 'Saree', slug: 'saree', tryOnRole: 'ONE_PIECE', isActive: true },
  { _id: CAT_LEHENGA, name: 'Lehenga', slug: 'lehenga', tryOnRole: 'ONE_PIECE', isActive: true },
  { _id: CAT_JEANS, name: 'Jeans', slug: 'jeans', tryOnRole: 'LOWER_WEAR', isActive: true },
];

const makePose = (idx, {
  name,
  targetGender,
  catId,
  catIds,
  prompt = 'Standing pose straight full length head to shoes with relaxed arms at sides.',
  isActive = true,
  selectionMode = 'auto',
  priority = 0,
  lastUsedAt = null,
} = {}) => ({
  _id: makeId(1000 + idx),
  name: name || `Pose ${idx}`,
  targetGender,
  clothCategoryId: catId,
  clothCategoryIds: catIds || [catId],
  prompt,
  isActive,
  selectionMode,
  priority,
  lastUsedAt,
  imageUrl: `https://api.arangtik.com/uploads/pose_${idx}.jpg`,
});

const SAMPLE_POSES = [
  makePose(1, { name: 'Men Smart Shirt Stance', targetGender: 'MALE', catId: CAT_SHIRT }),
  makePose(2, { name: 'Men Formal Classic Stand', targetGender: 'MALE', catId: CAT_FORMAL }),
  makePose(3, { name: 'Men Formal Relaxed Stand', targetGender: 'MALE', catId: CAT_FORMAL }),
  makePose(4, { name: 'Men Trousers Front Full Length', targetGender: 'MALE', catId: CAT_TROUSERS }),
  makePose(5, { name: 'Men Casual Stand Full Length', targetGender: 'MALE', catId: CAT_NORMAL }),
  makePose(6, { name: 'Men Cropped Waist-Up Tee', targetGender: 'MALE', catId: CAT_TSHIRT, prompt: 'Pose standing straight frame the shot from the waist up.' }),
  makePose(7, { name: 'Men Seated Armchair', targetGender: 'MALE', catId: CAT_FORMAL, prompt: 'Model seated comfortably in a leather armchair with crossed knees.' }),
  makePose(8, { name: 'Men Inactive Legacy Pose', targetGender: 'MALE', catId: CAT_SHIRT, isActive: false }),
  makePose(9, { name: 'Men Bag Prop Pose', targetGender: 'MALE', catId: CAT_FORMAL, prompt: 'Standing full length holding a bag in right hand.' }),
  makePose(10, { name: 'Women Saree Traditional Drape', targetGender: 'FEMALE', catId: CAT_SAREE, prompt: 'Full-length standing saree pose showing pallu drape head to toe.' }),
  makePose(11, { name: 'Women Saree Elegant Turn', targetGender: 'FEMALE', catId: CAT_SAREE, prompt: 'Full-length standing saree pose angled slightly showing pleats and border.' }),
  makePose(12, { name: 'Women Lehenga Twirl', targetGender: 'FEMALE', catId: CAT_LEHENGA, prompt: 'Full-length lehenga standing pose displaying flared skirt hem and dupatta.' }),
  makePose(13, { name: 'Women Jeans Casual Stand', targetGender: 'FEMALE', catId: CAT_JEANS, prompt: 'Full-length standing casual denim pose head to shoes.' }),
];

const patchServiceDb = ({ poses = SAMPLE_POSES, categories = SAMPLE_CATEGORIES, lookHistory = [], suggestionHistory = [] } = {}) => {
  const restores = [];
  const stub = (obj, method, impl) => {
    const orig = obj[method];
    obj[method] = impl;
    restores.push(() => { obj[method] = orig; });
  };
  const livePoses = poses.map((p) => ({ ...p }));
  const filterByUser = (arr, q) => {
    const uid = String(q?.userId || '');
    return arr.filter((x) => String(x.userId) === uid);
  };

  stub(ClothCategory, 'find', (filter) => ({
    select: () => ({
      sort: () => ({ lean: async () => categories.filter((c) => !filter?.isActive || c.isActive) }),
      lean: async () => categories.filter((c) => !filter?.isActive || c.isActive),
    }),
    sort: () => ({ lean: async () => categories.filter((c) => !filter?.isActive || c.isActive) }),
  }));
  stub(Pose, 'find', (filter = {}) => ({
    lean: async () => livePoses.filter((p) => (filter.isActive === undefined ? true : p.isActive === filter.isActive)),
    select: () => ({ lean: async () => livePoses.filter((p) => (filter.isActive === undefined ? true : p.isActive === filter.isActive)) }),
    populate: () => ({
      sort: () => ({ lean: async () => livePoses }),
      populate: () => ({
        sort: () => ({ skip: () => ({ limit: async () => livePoses }) }),
      }),
    }),
  }));
  stub(Pose, 'findByIdAndUpdate', async (id, update) => {
    const found = livePoses.find((p) => String(p._id) === String(id));
    if (!found) return null;
    Object.assign(found, update.$set || {});
    return { ...found };
  });
  stub(AiLook, 'find', (q) => ({
    sort: () => ({ limit: () => ({ select: () => ({ lean: async () => filterByUser(lookHistory, q) }) }) }),
  }));
  stub(AiSuggestion, 'find', (q) => ({
    sort: () => ({ limit: () => ({ select: () => ({ lean: async () => filterByUser(suggestionHistory, q) }) }) }),
  }));

  return {
    livePoses,
    lookHistory,
    suggestionHistory,
    restore: () => restores.reverse().forEach((fn) => fn()),
  };
};

test('Steps 1-8 (Scenarios 1, 4, 5, 10, 13, 15, 20): Five requests same male outfit rotate cleanly without cropped/seated/inactive/female/prop poses', async () => {
  const userId = makeId(5001);
  const env = patchServiceDb();
  try {
    const selectedIds = [];
    const seenReasons = [];
    const garments = [
      { name: 'Black Shirt', category: 'UPPER_WEAR', subCategory: 'Shirt', clothCategoryId: CAT_SHIRT },
      { name: 'Light Blue Pajama', category: 'LOWER_WEAR', subCategory: 'Pajama', clothCategoryMatchStatus: 'UNMATCHED' },
    ];
    for (let i = 0; i < 5; i++) {
      const chosen = await poseService.chooseForOutfit({
        userId,
        clothCategoryIds: [CAT_SHIRT],
        garments,
        legacyCategory: 'FORMAL',
        targetGender: 'MALE',
        occasion: 'smart_casual',
        needsFullBody: true,
      });
      assert.ok(chosen, `Request ${i + 1} should return a pose`);
      selectedIds.push(String(chosen._id));
      seenReasons.push(chosen._selectionMeta.mode);

      // Verify excluded unsafe poses were never chosen:
      assert.notEqual(String(chosen._id), String(makePose(6)._id), 'Cropped waist-up tee excluded for full-body outfit');
      assert.notEqual(String(chosen._id), String(makePose(7)._id), 'Seated armchair excluded for standing full-body outfit');
      assert.notEqual(String(chosen._id), String(makePose(8)._id), 'Inactive pose excluded');
      assert.notEqual(String(chosen._id), String(makePose(9)._id), 'Unselected bag prop excluded');
      assert.equal(chosen.targetGender, 'MALE', 'Female poses excluded for male user');

      // Record look in per-user history as generateLook does
      env.lookHistory.unshift({ userId, poseId: chosen._id, createdAt: new Date(Date.now() + i * 1000) });
    }
    // Primary shirt had 1 pose; expanded pool has Poses 1..5 = 5 valid poses -> 5 distinct poses!
    assert.equal(new Set(selectedIds).size, 5, 'Five requests should pick 5 distinct poses when 5 compatible poses exist');
    for (let i = 1; i < selectedIds.length; i++) {
      assert.notEqual(selectedIds[i], selectedIds[i - 1], 'Zero consecutive repeats allowed');
    }
    // Scenario 5: 6th request after all 5 used still rotates cleanly (least recently used!)
    const sixth = await poseService.chooseForOutfit({
      userId, clothCategoryIds: [CAT_SHIRT], garments, targetGender: 'MALE', needsFullBody: true,
    });
    assert.equal(String(sixth._id), selectedIds[0], 'After exhausting all 5, LRU wraps back to oldest pose, never immediate previous');
  } finally {
    env.restore();
  }
});

test('Scenario 2 & 3: Two-pose pool alternates strictly; Single-pose pool reuses safely', () => {
  const twoPool = [makePose(21, { targetGender: 'MALE', catId: CAT_SHIRT }), makePose(22, { targetGender: 'MALE', catId: CAT_SHIRT })];
  const recent = [];
  const picks = [];
  for (let i = 0; i < 4; i++) {
    const { pose } = helpers.selectDeterministicHybridPose({
      primaryCandidates: twoPool, combinedCandidates: twoPool, recentUserPoseIds: recent,
    });
    picks.push(String(pose._id));
    recent.unshift(String(pose._id));
  }
  assert.deepEqual(picks, [String(twoPool[0]._id), String(twoPool[1]._id), String(twoPool[0]._id), String(twoPool[1]._id)]);

  const onePool = [makePose(31, { targetGender: 'FEMALE', catId: CAT_SAREE })];
  const single = helpers.selectDeterministicHybridPose({
    primaryCandidates: onePool, combinedCandidates: onePool, recentUserPoseIds: [String(onePool[0]._id)],
  });
  assert.equal(String(single.pose._id), String(onePool[0]._id));
  assert.equal(single.meta.mode, 'single_available');
});

test('Phase 12: geometry family diversity follows compatibility, fixed and idempotent priorities', () => {
  const familyA = makePose(8801, { name: 'Family A pose', catId: CAT_SHIRT });
  familyA.geometryFamilyId = 'gf-a';
  familyA.geometryStatus = 'measured';
  familyA.geometryConfidence = 0.95;
  const familyACopy = makePose(8802, { name: 'Family A near duplicate', catId: CAT_SHIRT });
  familyACopy.geometryFamilyId = 'gf-a';
  familyACopy.geometryStatus = 'measured';
  const familyB = makePose(8803, { name: 'Family B pose', catId: CAT_SHIRT });
  familyB.geometryFamilyId = 'gf-b';
  familyB.geometryStatus = 'measured';
  const unknown = makePose(8804, { name: 'Unknown geometry pose', catId: CAT_SHIRT });
  unknown.geometryStatus = 'unknown';
  const candidates = [familyA, familyACopy, familyB, unknown];

  const diverse = helpers.selectDeterministicHybridPose({
    primaryCandidates: candidates,
    combinedCandidates: candidates,
    recentUserPoseIds: [String(familyA._id)],
  });
  assert.equal(String(diverse.pose._id), String(familyB._id));
  assert.equal(diverse.meta.geometryDiversityApplied, true);
  assert.equal(diverse.meta.geometryRepeat, false);
  assert.equal(diverse.meta.compatibleGeometryFamilyCount, 2, 'Unknown records are not counted as unique families');
  assert.equal(diverse.meta.compatibleNearDuplicateGroupCount, 1);
  assert.equal(diverse.meta.unknownGeometryCount, 1);

  const fixed = { ...familyACopy, selectionMode: 'fixed', priority: 10 };
  const fixedPick = helpers.selectDeterministicHybridPose({
    primaryCandidates: [familyA, fixed, familyB], combinedCandidates: [familyA, fixed, familyB],
    recentUserPoseIds: [String(familyA._id)],
  });
  assert.equal(String(fixedPick.pose._id), String(fixed._id), 'Mandatory admin fixed pose precedes geometry diversity');

  const retry = helpers.selectDeterministicHybridPose({
    primaryCandidates: candidates, combinedCandidates: candidates,
    recentUserPoseIds: [String(familyA._id)], existingPoseId: familyACopy._id,
  });
  assert.equal(String(retry.pose._id), String(familyACopy._id), 'Idempotent retry keeps its original pose');
});

test('Scenario 6, 7, 8, 9: Multi-user isolation, idempotent retry, admin fixed pose, and missing gender safety', async () => {
  const userA = makeId(6001);
  const userB = makeId(6002);
  const poses = [
    makePose(41, { name: 'Men Shirt Classic', targetGender: undefined, catId: CAT_SHIRT }),
    makePose(42, { name: 'Women Shirt Classic', targetGender: undefined, catId: CAT_SHIRT }),
    makePose(43, { name: 'Men Formal Mandatory', targetGender: 'MALE', catId: CAT_SHIRT, selectionMode: 'auto' }),
  ];
  const env = patchServiceDb({ poses });
  try {
    // Scenario 11: Missing gender metadata filters out opposite-prefix ('Women ...') for MALE
    const a1 = await poseService.chooseForOutfit({ userId: userA, clothCategoryIds: [CAT_SHIRT], targetGender: 'MALE', needsFullBody: true });
    assert.notEqual(a1.name, 'Women Shirt Classic');

    env.lookHistory.unshift({ userId: userA, poseId: a1._id, createdAt: new Date() });

    // Scenario 6: User B's recent exclusions are independent of User A's history
    const b1 = await poseService.chooseForOutfit({ userId: userB, clothCategoryIds: [CAT_SHIRT], targetGender: 'MALE', needsFullBody: true });
    assert.ok(b1 && [String(poses[0]._id), String(poses[2]._id)].includes(String(b1._id)));
    assert.equal(b1._selectionMeta.recentExcludedCount, 0, 'User B has independent empty pose history despite User A history');

    // Scenario 8: Idempotent retry preserves a1._id even if recently used by User A
    const retry = await poseService.chooseForOutfit({
      userId: userA, clothCategoryIds: [CAT_SHIRT], targetGender: 'MALE', needsFullBody: true, existingPoseId: a1._id,
    });
    assert.equal(String(retry._id), String(a1._id));
    assert.equal(retry._selectionMeta.mode, 'idempotent_reuse');

    // Scenario 9: Admin mandatory fixed overrides LRU
    env.livePoses[2].selectionMode = 'fixed';
    const fixed = await poseService.chooseForOutfit({ userId: userA, clothCategoryIds: [CAT_SHIRT], targetGender: 'MALE', needsFullBody: true });
    assert.equal(String(fixed._id), String(poses[2]._id));
    assert.equal(fixed._selectionMeta.mode, 'admin_fixed');

    // Scenario 7: Concurrent requests safely run without throwing or corrupting pool
    env.livePoses[2].selectionMode = 'auto';
    const [c1, c2] = await Promise.all([
      poseService.chooseForOutfit({ userId: userA, clothCategoryIds: [CAT_SHIRT], targetGender: 'MALE', needsFullBody: true }),
      poseService.chooseForOutfit({ userId: userA, clothCategoryIds: [CAT_SHIRT], targetGender: 'MALE', needsFullBody: true }),
    ]);
    assert.ok(c1?._id && c2?._id);
  } finally {
    env.restore();
  }
});

test('Scenario 14: Saree and Lehenga never expand into casual jeans/t-shirt/normal poses', () => {
  const categoriesById = new Map(SAMPLE_CATEGORIES.map((c) => [String(c._id), c]));
  const pools = helpers.buildCandidatePools({
    allPoses: SAMPLE_POSES,
    primaryCategoryIds: [String(CAT_SAREE)],
    primaryCategorySlugs: ['saree'],
    categoriesById,
    targetGender: 'FEMALE',
    needsFullBody: true,
    isDrapeSensitive: true,
    minExpandedThreshold: 3,
  });
  const ids = pools.combinedCandidates.map((p) => String(p._id));
  assert.ok(ids.includes(String(makePose(10)._id)));
  assert.ok(ids.includes(String(makePose(12)._id)), 'Lehenga pose is a valid traditional expansion for saree (<3 primary)');
  assert.ok(!ids.includes(String(makePose(13)._id)), 'Casual jeans pose must NEVER be pulled into saree outfit');
});

test('Scenario 12, 16, 18, 19, 20: AI Stylist preserves partial matches & AI Suggestion selects and forwards saved pose with zero OpenAI calls', async () => {
  const userId = makeId(7001);
  const topId = makeId(7101);
  const bottomId = makeId(7102);
  const sugId = makeId(7201);

  const env = patchServiceDb();
  const extraRestores = [];
  const stub = (obj, m, impl) => {
    const orig = obj[m];
    obj[m] = impl;
    extraRestores.push(() => { obj[m] = orig; });
  };

  let capturedStylistQueuePayload = null;
  let capturedSuggestionQueuePayload = null;
  let capturedLookCreate = null;
  let capturedSuggestionUpdate = null;
  const store = new Map();
  const mockRedis = {
    status: 'ready',
    async set(key, token) {
      if (store.has(key)) return null;
      store.set(key, token);
      return 'OK';
    },
    async eval(script, _count, key, token) {
      if (store.get(key) !== token) return 0;
      if (script.includes('pexpire')) return 1;
      store.delete(key);
      return 1;
    },
  };

  try {
    stub(redisConfig, 'isRedisAvailable', () => true);
    stub(redisConfig, 'getRedisClient', () => mockRedis);
    stub(aiStylistQueue, 'enqueueAiStylistJob', async (payload) => {
      capturedStylistQueuePayload = payload;
      return { id: 'job-stylist-1' };
    });
    stub(aiSuggestionQueue, 'enqueueAiSuggestionJob', async (payload) => {
      capturedSuggestionQueuePayload = payload;
      return { id: 'job-sug-1' };
    });
    delete require.cache[require.resolve('../src/modules/aiStylist/aiStylist.service')];
    delete require.cache[require.resolve('../src/modules/aiSuggestion/aiSuggestion.service')];
    const aiStylistService = require('../src/modules/aiStylist/aiStylist.service');
    const aiSuggestionService = require('../src/modules/aiSuggestion/aiSuggestion.service');

    stub(User, 'findById', () => ({ select: async () => ({ _id: userId, gender: 'MALE', avatar: 'https://api.arangtik.com/uploads/avatar.jpg' }) }));
    stub(AiLook, 'findOne', () => ({ select: async () => null }));
    stub(AiLook, 'create', async (doc) => {
      capturedLookCreate = doc;
      return { _id: makeId(8001), ...doc, save: async () => {} };
    });
    stub(AiLook, 'findOneAndUpdate', async () => ({}));
    stub(WardrobeItem, 'findOne', async ({ _id }) => {
      if (String(_id) === String(topId)) {
        return {
          _id: topId, name: 'Black Shirt', category: 'UPPER_WEAR', subCategory: 'Shirt',
          status: 'ACTIVE', processingStatus: 'COMPLETED', clothCategoryId: CAT_SHIRT,
          images: [{ url: 'https://api.arangtik.com/uploads/shirt.jpg', isPrimary: true }],
        };
      }
      return {
        _id: bottomId, name: 'Light Blue Pajama', category: 'LOWER_WEAR', subCategory: 'Pajama',
        status: 'ACTIVE', processingStatus: 'COMPLETED', clothCategoryId: null,
        attributes: { clothCategoryMatchStatus: 'UNMATCHED' },
        images: [{ url: 'https://api.arangtik.com/uploads/pajama.jpg', isPrimary: true }],
      };
    });
    stub(clothCategoryService, 'matchForGarment', async () => null);
    stub(coinService, 'chargeAction', async () => ({ debitedAmount: 1 }));
    stub(AiSuggestion, 'findOne', (q) => {
      if (q && q.status && q.status.$in) {
        return { select: async () => null };
      }
      return Promise.resolve({
        _id: sugId, userId, status: 'SUGGESTED', eventType: 'CASUAL_OUTING',
        selectedCombinationIndex: 0, topWearId: topId, bottomWearId: bottomId, combinations: [],
      });
    });

    const lookRes = await aiStylistService.generateLook(userId, { topWearId: topId, bottomWearId: bottomId });
    assert.equal(lookRes.status, 'PENDING');
    assert.ok(capturedLookCreate.poseId, 'Scenario 12: Partial category match (Shirt matched + Pajama UNMATCHED) preserved Shirt category & selected compatible pose');
    assert.notEqual(String(capturedLookCreate.poseId), String(makePose(5)._id), 'First pick should come from primary Shirt/expanded Formal pool rather than wiping to Normal Outfit first');
    assert.ok(capturedStylistQueuePayload.poseUrl && capturedStylistQueuePayload.posePrompt, 'Saved poseUrl + posePrompt forwarded');
    assert.ok(capturedLookCreate.poseSelection.candidatePoolSize >= 3, 'Pose selection telemetry recorded');

    // Scenario 16: AI Suggestion integration
    stub(redisConfig, 'isRedisAvailable', () => true);
    stub(redisConfig, 'getRedisClient', () => mockRedis);
    stub(AiLook, 'findOne', () => ({ select: async () => null }));
    stub(WardrobeItem, 'find', async () => ([
      {
        _id: topId, name: 'Black Shirt', category: 'UPPER_WEAR', subCategory: 'Shirt',
        clothCategoryId: CAT_SHIRT, images: [{ url: 'https://api.arangtik.com/uploads/shirt.jpg', isPrimary: true }],
      },
      {
        _id: bottomId, name: 'Light Blue Pajama', category: 'LOWER_WEAR', subCategory: 'Pajama',
        clothCategoryId: null, attributes: { clothCategoryMatchStatus: 'UNMATCHED' },
        images: [{ url: 'https://api.arangtik.com/uploads/pajama.jpg', isPrimary: true }],
      },
    ]));
    stub(AiSuggestion, 'findOneAndUpdate', async (_q, update) => {
      if (update.$set?.poseId) capturedSuggestionUpdate = update.$set;
      return {
        _id: sugId, userId, eventType: 'CASUAL_OUTING', avatarUrl: update.$set.avatarUrl,
        status: 'PENDING', generationAttempt: 1, save: async () => {},
      };
    });

    const sugRes = await aiSuggestionService.generateSuggestionLook(userId, sugId, {});
    assert.equal(sugRes.status, 'PENDING');
    assert.ok(capturedSuggestionUpdate.poseId, 'AI Suggestion persists poseId');
    assert.ok(capturedSuggestionUpdate.poseSelection, 'AI Suggestion persists poseSelection telemetry');
    assert.ok(capturedSuggestionQueuePayload.poseUrl && capturedSuggestionQueuePayload.posePrompt, 'AI Suggestion forwards saved poseUrl and posePrompt to Python');
  } finally {
    extraRestores.reverse().forEach((fn) => fn());
    env.restore();
  }
});

test('Phase 12 Pre-Deploy Check 1 & 2: Cross-module user lock, Redis NX lock, and idempotent retry pose preservation', async () => {
  const userId = makeId(8101);
  const topId = makeId(8102);
  const bottomId = makeId(8103);
  const sugId = makeId(8104);
  const existingPose = makePose(1, { name: 'Men Smart Shirt Stance', targetGender: 'MALE', catId: CAT_SHIRT });

  // 1a. Distributed Redis lock mutual exclusion + Lua cleanup
  const store = new Map();
  const mockRedis = {
    status: 'ready',
    async set(key, val, pxFlag, _ms, nxFlag) {
      if (pxFlag === 'PX' && nxFlag === 'NX' && store.has(key)) return null;
      store.set(key, val);
      return 'OK';
    },
    async eval(_script, _n, key, token) {
      if (store.get(key) === token) {
        if (_script.includes('pexpire')) return 1;
        store.delete(key);
        return 1;
      }
      return 0;
    },
  };
  await assert.doesNotReject(() => poseService.withUserPoseSelectionLock(userId, async () => 'ok', { redisClientOverride: mockRedis }));
  assert.equal(store.size, 0, 'Redis lock key released on completion');

  let renewals = 0;
  const slowRedis = {
    status: 'ready',
    async set(key, token) { if (store.has(key)) return null; store.set(key, token); return 'OK'; },
    async eval(script, _count, key, token) {
      if (store.get(key) !== token) return 0;
      if (script.includes('pexpire')) { renewals += 1; return 1; }
      store.delete(key);
      return 1;
    },
  };
  await poseService.withUserPoseSelectionLock(
    userId,
    async ({ assertOwnership }) => {
      await new Promise((resolve) => setTimeout(resolve, 180));
      await assertOwnership();
      return 'slow operation completed';
    },
    { redisClientOverride: slowRedis, ttlMs: 60, waitMs: 200 }
  );
  assert.ok(renewals >= 2, 'Lease is renewed while the operation exceeds its short test TTL');

  store.set(`pose:user-lock:${userId}`, 'new-worker-owner');
  await assert.rejects(
    () => poseService.withUserPoseSelectionLock(userId, async () => 'must not run', { redisClientOverride: mockRedis, waitMs: 60 }),
    /Another AI look is already being generated/
  );
  assert.equal(store.get(`pose:user-lock:${userId}`), 'new-worker-owner', 'An old token cannot release a newer owner lock');
  store.clear();

  const previousRedisGetter = redisConfig.getRedisClient;
  redisConfig.getRedisClient = () => null;
  try {
    await assert.rejects(
      () => poseService.withUserPoseSelectionLock(userId, async () => 'unsafe fallback'),
      (err) => err.statusCode === 503
    );
  } finally {
    redisConfig.getRedisClient = previousRedisGetter;
  }

  const disconnectedRedis = {
    status: 'ready',
    async set(key, token) { store.set(key, token); return 'OK'; },
    async eval(script, _count, key, token) {
      if (store.get(key) !== token) return 0;
      if (script.includes('pexpire')) return 1;
      store.delete(key);
      return 1;
    },
  };
  await assert.rejects(
    () => poseService.withUserPoseSelectionLock(userId, async ({ assertOwnership }) => {
      disconnectedRedis.status = 'close';
      await assertOwnership();
    }, { redisClientOverride: disconnectedRedis }),
    /Distributed AI generation lock was lost/
  );

  store.set(`pose:user-lock:${userId}`, 'held-by-other-worker');
  await assert.rejects(
    () => poseService.withUserPoseSelectionLock(userId, async () => 'nope', { redisClientOverride: mockRedis, waitMs: 60 }),
    /Another AI look is already being generated/
  );
  store.clear();

  // 1b. Cross-module concurrent race: AI Stylist vs AI Suggestion for same user
  const env = patchServiceDb();
  const extraRestores = [];
  const stub = (obj, m, impl) => {
    const orig = obj[m];
    obj[m] = impl;
    extraRestores.push(() => { obj[m] = orig; });
  };

  let activeLookDoc = null;
  let activeSuggestionStatus = 'SUGGESTED';
  let storedSugIdempotencyKey = null;
  let storedSugPoseId = null;
  let chooseCalls = 0;
  const origChoose = poseService.chooseForOutfit;

  try {
    stub(aiStylistQueue, 'enqueueAiStylistJob', async () => ({ id: 'race-stylist-1' }));
    stub(aiSuggestionQueue, 'enqueueAiSuggestionJob', async () => ({ id: 'race-sug-1' }));
    delete require.cache[require.resolve('../src/modules/aiStylist/aiStylist.service')];
    delete require.cache[require.resolve('../src/modules/aiSuggestion/aiSuggestion.service')];
    const aiStylistService = require('../src/modules/aiStylist/aiStylist.service');
    const aiSuggestionService = require('../src/modules/aiSuggestion/aiSuggestion.service');

    stub(User, 'findById', () => ({ select: async () => ({ _id: userId, gender: 'MALE', avatar: 'https://api.arangtik.com/uploads/avatar.jpg' }) }));
    stub(WardrobeItem, 'findOne', async ({ _id }) => {
      if (String(_id) === String(bottomId)) {
        return {
          _id: bottomId, name: 'Light Blue Pajama', category: 'LOWER_WEAR', subCategory: 'Pajama',
          status: 'ACTIVE', processingStatus: 'COMPLETED', clothCategoryId: null,
          images: [{ url: 'https://api.arangtik.com/uploads/pajama.jpg', isPrimary: true }],
        };
      }
      return {
        _id: topId, name: 'Black Shirt', category: 'UPPER_WEAR', subCategory: 'Shirt',
        status: 'ACTIVE', processingStatus: 'COMPLETED', clothCategoryId: CAT_SHIRT,
        images: [{ url: 'https://api.arangtik.com/uploads/shirt.jpg', isPrimary: true }],
      };
    });
    stub(WardrobeItem, 'find', async () => ([{
      _id: topId, name: 'Black Shirt', category: 'UPPER_WEAR', subCategory: 'Shirt',
      clothCategoryId: CAT_SHIRT, images: [{ url: 'https://api.arangtik.com/uploads/shirt.jpg', isPrimary: true }],
    }]));
    stub(coinService, 'chargeAction', async () => ({ debitedAmount: 1 }));
    stub(redisConfig, 'isRedisAvailable', () => true);
    stub(redisConfig, 'getRedisClient', () => mockRedis);

    stub(poseService, 'chooseForOutfit', async (opts) => {
      chooseCalls += 1;
      await new Promise((r) => setTimeout(r, 20)); // force overlap window if unserialized
      return origChoose(opts);
    });
    stub(AiLook, 'findOne', (q) => ({
      select: async () => (q?.idempotencyKey === 'idem-race-1' ? activeLookDoc : activeLookDoc),
    }));
    stub(AiLook, 'create', async (doc) => {
      activeLookDoc = { _id: makeId(8901), ...doc };
      return { ...activeLookDoc, save: async () => {} };
    });
    stub(AiLook, 'findOneAndUpdate', async () => ({}));
    stub(AiSuggestion, 'findOne', (q) => {
      if (q && q.status && q.status.$in) {
        return { select: async () => (['PENDING', 'PROCESSING'].includes(activeSuggestionStatus) ? { _id: sugId } : null) };
      }
      return Promise.resolve({
        _id: sugId, userId, status: activeSuggestionStatus, eventType: 'CASUAL_OUTING',
        idempotencyKey: storedSugIdempotencyKey, poseId: storedSugPoseId,
        selectedCombinationIndex: 0, topWearId: topId, combinations: [],
      });
    });
    stub(AiSuggestion, 'findOneAndUpdate', async (_q, u) => {
      activeSuggestionStatus = u.$set.status;
      if (u.$set.idempotencyKey) storedSugIdempotencyKey = u.$set.idempotencyKey;
      if (u.$set.poseId) storedSugPoseId = u.$set.poseId;
      return { _id: sugId, userId, eventType: 'CASUAL_OUTING', avatarUrl: u.$set.avatarUrl, status: u.$set.status, save: async () => {} };
    });

    const [rStylist, rSug] = await Promise.allSettled([
      aiStylistService.generateLook(userId, { topWearId: topId, idempotencyKey: 'idem-race-1' }),
      aiSuggestionService.generateSuggestionLook(userId, sugId, { idempotencyKey: 'idem-race-2' }),
    ]);
    const fulfilled = [rStylist, rSug].filter((r) => r.status === 'fulfilled');
    const rejected = [rStylist, rSug].filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'Exactly one concurrent request succeeds across AI Stylist & AI Suggestion');
    assert.equal(rejected.length, 1, 'Second concurrent request cleanly rejected with 409');
    assert.match(rejected[0].reason.message, /already being generated/);
    assert.equal(chooseCalls, 1, 'Serialized lock prevented duplicate concurrent pose selection across AI Stylist & AI Suggestion');

    // 2. Idempotent retry preserves existing pose & avoids duplicate queue execution
    if (rStylist.status === 'fulfilled') {
      const retryActive = await aiStylistService.generateLook(userId, { topWearId: topId, idempotencyKey: 'idem-race-1' });
      assert.equal(retryActive.idempotent, true);
      assert.equal(String(retryActive.poseId), String(activeLookDoc.poseId));
      assert.equal(chooseCalls, 1, 'Completed/active idempotent retry does not re-select pose');
    } else {
      activeSuggestionStatus = 'PENDING';
      const sugRetry = await aiSuggestionService.generateSuggestionLook(userId, sugId, { idempotencyKey: 'idem-race-2' });
      assert.equal(sugRetry.idempotent, true);
      assert.equal(chooseCalls, 1, 'Completed/active idempotent AI Suggestion retry does not re-select pose');
    }

    // Failed idempotent retry preserves original poseId cleanly (reset activeSuggestionStatus first)
    activeSuggestionStatus = 'SUGGESTED';
    activeLookDoc = { _id: makeId(8902), userId, status: 'FAILED', poseId: existingPose._id, idempotencyKey: 'idem-failed-1' };
    stub(AiLook, 'findOne', (q) => ({
      select: async () => (q?.idempotencyKey === 'idem-failed-1' ? activeLookDoc : null),
    }));
    const retryAfterFail = await aiStylistService.generateLook(userId, { topWearId: topId, bottomWearId: bottomId, idempotencyKey: 'idem-failed-1' });
    assert.equal(String(activeLookDoc.poseId), String(existingPose._id), 'Failed retry preserved original poseId');
    assert.ok(retryAfterFail.lookId);
  } finally {
    extraRestores.reverse().forEach((fn) => fn());
    env.restore();
  }
});

test('Phase 12 Pre-Deploy Check 5: Casual Shirt+Pajama excludes suit jacket-button pose unless formal/outerwear', () => {
  const categoriesById = new Map(SAMPLE_CATEGORIES.map((c) => [String(c._id), c]));
  const suitPose = makePose(99, {
    name: 'Formal Outfit Male Full-Length Mannequin Pose',
    targetGender: 'MALE',
    catId: CAT_FORMAL,
    prompt: 'Stand in a composed three-quarter stance. Lightly touch the jacket button area without hiding the suit front. Show trousers and shoes head to toe.',
  });
  const shirtPose = makePose(100, { name: 'Shirt Male Full-Length Mannequin Pose', targetGender: 'MALE', catId: CAT_SHIRT });
  const poolsCasual = helpers.buildCandidatePools({
    allPoses: [shirtPose, suitPose],
    primaryCategoryIds: [String(CAT_SHIRT)],
    primaryCategorySlugs: ['shirt'],
    categoriesById,
    targetGender: 'MALE',
    needsFullBody: true,
    hasOuterwear: false,
    occasion: 'smart_casual',
    minExpandedThreshold: 3,
  });
  assert.ok(!poolsCasual.combinedCandidates.some((p) => String(p._id) === String(suitPose._id)), 'Suit jacket-button pose excluded from casual shirt+pajama');

  const poolsFormal = helpers.buildCandidatePools({
    allPoses: [shirtPose, suitPose],
    primaryCategoryIds: [String(CAT_SHIRT)],
    primaryCategorySlugs: ['shirt'],
    categoriesById,
    targetGender: 'MALE',
    needsFullBody: true,
    hasOuterwear: false,
    occasion: 'formal',
    minExpandedThreshold: 3,
  });
  assert.ok(poolsFormal.combinedCandidates.some((p) => String(p._id) === String(suitPose._id)), 'Suit pose retained when occasion=formal');
});

test('Phase 12 Pre-Deploy Check 7 & 8: Safe idempotent pose backfill script protects admin overrides and rolls back cleanly', async () => {
  const backfill = require('../scripts/backfillPosesPhase12');
  const docs = [
    {
      _id: makeId(9001),
      name: 'Men Casual Shirt Pose',
      clothCategoryId: CAT_SHIRT,
      isActive: true,
      imageUrl: 'https://api.arangtik.com/uploads/pose_a.png',
      prompt: 'Stand straight from head to shoes with arms relaxed.',
    },
    {
      _id: makeId(9002),
      name: 'Admin Override Pose',
      targetGender: 'FEMALE',
      clothCategoryId: CAT_FORMAL,
      clothCategoryIds: [CAT_FORMAL, CAT_SAREE],
      framingType: 'upper_body',
      postureType: 'seated',
      requiredProp: 'chair',
      isActive: true,
      imageUrl: 'https://api.arangtik.com/uploads/pose_b.png',
      prompt: 'Custom admin description that must remain untouched.',
    },
  ];
  const fakeCollection = {
    find: () => ({ sort: () => ({ toArray: async () => docs.map((d) => ({ ...d })) }) }),
    updateOne: async ({ _id }, update) => {
      const target = docs.find((d) => String(d._id) === String(_id));
      if (!target) return { modifiedCount: 0 };
      let modified = 0;
      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (JSON.stringify(target[k]) !== JSON.stringify(v)) modified = 1;
          target[k] = v;
        }
      }
      if (update.$unset) {
        for (const k of Object.keys(update.$unset)) {
          if (k in target) { delete target[k]; modified = 1; }
        }
      }
      return { modifiedCount: modified };
    },
  };

  const dry = await backfill.applyBackfillPlan(fakeCollection, { dryRun: true });
  assert.equal(dry.appliedCount, 0);
  assert.equal(dry.summary.wouldUpdate, 1, 'Admin-overridden doc untouched even in plan');
  assert.equal(docs[0].targetGender, undefined, 'Dry run makes zero DB changes');

  const firstApply = await backfill.applyBackfillPlan(fakeCollection, { dryRun: false });
  assert.equal(firstApply.appliedCount, 1);
  assert.equal(docs[0].targetGender, 'MALE');
  assert.equal(docs[0].framingType, 'full_body');
  assert.equal(docs[0].prompt, 'Stand straight from head to shoes with arms relaxed.', 'Original prompt preserved');
  // Admin overrides verified intact:
  assert.equal(docs[1].targetGender, 'FEMALE');
  assert.equal(docs[1].framingType, 'upper_body');
  assert.equal(docs[1].clothCategoryIds.length, 2);

  // Second run is strictly idempotent
  const secondApply = await backfill.applyBackfillPlan(fakeCollection, { dryRun: false });
  assert.equal(secondApply.appliedCount, 0);
  assert.equal(secondApply.summary.wouldUpdate, 0);

  // Rollback restores original fields cleanly
  const persistedSnapshot = JSON.parse(JSON.stringify(firstApply.snapshot));
  const rolled = await backfill.rollbackBackfillSnapshot(fakeCollection, persistedSnapshot);
  assert.equal(rolled.restoredCount, 1);
  assert.equal(docs[0].targetGender, undefined);
  assert.equal(docs[0].framingType, undefined);
  assert.equal(docs[0].clothCategoryIds, undefined);
});
