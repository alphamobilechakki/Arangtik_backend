const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const { JWT_SECRET } = require('../src/config/env.config');
const { errorHandler } = require('../src/middlewares/error.middleware');
const redisConfig = require('../src/config/redis.config');
const { closeAllQueues } = require('../src/queues/core/base.queue');
const aiSuggestionQueueModule = require('../src/queues/aiSuggestion/aiSuggestion.queue');
const aiStylistQueueModule = require('../src/queues/aiStylist/aiStylist.queue');
const coinService = require('../src/modules/subscription/coins/coin.service');
const aiSuggestionPrompt = require('../src/modules/aiSuggestion/aiSuggestion.prompt');
const poseService = require('../src/modules/admin/pose/adminPose.service');
const clothCategoryService = require('../src/modules/admin/clothCategory/clothCategory.service');
const originalGenerateSuggestedCombinations = aiSuggestionPrompt.generateSuggestedCombinations;

// Prevent tests from calling the configured Gemini API key, even when .env is production-shaped.
aiSuggestionPrompt.generateSuggestedCombinations = async () => [{
  topWearId: top1Id,
  bottomWearId: bottomId,
  outerwearId: null,
  jewelleryIds: [],
  title: 'Test outfit',
  styleNotes: 'Test styling notes',
  matchScore: 90,
}];

const User = require('../src/modules/auth/user.model');
const UserSubscription = require('../src/modules/subscription/userSubscription.model');
const Wardrobe = require('../src/modules/wardrobe/wardrobe.model');
const WardrobeItem = require('../src/modules/wardrobe/wardrobeItem.model');
const Jewellery = require('../src/modules/jewellery/item/jewellery.model');
const AiLook = require('../src/modules/aiStylist/aiLook.model');
const AiSuggestion = require('../src/modules/aiSuggestion/aiSuggestion.model');
const aiStylistRoutes = require('../src/modules/aiStylist/aiStylist.routes');

const testApp = express();
testApp.use(express.json());
testApp.use('/api/ai-stylist', aiStylistRoutes);
testApp.use(errorHandler);

const makeQueryChain = (value) => ({
  select() {
    return this;
  },
  sort() {
    return this;
  },
  skip() {
    return this;
  },
  limit() {
    return this;
  },
  populate() {
    return this;
  },
  then(resolve, reject) {
    return Promise.resolve(value).then(resolve, reject);
  },
});

const userId = new mongoose.Types.ObjectId();
const wardrobeId = new mongoose.Types.ObjectId();
const top1Id = new mongoose.Types.ObjectId();
const top2Id = new mongoose.Types.ObjectId();
const bottomId = new mongoose.Types.ObjectId();
const jewelleryId = new mongoose.Types.ObjectId();
const suggestionId = new mongoose.Types.ObjectId();
const token = jwt.sign({ id: userId.toString(), role: 'user' }, JWT_SECRET, { expiresIn: '1h' });

const mockTop1 = {
  _id: top1Id,
  userId,
  wardrobeId,
  name: 'White Linen Shirt',
  category: 'UPPER_WEAR',
  subCategory: 'Shirt',
  color: 'White',
  status: 'ACTIVE',
  processingStatus: 'COMPLETED',
  images: [{ url: 'http://localhost:8083/uploads/crops/top1.webp', isPrimary: true }],
};
const mockTop2 = {
  _id: top2Id,
  userId,
  wardrobeId,
  name: 'Navy Casual Polo',
  category: 'UPPER_WEAR',
  subCategory: 'Polo',
  color: 'Navy',
  status: 'ACTIVE',
  processingStatus: 'COMPLETED',
  images: [{ url: 'http://localhost:8083/uploads/crops/top2.webp', isPrimary: true }],
};
const mockBottom = {
  _id: bottomId,
  userId,
  wardrobeId,
  name: 'Light Blue Denim Jeans',
  category: 'LOWER_WEAR',
  subCategory: 'Jeans',
  color: 'Light Blue',
  status: 'ACTIVE',
  processingStatus: 'COMPLETED',
  images: [{ url: 'http://localhost:8083/uploads/crops/bottom.webp', isPrimary: true }],
};
const mockJewellery = {
  _id: jewelleryId,
  userId,
  name: 'Silver Chain',
  type: 'SILVER',
  status: 'IN_LOCKER',
  color: 'Silver',
  jewelleryCategory: { name: 'Necklace' },
  sourceImage: { url: 'http://localhost:8083/uploads/jewellery/chain.png' },
};

