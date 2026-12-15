const DigitalPurchase = require('./purchase.model');
const PurchaseOperationEvent = require('./purchaseOperationEvent.model');

const RETENTION_DAYS = 90;
const SAFE_MESSAGE = /^[a-zA-Z0-9 .,:;_()/-]{1,200}$/;

class PurchaseOperationsService {
  async record(event) {
    try {
      const message = typeof event.message === 'string' && SAFE_MESSAGE.test(event.message)
        ? event.message.slice(0, 200)
        : null;
      await PurchaseOperationEvent.create({
        eventType: event.eventType,
        provider: event.provider || 'google',
        productType: event.productType || null,
        environment: event.environment || null,
        purchaseId: event.purchaseId || null,
        userId: event.userId || null,
        message,
        expiresAt: new Date(Date.now() + RETENTION_DAYS * 24 * 60 * 60 * 1000),
      });
    } catch (error) {
      // Operational telemetry must not interrupt purchase verification or fulfillment.
      console.error('[PurchaseOperations] Failed to persist a purchase event');
    }
  }

  async getMetrics() {
    const now = new Date();
    const lookback = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const staleFulfillment = new Date(now.getTime() - 2 * 60 * 1000);
    const [eventGroups, pending, verified, fulfilling, revoked] = await Promise.all([
      PurchaseOperationEvent.aggregate([
        { $match: { createdAt: { $gte: lookback } } },
        { $group: { _id: { eventType: '$eventType', provider: '$provider' }, count: { $sum: 1 } } },
      ]),
      DigitalPurchase.countDocuments({ status: 'pending', createdAt: { $lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) } }),
      DigitalPurchase.countDocuments({ status: 'verified', updatedAt: { $lt: staleFulfillment } }),
      DigitalPurchase.countDocuments({ status: 'fulfilling', fulfillmentLockAt: { $lt: staleFulfillment } }),
      DigitalPurchase.countDocuments({ status: 'revoked', updatedAt: { $gte: lookback } }),
    ]);
    const events = {};
    for (const group of eventGroups) {
      const key = group._id.eventType;
      events[key] = (events[key] || 0) + group.count;
    }
    return {
      windowDays: 30,
      events,
      aged: {
        pendingOver24Hours: pending,
        verifiedOver2Minutes: verified,
        fulfillmentLocksOver2Minutes: fulfilling,
      },
      revokedPurchases: revoked,
      generatedAt: now,
    };
  }
}

module.exports = new PurchaseOperationsService();
