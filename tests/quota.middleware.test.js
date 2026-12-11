const test = require('node:test');
const assert = require('node:assert/strict');

const UserSubscription = require('../src/modules/subscription/userSubscription.model');
const Wardrobe = require('../src/modules/wardrobe/wardrobe.model');
const WardrobeItem = require('../src/modules/wardrobe/wardrobeItem.model');
const JewelleryBox = require('../src/modules/jewellery/box/jewelleryBox.model');
const Jewellery = require('../src/modules/jewellery/item/jewellery.model');
const quotaMiddleware = require('../src/middlewares/quota.middleware');

const limitSnapshot = {
  wardrobes: 2,
  clothingItems: 2,
  laundryOrders: 2,
  jewelleryCollections: 2,
  jewelleryItems: 2,
};

const countModels = {
  wardrobes: Wardrobe,
  clothingItems: WardrobeItem,
  jewelleryCollections: JewelleryBox,
  jewelleryItems: Jewellery,
};

const invokeQuota = (quotaKey, subscription) => new Promise((resolve) => {
  const req = { user: { id: 'test-user' } };
  const res = { on() {} };
  quotaMiddleware.checkQuota(quotaKey)(req, res, (error) => resolve({ req, error }));
});

test('subscription quotas allow within limits and block exhausted collections and monthly credits', async (t) => {
  const originalFindOne = UserSubscription.findOne;
  const originalCounts = new Map(
    Object.entries(countModels).map(([key, model]) => [key, model.countDocuments])
  );
  const counts = {
    wardrobes: 0,
    clothingItems: 0,
    jewelleryCollections: 0,
    jewelleryItems: 0,
  };
  let subscription = {
    limitsSnapshot: limitSnapshot,
    monthlyUsage: { laundryOrders: 0, cycleEndAt: null },
  };

  UserSubscription.findOne = async () => subscription;
  for (const [key, model] of Object.entries(countModels)) {
    model.countDocuments = async () => counts[key];
  }

  t.after(() => {
    UserSubscription.findOne = originalFindOne;
    for (const [key, model] of Object.entries(countModels)) {
      model.countDocuments = originalCounts.get(key);
    }
  });

  for (const quotaKey of Object.keys(countModels)) {
    counts[quotaKey] = 1;
    const { req, error } = await invokeQuota(quotaKey);
    assert.equal(error, undefined, `${quotaKey} should allow usage below its limit`);
    assert.equal(req.quota[quotaKey].limit, 2);
    assert.equal(req.quota[quotaKey].remaining, 1);

    counts[quotaKey] = 2;
    const blocked = await invokeQuota(quotaKey);
    assert.equal(blocked.error?.statusCode, 403, `${quotaKey} should block at its limit`);
  }

  subscription = {
    limitsSnapshot: limitSnapshot,
    monthlyUsage: { laundryOrders: 2, cycleEndAt: null },
  };
  const laundry = await invokeQuota('laundryOrders');
  assert.equal(laundry.error?.statusCode, 403, 'laundryOrders should block when monthly credits are exhausted');
});