let storedSuggestion = null;
let enqueuedPayload = null;
let wearUpdated = false;
let redisOnline = true;
let activeLookExists = false;
let quotaExhausted = false;
let hasAvatar = true;
let coinBalance = 20;
let queuedFailure = false;
let stylistQueueFailure = false;
let storedLook = null;
let stylistQueuedPayload = null;
const coinCharges = [];
const coinRefunds = [];
const lockStore = new Map();
const mockRedisClient = {
  status: 'ready',
  async set(key, token) {
    if (lockStore.has(key)) return null;
    lockStore.set(key, token);
    return 'OK';
  },
  async eval(script, _count, key, token) {
    if (lockStore.get(key) !== token) return 0;
    if (script.includes('pexpire')) return 1;
    lockStore.delete(key);
    return 1;
  },
};

const originals = {
  subFindOne: UserSubscription.findOne,
  userFindById: User.findById,
  wardrobeFindOne: Wardrobe.findOne,
  itemFind: WardrobeItem.find,
  itemFindOne: WardrobeItem.findOne,
  itemUpdateMany: WardrobeItem.updateMany,
  jewelleryFind: Jewellery.find,
  aiLookFindOne: AiLook.findOne,
  aiLookCreate: AiLook.create,
  aiLookFindOneAndUpdate: AiLook.findOneAndUpdate,
  aiLookFindByIdAndUpdate: AiLook.findByIdAndUpdate,
  aiLookDeleteOne: AiLook.deleteOne,
  sugCreate: AiSuggestion.create,
  sugFindById: AiSuggestion.findById,
  sugFindByIdAndUpdate: AiSuggestion.findByIdAndUpdate,
  sugFindOne: AiSuggestion.findOne,
  sugFindOneAndUpdate: AiSuggestion.findOneAndUpdate,
  sugFind: AiSuggestion.find,
  sugCount: AiSuggestion.countDocuments,
  isRedisAvailable: redisConfig.isRedisAvailable,
  getRedisClient: redisConfig.getRedisClient,
  aiSuggestionQueueAdd: aiSuggestionQueueModule.aiSuggestionQueue.add,
  aiStylistQueueAdd: aiStylistQueueModule.aiStylistQueue.add,
  chargeAction: coinService.chargeAction,
  creditCoins: coinService.creditCoins,
  chooseForOutfit: poseService.chooseForOutfit,
  matchForGarment: clothCategoryService.matchForGarment,
};

