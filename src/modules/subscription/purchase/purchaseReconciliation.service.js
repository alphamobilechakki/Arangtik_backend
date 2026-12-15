const DigitalPurchase = require('./purchase.model');
const purchaseService = require('./purchase.service');
const purchaseOperations = require('./purchaseOperations.service');
const { decryptPurchaseProof } = require('./purchaseProofCrypto');
const { Environment: AppleEnvironment, verifyTransaction: verifyAppleTransaction } = require('./providers/apple.provider');
const googleProvider = require('./providers/google.provider');
const fulfillmentService = require('./fulfillment.service');
const { getRazorpayInstance } = require('../../../config/razorpay.config');
const UserSubscription = require('../userSubscription.model');
const CoinPurchase = require('../coins/coinPurchase.model');
const coinService = require('../coins/coin.service');
const subscriptionService = require('../subscription.service');
const ApiError = require('../../../utils/apiError');

const asDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

class PurchaseReconciliationService {
  async reconcile(purchaseId) {
    const purchase = await DigitalPurchase.findById(purchaseId).select('+providerProofEncrypted');
    if (!purchase) throw new ApiError(404, 'Digital purchase not found');
    if (!['verified', 'fulfilling'].includes(purchase.status)) {
      throw new ApiError(409, 'Only verified or stale fulfilling purchases can be reconciled');
    }
    const lockIsFresh = purchase.status === 'fulfilling' && purchase.fulfillmentLockAt &&
      purchase.fulfillmentLockAt > new Date(Date.now() - 2 * 60 * 1000);
    if (lockIsFresh) return { success: true, processing: true, purchaseId: String(purchase._id) };
    await purchaseOperations.record({
      eventType: 'reconciliation_attempt', provider: purchase.provider,
      productType: purchase.productType, environment: purchase.environment,
      purchaseId: purchase._id, userId: purchase.userId,
    });

    try {
      const proof = ['apple', 'google'].includes(purchase.provider)
        ? decryptPurchaseProof(purchase.providerProofEncrypted)
        : null;
      const result = purchase.provider === 'apple'
        ? await this.reconcileApple(purchase, proof)
        : purchase.provider === 'google'
          ? await this.reconcileGoogle(purchase, proof)
          : await this.reconcileRazorpay(purchase);
      await purchaseOperations.record({
        eventType: 'reconciliation_success', provider: purchase.provider,
        productType: purchase.productType, environment: purchase.environment,
        purchaseId: purchase._id, userId: purchase.userId,
      });
      return { success: true, ...result };
    } catch (error) {
      await purchaseOperations.record({
        eventType: 'reconciliation_failure', provider: purchase.provider,
        productType: purchase.productType, environment: purchase.environment,
        purchaseId: purchase._id, userId: purchase.userId,
      });
      throw error;
    }
  }

  async reconcileRazorpay(purchase) {
    if (!purchase.providerTransactionId || !purchase.providerOrderId) {
      throw new ApiError(409, 'Razorpay ledger record is missing its payment or order reference');
    }
    let payment;
    try {
      payment = await getRazorpayInstance().payments.fetch(purchase.providerTransactionId);
    } catch (error) {
      throw new ApiError(502, 'Unable to revalidate payment with Razorpay');
    }
    if (payment.status !== 'captured' || String(payment.order_id) !== String(purchase.providerOrderId)) {
      throw new ApiError(409, 'Razorpay does not report a captured payment for this order');
    }
    await purchaseService.markVerified(purchase._id, { purchasedAt: new Date(payment.created_at * 1000) });
    const result = await purchaseService.fulfillOnce(purchase._id, async (record) => {
      if (record.productType === 'subscription') {
        const subscription = await UserSubscription.findOne({ _id: record.linkedSubscriptionId, userId: record.userId });
        if (!subscription) throw new ApiError(404, 'Purchase subscription record was not found');
        if (subscription.status === 'pending') {
          subscription.razorpayPaymentId = payment.id;
          await subscription.save();
          return subscriptionService.activateSubscription(subscription);
        }
        if (subscription.status !== 'active') throw new ApiError(409, 'Subscription order is no longer pending');
        const coins = Number(subscription.limitsSnapshot?.coins ?? subscription.planSnapshot?.limits?.coins ?? 0);
        if (coins > 0) await coinService.creditCoins(subscription.userId, {
          amount: coins,
          reason: `Plan coins: ${subscription.planName}`,
          referenceId: `subscription:${subscription._id}`,
          idempotencyKey: `subscription-coins:${subscription._id}`,
          metadata: { subscriptionId: String(subscription._id), planCode: subscription.planCode },
        });
        return subscription;
      }
      const coinPurchase = await CoinPurchase.findOne({ _id: record.linkedCoinPurchaseId, userId: record.userId });
      if (!coinPurchase) throw new ApiError(404, 'Coin purchase record was not found');
      if (coinPurchase.paymentStatus !== 'completed') {
        coinPurchase.paymentStatus = 'completed';
        coinPurchase.paymentId = payment.id;
        coinPurchase.completedAt = new Date();
        await coinPurchase.save();
      }
      const credit = await coinService.creditCoins(record.userId, {
        amount: coinPurchase.totalCoins,
        reason: `Purchased ${coinPurchase.packageSnapshot?.name || 'Coin Package'}`,
        referenceId: String(coinPurchase._id),
        idempotencyKey: `coin-purchase:${coinPurchase._id}`,
        metadata: { paymentOrderId: purchase.providerOrderId, paymentId: payment.id, viaReconciliation: true },
      });
      return { purchase: coinPurchase, credit };
    });
    return { purchaseId: String(result.purchase?._id || purchase._id), alreadyProcessed: result.alreadyProcessed, processing: result.inProgress || false };
  }

