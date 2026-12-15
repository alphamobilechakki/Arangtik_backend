const DigitalPurchase = require('./purchase.model');
const ApiError = require('../../../utils/apiError');
const purchaseOperations = require('./purchaseOperations.service');

const FULFILLMENT_LOCK_MS = 2 * 60 * 1000;

class PurchaseService {
  async createPending(data) {
    return DigitalPurchase.create({
      ...data,
      status: 'pending',
    });
  }

  async getByOrder(provider, environment, providerOrderId, userId = undefined) {
    const filter = { provider, environment, providerOrderId };
    if (userId) filter.userId = userId;
    return DigitalPurchase.findOne(filter);
  }

  async markVerified(purchaseId, verifiedData = {}) {
    const existing = await DigitalPurchase.findById(purchaseId);
    if (!existing) throw new ApiError(404, 'Purchase not found');
    if (['fulfilled', 'fulfilling'].includes(existing.status)) {
      if (
        verifiedData.providerTransactionId &&
        existing.providerTransactionId &&
        existing.providerTransactionId !== verifiedData.providerTransactionId
      ) {
        throw new ApiError(409, 'Purchase is already associated with another provider transaction');
      }
      return existing;
    }
    const update = {
      $set: {
        status: 'verified',
        ...verifiedData,
        lastError: null,
        fulfillmentLockAt: null,
      },
    };
    const purchase = await DigitalPurchase.findOneAndUpdate(
      { _id: purchaseId, status: { $in: ['pending', 'verified'] } },
      update,
      { new: true, runValidators: true }
    );
    if (!purchase) throw new ApiError(409, 'Purchase cannot be verified in its current state');
    return purchase;
  }

  async storeProviderProof(purchaseId, encryptedProof) {
    if (!encryptedProof) return;
    await DigitalPurchase.updateOne({ _id: purchaseId }, { $set: { providerProofEncrypted: encryptedProof } });
  }

  async fulfillOnce(purchaseId, fulfill) {
    const now = new Date();
    const staleLock = new Date(now.getTime() - FULFILLMENT_LOCK_MS);
    const claimed = await DigitalPurchase.findOneAndUpdate(
      {
        _id: purchaseId,
        $or: [
          {
            status: 'verified',
            $or: [
              { fulfillmentLockAt: null },
              { fulfillmentLockAt: { $exists: false } },
              { fulfillmentLockAt: { $lt: staleLock } },
            ],
          },
          { status: 'fulfilling', fulfillmentLockAt: { $lt: staleLock } },
        ],
      },
      { $set: { status: 'fulfilling', fulfillmentLockAt: now, lastError: null } },
      { new: true }
    );

    if (!claimed) {
      const existing = await DigitalPurchase.findById(purchaseId);
      if (!existing) throw new ApiError(404, 'Purchase not found');
      return {
        alreadyProcessed: existing.status === 'fulfilled',
        inProgress: existing.status === 'fulfilling',
        purchase: existing,
      };
    }

    try {
      const fulfillmentResult = await fulfill(claimed);
      const fulfilled = await DigitalPurchase.findOneAndUpdate(
        { _id: claimed._id, status: 'fulfilling' },
        { $set: { status: 'fulfilled', fulfilledAt: new Date(), fulfillmentLockAt: null } },
        { new: true }
      );
      return { alreadyProcessed: false, purchase: fulfilled, fulfillmentResult };
    } catch (error) {
      await DigitalPurchase.updateOne(
        { _id: claimed._id, status: 'fulfilling' },
        {
          $set: {
            status: 'verified',
            fulfillmentLockAt: null,
            lastError: String(error.message || 'Fulfillment failed').slice(0, 500),
          },
        }
      );
      await purchaseOperations.record({
        eventType: 'fulfillment_failure',
        provider: claimed.provider,
        productType: claimed.productType,
        environment: claimed.environment,
        purchaseId: claimed._id,
        userId: claimed.userId,
        message: error.message,
      });
      throw error;
    }
  }

  async markRevoked(purchaseId) {
    const purchase = await DigitalPurchase.findOneAndUpdate(
      { _id: purchaseId, status: { $in: ['verified', 'fulfilled'] } },
      { $set: { status: 'revoked', fulfillmentLockAt: null } },
      { new: true }
    );
    if (purchase) {
      await purchaseOperations.record({
        eventType: 'provider_revocation',
        provider: purchase.provider,
        productType: purchase.productType,
        environment: purchase.environment,
        purchaseId: purchase._id,
        userId: purchase.userId,
      });
    }
    return purchase;
  }
}

module.exports = new PurchaseService();