test.before(() => {
  UserSubscription.findOne = () =>
    makeQueryChain(
      quotaExhausted
        ? {
            _id: new mongoose.Types.ObjectId(),
            limitsSnapshot: { aiOutfitSuggestions: 5, virtualTryOn: 1 },
            monthlyUsage: { aiOutfitSuggestions: 0, virtualTryOn: 1 },
          }
        : null
    );
  poseService.chooseForOutfit = async () => ({
    _id: new mongoose.Types.ObjectId(),
    imageUrl: 'http://localhost:8083/uploads/poses/test.png',
    prompt: 'Test pose prompt',
  });
  clothCategoryService.matchForGarment = async () => null;

  User.findById = () =>
    makeQueryChain({
      _id: userId,
      avatar: hasAvatar ? 'http://localhost:8083/uploads/avatars/user.png' : '',
      gender: 'MALE',
    });

  Wardrobe.findOne = () =>
    makeQueryChain({ _id: wardrobeId, userId, name: 'My Wardrobe', type: 'PERSONAL' });

  WardrobeItem.find = (query) => {
    const items = [mockTop1, mockTop2, mockBottom];
    if (query?._id?.$in) {
      const ids = query._id.$in.map(String);
      return makeQueryChain(items.filter((i) => ids.includes(i._id.toString())));
    }
    return makeQueryChain(items);
  };
  WardrobeItem.updateMany = async () => {
    wearUpdated = true;
    return { modifiedCount: 2 };
  };

  Jewellery.find = () => makeQueryChain([mockJewellery]);
  AiLook.findOne = () =>
    makeQueryChain(activeLookExists ? { _id: new mongoose.Types.ObjectId() } : null);
  WardrobeItem.findOne = (filter) => {
    const item = String(filter?._id) === String(top1Id) ? mockTop1 : mockBottom;
    return makeQueryChain(item);
  };
  AiLook.create = async (doc) => {
    storedLook = {
      _id: new mongoose.Types.ObjectId(),
      ...doc,
      async save() { return this; },
    };
    return storedLook;
  };
  AiLook.findByIdAndUpdate = async (_id, update) => {
    if (storedLook && update?.$set) Object.assign(storedLook, update.$set);
    return storedLook;
  };
  AiLook.deleteOne = async () => ({ deletedCount: 1 });
  AiLook.findOneAndUpdate = async (_filter, update) => {
    if (storedLook && update?.$set) Object.assign(storedLook, update.$set);
    return storedLook;
  };

  const wrapDoc = (data) => ({
    ...data,
    save: async function save() {
      storedSuggestion = this;
      return this;
    },
  });

  AiSuggestion.create = async (doc) => {
    storedSuggestion = wrapDoc({ _id: suggestionId, ...doc });
    return storedSuggestion;
  };
  AiSuggestion.findById = () => makeQueryChain(storedSuggestion);
  AiSuggestion.findByIdAndUpdate = async (_id, update) => {
    if (storedSuggestion && update?.$set) Object.assign(storedSuggestion, update.$set);
    return storedSuggestion;
  };
  AiSuggestion.findOne = (filter) => {
    if (filter?.status?.$in) return makeQueryChain(null);
    if (storedSuggestion && (!filter._id || String(filter._id) === String(storedSuggestion._id))) {
      return makeQueryChain(storedSuggestion);
    }
    return makeQueryChain(null);
  };
  AiSuggestion.findOneAndUpdate = (filter, update) => {
    if (!storedSuggestion || String(filter._id) !== String(storedSuggestion._id)) {
      return makeQueryChain(null);
    }
    if (update?.$set) Object.assign(storedSuggestion, update.$set);
    if (update?.$inc) {
      for (const [field, amount] of Object.entries(update.$inc)) {
        storedSuggestion[field] = Number(storedSuggestion[field] || 0) + Number(amount);
      }
    }
    if (update?.$unset?.expiresAt !== undefined) delete storedSuggestion.expiresAt;
    return makeQueryChain(storedSuggestion);
  };
  AiSuggestion.find = () =>
    makeQueryChain(storedSuggestion && !storedSuggestion.isDeleted ? [storedSuggestion] : []);
  AiSuggestion.countDocuments = async () =>
    storedSuggestion && !storedSuggestion.isDeleted ? 1 : 0;

  redisConfig.isRedisAvailable = () => redisOnline;
  redisConfig.getRedisClient = () => mockRedisClient;
  aiSuggestionQueueModule.aiSuggestionQueue.add = async (_name, data, opts) => {
    if (queuedFailure) throw new Error('queue unavailable');
    enqueuedPayload = { data, opts };
    return { id: opts.jobId };
  };
  aiStylistQueueModule.aiStylistQueue.add = async (_name, data, opts) => {
    if (stylistQueueFailure) throw new Error('stylist queue unavailable');
    stylistQueuedPayload = { data, opts };
    return { id: opts.jobId };
  };
  coinService.chargeAction = async (_userId, { action }) => {
    if (quotaExhausted || coinBalance < 1) {
      const error = new Error('Insufficient coin balance. Required: 1, Available: 0');
      error.statusCode = 400;
      throw error;
    }
    coinBalance -= 1;
    coinCharges.push(action);
    return { debitedAmount: 1, remainingBalance: coinBalance };
  };
  coinService.creditCoins = async (_userId, payload) => {
    coinBalance += Number(payload.amount);
    coinRefunds.push(payload);
    return { success: true, currentBalance: coinBalance };
  };
});

test('1. Auth & Validation: rejects missing token (401), missing avatar (400), and invalid season (400)', async () => {
  const unauth = await request(testApp).post('/api/ai-stylist/suggestions').send({});
  assert.equal(unauth.status, 401);

  const badSeason = await request(testApp)
    .post('/api/ai-stylist/suggestions')
    .set('Authorization', `Bearer ${token}`)
    .send({ season: 'INVALID_SEASON' });
  assert.equal(badSeason.status, 400);

  hasAvatar = false;
  const noAvatar = await request(testApp)
    .post('/api/ai-stylist/suggestions')
    .set('Authorization', `Bearer ${token}`)
    .send({});
  assert.equal(noAvatar.status, 400);
  hasAvatar = true;
});

