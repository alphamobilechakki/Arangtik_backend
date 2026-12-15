const UserSubscription = require('../userSubscription.model');
const CoinPurchase = require('../coins/coinPurchase.model');
const coinService = require('../coins/coin.service');
const ApiError = require('../../../utils/apiError');

class PurchaseFulfillmentService {
  async fulfillSubscription(purchase, { startedAt, expiresAt, coinIdempotencyKey }) {
    if (!(startedAt instanceof Date) || Number.isNaN(startedAt.getTime())) {
      throw new ApiError(400, 'Verified subscription purchase start time is invalid');
    }
    if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) {
      throw new ApiError(400, 'Verified subscription purchase expiry is invalid');
    }

    const subscription = await UserSubscription.findOne({ _id: purchase.linkedSubscriptionId, userId: purchase.userId });
    if (!subscription) throw new ApiError(404, 'Subscription entitlement record was not found');
    const changesPlan = subscription.planCode !== purchase.productSnapshot.planCode ||
      subscription.durationMonths !== purchase.productSnapshot.durationMonths;
    const setFields = {
      status: expiresAt > new Date() ? 'active' : 'expired',
      startedAt: subscription.startedAt || startedAt,
      expiresAt,
      amountPaid: purchase.amountPaid || 0,
      currency: purchase.currency || subscription.currency,
      monthlyUsage: {
        laundryOrders: 0,
        cycleStartAt: startedAt,
        cycleEndAt: new Date(startedAt.getTime() + 30 * 24 * 60 * 60 * 1000),
      },
    };
    if (changesPlan) {
      setFields.planId = purchase.productRef;
      setFields.planCode = purchase.productSnapshot.planCode;
      setFields.planName = purchase.productSnapshot.planName;
      setFields.durationMonths = purchase.productSnapshot.durationMonths;
      setFields.planSnapshot = purchase.productSnapshot.planSnapshot;
      setFields.limitsSnapshot = purchase.productSnapshot.limits;
    }

    await UserSubscription.updateOne(
      {
        _id: subscription._id,
        userId: purchase.userId,
        $or: [{ expiresAt: null }, { expiresAt: { $lte: expiresAt } }],
      },
      { $set: setFields }
    );

    const subscriptionCoins = Number(purchase.productSnapshot?.limits?.coins || 0);
    if (subscriptionCoins > 0 && expiresAt > new Date() && coinIdempotencyKey) {
      await coinService.creditCoins(purchase.userId, {
        amount: subscriptionCoins,
        reason: `Subscription coins: ${purchase.productSnapshot.planName}`,
        referenceId: String(purchase._id),
        idempotencyKey: coinIdempotencyKey,
        metadata: {
          digitalPurchaseId: String(purchase._id),
          planCode: purchase.productSnapshot.planCode,
        },
      });
    }

    return UserSubscription.findById(subscription._id);
  }

  async fulfillCoinPurchase(purchase, { idempotencyKey, afterCredit = null }) {
    const coinPurchase = await CoinPurchase.findOne({ _id: purchase.linkedCoinPurchaseId, userId: purchase.userId });
    if (!coinPurchase) throw new ApiError(404, 'Coin purchase record was not found');
    const credit = await coinService.creditCoins(purchase.userId, {
      amount: purchase.productSnapshot.totalCoins,
      reason: `Purchased ${purchase.productSnapshot.name}`,
      referenceId: String(coinPurchase._id),
      idempotencyKey,
      metadata: {
        digitalPurchaseId: String(purchase._id),
        providerTransactionId: purchase.providerTransactionId,
        purchasedCoins: purchase.productSnapshot.coins,
        bonusCoins: purchase.productSnapshot.bonusCoins,
        amountPaid: purchase.amountPaid,
      },
    });
    if (coinPurchase.paymentStatus !== 'completed') {
      coinPurchase.paymentStatus = 'completed';
      coinPurchase.completedAt = new Date();
      await coinPurchase.save();
    }
    if (afterCredit) await afterCredit();
    return { walletBalance: credit.currentBalance, creditedCoins: credit.creditedAmount };
  }
}

module.exports = new PurchaseFulfillmentService();
