const mongoose = require('mongoose');
const DigitalPurchase = require('../../subscription/purchase/purchase.model');
const purchaseOperations = require('../../subscription/purchase/purchaseOperations.service');
const purchaseReconciliation = require('../../subscription/purchase/purchaseReconciliation.service');
const ApiError = require('../../../utils/apiError');

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const redactPurchase = (purchase) => {
  const value = purchase.toObject ? purchase.toObject() : { ...purchase };
  delete value.providerPurchaseTokenHash;
  value.reconciliationAvailable = (
    ['apple', 'google'].includes(value.provider) && Boolean(value.providerProofEncrypted)
  ) || (
    value.provider === 'razorpay' && Boolean(value.providerOrderId && value.providerTransactionId)
  );
  delete value.providerProofEncrypted;
  delete value.notificationIds;
  value.notificationCount = purchase.notificationIds?.length || 0;
  return value;
};

class DigitalPurchaseAdminService {
  async getPurchases(query = {}) {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(query.limit, 10) || 25));
    const filter = {};
    for (const [key, allowed] of Object.entries({
      provider: ['apple', 'google', 'razorpay'],
      productType: ['subscription', 'coin_pack'],
      platform: ['ios', 'android', 'web'],
      environment: ['production', 'sandbox', 'test'],
      status: ['pending', 'verified', 'fulfilling', 'fulfilled', 'failed', 'revoked'],
    })) {
      if (!query[key]) continue;
      if (!allowed.includes(String(query[key]))) throw new ApiError(400, `Invalid ${key} filter`);
      filter[key] = String(query[key]);
    }
    if (query.userId) {
      if (!mongoose.Types.ObjectId.isValid(query.userId)) throw new ApiError(400, 'Invalid userId filter');
      filter.userId = query.userId;
    }
    if (query.startDate || query.endDate) {
      filter.createdAt = {};
      if (query.startDate) {
        if (Number.isNaN(Date.parse(query.startDate))) throw new ApiError(400, 'Invalid startDate filter');
        filter.createdAt.$gte = new Date(query.startDate);
      }
      if (query.endDate) {
        if (Number.isNaN(Date.parse(query.endDate))) throw new ApiError(400, 'Invalid endDate filter');
        const endDate = new Date(query.endDate);
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(query.endDate))) endDate.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = endDate;
      }
      if (filter.createdAt.$gte && filter.createdAt.$lte && filter.createdAt.$gte > filter.createdAt.$lte) {
        throw new ApiError(400, 'startDate must be on or before endDate');
      }
    }
    if (query.search) {
      const search = new RegExp(escapeRegex(String(query.search).slice(0, 100)), 'i');
      filter.$or = [
        { providerProductId: search },
        { providerOrderId: search },
        { providerTransactionId: search },
        { providerOriginalTransactionId: search },
      ];
    }
    const [purchases, total] = await Promise.all([
      DigitalPurchase.find(filter)
        .select('-providerPurchaseTokenHash +providerProofEncrypted')
        .populate('userId', 'name phone')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      DigitalPurchase.countDocuments(filter),
    ]);
    return {
      purchases: purchases.map(redactPurchase),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  async getPurchaseById(id) {
    if (!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(400, 'Invalid digital purchase ID');
    const purchase = await DigitalPurchase.findById(id)
      .select('-providerPurchaseTokenHash +providerProofEncrypted')
      .populate('userId', 'name phone')
      .lean();
    if (!purchase) throw new ApiError(404, 'Digital purchase not found');
    return redactPurchase(purchase);
  }

  async getMetrics() {
    const [operations, statusGroups] = await Promise.all([
      purchaseOperations.getMetrics(),
      DigitalPurchase.aggregate([
        { $group: { _id: { provider: '$provider', status: '$status' }, count: { $sum: 1 } } },
      ]),
    ]);
    return {
      ...operations,
      ledger: statusGroups.map((group) => ({ provider: group._id.provider, status: group._id.status, count: group.count })),
    };
  }

  async reconcilePurchase(id) {
    if (!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(400, 'Invalid digital purchase ID');
    return purchaseReconciliation.reconcile(id);
  }
}

module.exports = new DigitalPurchaseAdminService();