test('2. POST /api/ai-stylist/suggestions -> creates SUGGESTED combinations with auto profile avatar & alternatives', async () => {
  const res = await request(testApp)
    .post('/api/ai-stylist/suggestions')
    .set('Authorization', `Bearer ${token}`)
    .send({
      eventType: 'CASUAL_OUTING',
      season: 'SUMMER',
      timeOfDay: 'DAY',
      customPrompt: 'coffee meetup',
    });

  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.suggestion.status, 'SUGGESTED');
  assert.equal(
    res.body.data.suggestion.avatarUrl,
    'http://localhost:8083/uploads/avatars/user.png'
  );
  assert.ok(res.body.data.suggestion.combinations.length >= 1);
  assert.equal(coinBalance, 19);
  assert.equal(coinCharges.at(-1), 'suggestion');
  assert.equal(res.body.data.alternatives.UPPER_WEAR.length, 2);
  assert.equal(res.body.data.alternatives.JEWELLERY.length, 1);
});

test('3. POST /api/ai-stylist/suggestions/:id/refresh -> shuffles combinations without repeating', async () => {
  const res = await request(testApp)
    .post(`/api/ai-stylist/suggestions/${suggestionId}/refresh`)
    .set('Authorization', `Bearer ${token}`)
    .send();

  assert.equal(res.status, 200);
  assert.equal(res.body.data.suggestion.status, 'SUGGESTED');
  assert.ok(res.body.data.suggestion.combinations.length >= 1);
  assert.equal(coinCharges.at(-1), 'suggestion');
});

test('4. GET /api/ai-stylist/suggestions/:id/alternatives -> returns slot-filtered replacement items', async () => {
  const res = await request(testApp)
    .get(`/api/ai-stylist/suggestions/${suggestionId}/alternatives?slot=UPPER_WEAR`)
    .set('Authorization', `Bearer ${token}`);

  assert.equal(res.status, 200);
  assert.equal(res.body.data.UPPER_WEAR.length, 2);
});

test('5. PATCH /api/ai-stylist/suggestions/:id -> swaps topWearId and jewelleryIds', async () => {
  const res = await request(testApp)
    .patch(`/api/ai-stylist/suggestions/${suggestionId}`)
    .set('Authorization', `Bearer ${token}`)
    .send({ topWearId: top2Id.toString(), jewelleryIds: [jewelleryId.toString()] });

  assert.equal(res.status, 200);
  assert.equal(String(res.body.data.topWearId), top2Id.toString());
  assert.equal(String(res.body.data.jewelleryIds[0]), jewelleryId.toString());
});

test('6. POST /api/ai-stylist/suggestions/:id/generate -> enforces Redis (503), concurrency (409), balance (400), refunds enqueue failures, then enqueues (202)', async () => {
  redisOnline = false;
  const offlineRes = await request(testApp)
    .post(`/api/ai-stylist/suggestions/${suggestionId}/generate`)
    .set('Authorization', `Bearer ${token}`)
    .send({});
  assert.equal(offlineRes.status, 503);
  redisOnline = true;

  activeLookExists = true;
  const conflictRes = await request(testApp)
    .post(`/api/ai-stylist/suggestions/${suggestionId}/generate`)
    .set('Authorization', `Bearer ${token}`)
    .send({});
  assert.equal(conflictRes.status, 409);
  activeLookExists = false;

  quotaExhausted = true;
  const quotaRes = await request(testApp)
    .post(`/api/ai-stylist/suggestions/${suggestionId}/generate`)
    .set('Authorization', `Bearer ${token}`)
    .send({});
  assert.equal(quotaRes.status, 400);
  quotaExhausted = false;

  queuedFailure = true;
  const failedQueueBalance = coinBalance;
  const failedQueueRes = await request(testApp)
    .post(`/api/ai-stylist/suggestions/${suggestionId}/generate`)
    .set('Authorization', `Bearer ${token}`)
    .send({});
  assert.equal(failedQueueRes.status, 503);
  assert.equal(coinBalance, failedQueueBalance);
  assert.equal(coinRefunds.at(-1).metadata.refund, true);
  queuedFailure = false;

  const genRes = await request(testApp)
    .post(`/api/ai-stylist/suggestions/${suggestionId}/generate`)
    .set('Authorization', `Bearer ${token}`)
    .send({});
  assert.equal(genRes.status, 202);
  assert.equal(coinCharges.at(-1), 'tryOnImage');
  assert.equal(genRes.body.data.status, 'PENDING');
  assert.equal(enqueuedPayload.data.avatarUrl, 'http://localhost:8083/uploads/avatars/user.png');
  assert.equal(enqueuedPayload.data.garmentUrls.length, 3);
});