  async reconcileApple(purchase, signedTransactionInfo) {
    const verified = await verifyAppleTransaction(signedTransactionInfo);
    const { transaction, environment } = verified;
    const expectedEnvironment = environment === AppleEnvironment.PRODUCTION ? 'production' : 'sandbox';
    if (expectedEnvironment !== purchase.environment || String(transaction.productId) !== String(purchase.providerProductId)) {
      throw new ApiError(409, 'Stored Apple proof does not match the purchase record');
    }
    if (transaction.revocationDate) {
      await purchaseService.markRevoked(purchase._id);
      throw new ApiError(409, 'Apple reports this purchase as revoked');
    }
    const transactionId = String(transaction.transactionId);
    if (purchase.providerTransactionId !== transactionId) {
      throw new ApiError(409, 'Stored Apple transaction identity does not match the ledger');
    }
    await purchaseService.markVerified(purchase._id, {
      expiresAt: asDate(transaction.expiresDate),
      purchasedAt: asDate(transaction.purchaseDate),
      amountPaid: Number.isFinite(transaction.price) ? transaction.price / 1000 : purchase.amountPaid,
      currency: transaction.currency || purchase.currency,
    });
    const result = await purchaseService.fulfillOnce(purchase._id, (record) => record.productType === 'subscription'
      ? fulfillmentService.fulfillSubscription(record, {
        startedAt: asDate(transaction.purchaseDate) || new Date(),
        expiresAt: asDate(transaction.expiresDate),
        coinIdempotencyKey: `apple-subscription:${transaction.originalTransactionId || transactionId}:${transactionId}`,
      })
      : fulfillmentService.fulfillCoinPurchase(record, {
        idempotencyKey: `apple-coin-purchase:${record.environment}:${transactionId}`,
      }));
    return { purchaseId: String(result.purchase?._id || purchase._id), alreadyProcessed: result.alreadyProcessed, processing: result.inProgress || false };
  }

  async reconcileGoogle(purchase, purchaseToken) {
    if (purchase.providerPurchaseTokenHash && googleProvider.hashPurchaseToken(purchaseToken) !== purchase.providerPurchaseTokenHash) {
      throw new ApiError(409, 'Stored Google token does not match the purchase record');
    }
    if (purchase.productType === 'subscription') {
      const details = await googleProvider.getSubscription(purchaseToken);
      const lineItem = details.lineItems?.find((item) => item.productId === purchase.providerProductId);
      const expiry = asDate(lineItem?.expiryTime);
      const environment = details.testPurchase ? 'test' : 'production';
      if (!lineItem || environment !== purchase.environment || !expiry || expiry <= new Date() ||
        !['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'SUBSCRIPTION_STATE_CANCELED'].includes(details.subscriptionState)) {
        throw new ApiError(409, 'Google Play does not report an active subscription entitlement');
      }
      const currentOrder = lineItem.latestSuccessfulOrderId || details.latestOrderId;
      if (!currentOrder) throw new ApiError(409, 'Google Play subscription has no successful order to reconcile');
      if (purchase.providerOrderId && currentOrder !== purchase.providerOrderId) {
        throw new ApiError(409, 'Current Google subscription order does not match this ledger entry');
      }
      await purchaseService.markVerified(purchase._id, { expiresAt: expiry, purchasedAt: asDate(details.startTime) });
      const result = await purchaseService.fulfillOnce(purchase._id, (record) => fulfillmentService.fulfillSubscription(record, {
        startedAt: asDate(details.startTime) || new Date(),
        expiresAt: expiry,
        coinIdempotencyKey: `google-subscription:${currentOrder}`,
      }));
      if (details.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING') {
        await googleProvider.acknowledgeSubscription(purchase.providerProductId, purchaseToken);
      }
      return { purchaseId: String(result.purchase?._id || purchase._id), alreadyProcessed: result.alreadyProcessed, processing: result.inProgress || false };
    }

    const details = await googleProvider.getProduct(purchase.providerProductId, purchaseToken);
    const environment = Number(details.purchaseType) === 0 ? 'test' : 'production';
    if (environment !== purchase.environment) throw new ApiError(409, 'Google Play product environment does not match the ledger');
    if (Number(details.purchaseState) !== 0 || (details.orderId && purchase.providerOrderId && details.orderId !== purchase.providerOrderId)) {
      throw new ApiError(409, 'Google Play does not report a completed matching coin purchase');
    }
    await purchaseService.markVerified(purchase._id, { purchasedAt: asDate(details.purchaseTimeMillis) });
    const result = await purchaseService.fulfillOnce(purchase._id, (record) => fulfillmentService.fulfillCoinPurchase(record, {
      idempotencyKey: `google-coin:${record.environment}:${record.providerPurchaseTokenHash}`,
      afterCredit: Number(details.consumptionState) === 0
        ? () => googleProvider.consumeProduct(purchase.providerProductId, purchaseToken)
        : null,
    }));
    return { purchaseId: String(result.purchase?._id || purchase._id), alreadyProcessed: result.alreadyProcessed, processing: result.inProgress || false };
  }
}

module.exports = new PurchaseReconciliationService();