test('6b. POST /api/ai-stylist/generate -> charges try-on coins and refunds queue failures', async () => {
  const beforeSuccess = coinBalance;
  const response = await request(testApp)
    .post('/api/ai-stylist/generate')
    .set('Authorization', `Bearer ${token}`)
    .send({ topWearId: top1Id.toString(), bottomWearId: bottomId.toString() });

  assert.equal(response.status, 202);
  assert.equal(coinBalance, beforeSuccess - 1);
  assert.equal(coinCharges.at(-1), 'tryOnImage');
  assert.equal(stylistQueuedPayload.data.garmentUrls.length, 2);

  const beforeFailure = coinBalance;
  stylistQueueFailure = true;
  const failed = await request(testApp)
    .post('/api/ai-stylist/generate')
    .set('Authorization', `Bearer ${token}`)
    .send({ topWearId: top1Id.toString(), bottomWearId: bottomId.toString() });
  stylistQueueFailure = false;

  assert.equal(failed.status, 500);
  assert.equal(coinBalance, beforeFailure);
  assert.equal(coinRefunds.at(-1).metadata.refund, true);
});

test('7. POST /:id/wear & PATCH /:id/favorite -> updates wearCount and favorite status', async () => {
  const wearRes = await request(testApp)
    .post(`/api/ai-stylist/suggestions/${suggestionId}/wear`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(wearRes.status, 200);
  assert.equal(wearUpdated, true);

  const favRes = await request(testApp)
    .patch(`/api/ai-stylist/suggestions/${suggestionId}/favorite`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(favRes.status, 200);
  assert.equal(favRes.body.data.isFavorite, true);
});

test('8. GET /, GET /:id, DELETE /:id -> lists, fetches, and soft-deletes suggestion', async () => {
  const listRes = await request(testApp)
    .get('/api/ai-stylist/suggestions')
    .set('Authorization', `Bearer ${token}`);
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.data.suggestions.length, 1);

  const getRes = await request(testApp)
    .get(`/api/ai-stylist/suggestions/${suggestionId}`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(getRes.status, 200);
  assert.equal(String(getRes.body.data._id), suggestionId.toString());

  const delRes = await request(testApp)
    .delete(`/api/ai-stylist/suggestions/${suggestionId}`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(delRes.status, 200);
  assert.equal(storedSuggestion.isDeleted, true);
});

test.after(async () => {
  UserSubscription.findOne = originals.subFindOne;
  User.findById = originals.userFindById;
  Wardrobe.findOne = originals.wardrobeFindOne;
  WardrobeItem.find = originals.itemFind;
  WardrobeItem.findOne = originals.itemFindOne;
  WardrobeItem.updateMany = originals.itemUpdateMany;
  Jewellery.find = originals.jewelleryFind;
  AiLook.findOne = originals.aiLookFindOne;
  AiLook.create = originals.aiLookCreate;
  AiLook.findOneAndUpdate = originals.aiLookFindOneAndUpdate;
  AiLook.findByIdAndUpdate = originals.aiLookFindByIdAndUpdate;
  AiLook.deleteOne = originals.aiLookDeleteOne;
  AiSuggestion.create = originals.sugCreate;
  AiSuggestion.findById = originals.sugFindById;
  AiSuggestion.findByIdAndUpdate = originals.sugFindByIdAndUpdate;
  AiSuggestion.findOne = originals.sugFindOne;
  AiSuggestion.findOneAndUpdate = originals.sugFindOneAndUpdate;
  AiSuggestion.find = originals.sugFind;
  AiSuggestion.countDocuments = originals.sugCount;
  redisConfig.isRedisAvailable = originals.isRedisAvailable;
  redisConfig.getRedisClient = originals.getRedisClient;
  aiSuggestionQueueModule.aiSuggestionQueue.add = originals.aiSuggestionQueueAdd;
  aiStylistQueueModule.aiStylistQueue.add = originals.aiStylistQueueAdd;
  coinService.chargeAction = originals.chargeAction;
  coinService.creditCoins = originals.creditCoins;
  poseService.chooseForOutfit = originals.chooseForOutfit;
  clothCategoryService.matchForGarment = originals.matchForGarment;
  aiSuggestionPrompt.generateSuggestedCombinations = originalGenerateSuggestedCombinations;
  await closeAllQueues();
  await redisConfig.closeRedisConnection();
});
