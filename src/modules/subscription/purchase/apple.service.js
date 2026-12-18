const crypto = require('crypto');
const User = require('../../auth/user.model');
const SubscriptionPlan = require('../plan.model');
const UserSubscription = require('../userSubscription.model');
const CoinPackage = require('../coins/coinPackage.model');
const CoinPurchase = require('../coins/coinPurchase.model');
const DigitalPurchase = require('./purchase.model');
const purchaseService = require('./purchase.service');
const fulfillmentService = require('./fulfillment.service');
const { encryptPurchaseProof } = require('./purchaseProofCrypto');
const purchaseOperations = require('./purchaseOperations.service');
const appleProvider = require('./providers/apple.provider');
const ApiError = require('../../../utils/apiError');
const { APPLE_IAP_ENABLED } = require('../../../config/env.config');

const asDate = (milliseconds) => (Number.isFinite(Number(milliseconds)) ? new Date(Number(milliseconds)) : null);
const appleEnvironmentName = (environment) => (environment === appleProvider.Environment.PRODUCTION ? 'production' : 'sandbox');

class ApplePurchaseService {
  assertTransactionProductType(productType, transactionType) {
    // Apple returns the public enum labels in its JWS payload, for example
    // "Consumable" and "Auto-Renewable Subscription". Normalize those labels
    // (and enum-style values from test/provider adapters) before comparing.
    const normalizedType = String(transactionType || '').trim().toUpperCase().replace(/[ -]+/g, '_');
    const allowedTypes = productType === 'subscription'
      ? ['AUTO_RENEWABLE', 'AUTO_RENEWABLE_SUBSCRIPTION']
      : productType === 'coin_pack'
        ? ['CONSUMABLE', 'NON_CONSUMABLE']
        : [];
    if (!allowedTypes.includes(normalizedType)) {
      throw new ApiError(400, 'Apple transaction product type does not match the configured catalogue item');
    }
  }

  async getOrCreateAccountToken(userId) {
    const user = await User.findById(userId).select('appleAppAccountToken');
    if (!user) throw new ApiError(404, 'User not found');
    if (user.appleAppAccountToken) return user.appleAppAccountToken;

    await User.updateOne(
      { _id: userId, appleAppAccountToken: { $exists: false } },
      { $set: { appleAppAccountToken: crypto.randomUUID() } }
    );
    const updated = await User.findById(userId).select('appleAppAccountToken');
    if (!updated?.appleAppAccountToken) throw new ApiError(500, 'Unable to create Apple account token');
    return updated.appleAppAccountToken;
  }

  async resolveProduct(productType, productId) {
    if (productType === 'subscription') {
      const plan = await SubscriptionPlan.findOne({
        isActive: true,
        'pricing.platforms.ios.productId': productId,
      });
      const tier = plan?.pricing?.find((entry) => entry.platforms?.ios?.productId === productId);
      if (plan && tier) return { productType, plan, tier };
      throw new ApiError(404, 'Active Apple subscription product is not configured');
    }

    if (productType === 'coin_pack') {
      const coinPackage = await CoinPackage.findOne({ isActive: true, 'platforms.ios.productId': productId });
      if (coinPackage) return { productType, coinPackage };
      throw new ApiError(404, 'Active Apple coin product is not configured');
    }

    throw new ApiError(400, 'productType must be subscription or coin_pack');
  }

  async findProductForNotification(productId) {
    const [plan, coinPackage] = await Promise.all([
      SubscriptionPlan.findOne({ isActive: true, 'pricing.platforms.ios.productId': productId }),
      CoinPackage.findOne({ isActive: true, 'platforms.ios.productId': productId }),
    ]);
    if (plan && coinPackage) throw new ApiError(409, 'Apple product ID maps to multiple catalogue products');
    if (plan) {
      const tier = plan.pricing.find((entry) => entry.platforms?.ios?.productId === productId);
      return tier ? { productType: 'subscription', plan, tier } : null;
    }
    if (coinPackage) return { productType: 'coin_pack', coinPackage };
    return null;
  }

  async verifyPurchase(userId, { productType, signedTransactionInfo }) {
    try {
      return await this.verifyPurchaseInternal(userId, { productType, signedTransactionInfo });
    } catch (error) {
      await purchaseOperations.record({ eventType: 'verification_failure', provider: 'apple', productType, userId });
      throw error;
    }
  }

  async verifyPurchaseInternal(userId, { productType, signedTransactionInfo }) {
    if (!APPLE_IAP_ENABLED) throw new ApiError(503, 'Apple purchases are currently disabled');
    const { transaction, environment } = await appleProvider.verifyTransaction(signedTransactionInfo);
    return this.processVerifiedTransaction({
      transaction,
      environment,
      expectedUserId: userId,
      expectedProductType: productType,
      signedTransactionInfo,
    });
  }

  async restorePurchases(userId, signedTransactions = []) {
    if (!Array.isArray(signedTransactions) || signedTransactions.length < 1 || signedTransactions.length > 50) {
      throw new ApiError(400, 'Provide between 1 and 50 signed subscription transactions to restore');
    }

    const results = [];
    for (const signedTransactionInfo of signedTransactions) {
      const { transaction, environment } = await appleProvider.verifyTransaction(signedTransactionInfo);
      const product = await this.findProductForNotification(transaction.productId);
      if (!product || product.productType !== 'subscription') continue;
      results.push(await this.processVerifiedTransaction({
        transaction,
        environment,
        expectedUserId: userId,
        expectedProductType: 'subscription',
        signedTransactionInfo,
      }));
    }

    const subscription = await UserSubscription.findOne({
      userId,
      status: 'active',
      expiresAt: { $gt: new Date() },
    }).sort({ expiresAt: -1 });
    return { processed: results.length, hasActiveSubscription: Boolean(subscription), subscription };
  }

  async processVerifiedTransaction({ transaction, environment, expectedUserId = null, expectedProductType = null, signedTransactionInfo = null }) {
    if (!transaction.transactionId || !transaction.productId) {
      throw new ApiError(400, 'Apple transaction is missing required transaction or product data');
    }

    const storeEnvironment = appleEnvironmentName(environment);
    let existing = await DigitalPurchase.findOne({
      provider: 'apple',
      environment: storeEnvironment,
      providerTransactionId: String(transaction.transactionId),
    });

    let userId = expectedUserId;
    let accountLinkedByChain = false;
    if (existing) {
      if (expectedUserId && String(existing.userId) !== String(expectedUserId)) {
        throw new ApiError(409, 'Apple transaction is already linked to another Arangtik account');
      }
      userId = existing.userId;
    } else if (transaction.originalTransactionId) {
      const chainPurchase = await DigitalPurchase.findOne({
        provider: 'apple',
        environment: storeEnvironment,
        providerOriginalTransactionId: String(transaction.originalTransactionId),
        productType: 'subscription',
      }).sort({ createdAt: -1 });
      if (chainPurchase) {
        if (expectedUserId && String(chainPurchase.userId) !== String(expectedUserId)) {
          throw new ApiError(409, 'Apple subscription is already linked to another Arangtik account');
        }
        userId = chainPurchase.userId;
        accountLinkedByChain = true;
      }
    }

    if (!userId && transaction.appAccountToken) {
      const owner = await User.findOne({ appleAppAccountToken: String(transaction.appAccountToken).toLowerCase() }).select('_id');
      userId = owner?._id;
    }
    if (!userId) throw new ApiError(403, 'Apple transaction is not linked to an Arangtik account');

    const user = await User.findById(userId).select('appleAppAccountToken');
    if (!user || (transaction.appAccountToken && user.appleAppAccountToken !== String(transaction.appAccountToken).toLowerCase())) {
      throw new ApiError(403, 'Apple account token does not match the signed-in Arangtik account');
    }
    if (!existing && !accountLinkedByChain && !transaction.appAccountToken) {
      throw new ApiError(403, 'Apple transaction has no Arangtik account binding');
    }

    const product = await this.resolveProduct(expectedProductType, transaction.productId);
    this.assertTransactionProductType(expectedProductType, transaction.type);
    if (transaction.revocationDate) throw new ApiError(409, 'Apple transaction has been revoked');

    if (!existing || (!existing.linkedSubscriptionId && !existing.linkedCoinPurchaseId)) {
      existing = await this.createPurchaseRecord({
        userId,
        transaction,
        product,
        environment: storeEnvironment,
      });
    }

    if (signedTransactionInfo) {
      await purchaseService.storeProviderProof(existing._id, encryptPurchaseProof(signedTransactionInfo));
    }

    await purchaseService.markVerified(existing._id, {
      providerTransactionId: String(transaction.transactionId),
      providerOriginalTransactionId: transaction.originalTransactionId ? String(transaction.originalTransactionId) : null,
      providerProductId: transaction.productId,
      purchasedAt: asDate(transaction.purchaseDate),
      expiresAt: asDate(transaction.expiresDate),
      amountPaid: Number.isFinite(transaction.price) ? transaction.price / 1000 : existing.amountPaid,
      currency: transaction.currency || existing.currency,
    });

    const result = await purchaseService.fulfillOnce(existing._id, async (purchase) => {
      if (purchase.productType === 'subscription') {
        return this.fulfillSubscription(purchase, transaction);
      }
      return this.fulfillCoinPurchase(purchase, transaction);
    });

    return {
      success: true,
      alreadyProcessed: result.alreadyProcessed,
      processing: result.inProgress || false,
      purchase: result.purchase,
      fulfillment: result.fulfillmentResult || null,
    };
  }

  async createPurchaseRecord({ userId, transaction, product, environment }) {
    let productSnapshot;
    let amountPaid = Number.isFinite(transaction.price) ? transaction.price / 1000 : 0;
    const currency = transaction.currency || 'USD';
    let previousPurchase = null;

    if (product.productType === 'subscription') {
      if (transaction.originalTransactionId) {
        previousPurchase = await DigitalPurchase.findOne({
          provider: 'apple',
          environment,
          providerOriginalTransactionId: String(transaction.originalTransactionId),
          productType: 'subscription',
        }).sort({ createdAt: -1 });
      }
      productSnapshot = {
        planCode: product.plan.code,
        planName: product.plan.name,
        durationMonths: product.tier.durationMonths,
        limits: product.plan.limits?.toObject?.() || product.plan.limits,
        planSnapshot: product.plan.toObject(),
      };
    } else {
      const pkg = product.coinPackage;
      const totalCoins = pkg.coins;
      const packageSnapshot = {
        name: pkg.name,
        coins: pkg.coins,
        price: amountPaid || pkg.platforms?.ios?.price || 0,
        currency: transaction.currency || pkg.platforms?.ios?.currency || 'INR',
        description: pkg.description || '',
      };
      productSnapshot = { name: pkg.name, coins: pkg.coins, totalCoins };
    }

    let digitalPurchase;
    try {
      digitalPurchase = await purchaseService.createPending({
        userId,
        productType: product.productType,
        productRef: product.productType === 'subscription' ? product.plan._id : product.coinPackage._id,
        productSnapshot,
        provider: 'apple',
        platform: 'ios',
        providerProductId: transaction.productId,
        providerTransactionId: String(transaction.transactionId),
        providerOriginalTransactionId: transaction.originalTransactionId ? String(transaction.originalTransactionId) : null,
        environment,
        amountPaid,
        currency,
        purchasedAt: asDate(transaction.purchaseDate),
        expiresAt: asDate(transaction.expiresDate),
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      digitalPurchase = await DigitalPurchase.findOne({
        provider: 'apple',
        environment,
        providerTransactionId: String(transaction.transactionId),
      });
      if (!digitalPurchase) throw error;
      if (String(digitalPurchase.userId) !== String(userId)) {
        throw new ApiError(409, 'Apple transaction is already linked to another Arangtik account');
      }
    }

    if (digitalPurchase.linkedSubscriptionId || digitalPurchase.linkedCoinPurchaseId) return digitalPurchase;

    if (product.productType === 'subscription') {
      if (previousPurchase && String(previousPurchase._id) === String(digitalPurchase._id)) {
        previousPurchase = await DigitalPurchase.findOne({
          _id: { $ne: digitalPurchase._id },
          provider: 'apple',
          environment,
          providerOriginalTransactionId: String(transaction.originalTransactionId),
          productType: 'subscription',
        }).sort({ createdAt: -1 });
      }
      let subscription = previousPurchase?.linkedSubscriptionId
        ? await UserSubscription.findOne({ _id: previousPurchase.linkedSubscriptionId, userId })
        : null;
      if (!subscription) {
        subscription = await UserSubscription.findOne({ digitalPurchaseId: digitalPurchase._id, userId });
      }
      if (!subscription) {
        try {
          subscription = await UserSubscription.create({
            digitalPurchaseId: digitalPurchase._id,
            userId,
            planId: product.plan._id,
            planCode: product.plan.code,
            planName: product.plan.name,
            planSnapshot: product.plan.toObject(),
            durationMonths: product.tier.durationMonths,
            includesJewellery: false,
            status: 'pending',
            amountPaid,
            currency: transaction.currency || product.tier.platforms?.ios?.currency || 'INR',
          });
        } catch (error) {
          if (error.code !== 11000) throw error;
          subscription = await UserSubscription.findOne({ digitalPurchaseId: digitalPurchase._id, userId });
          if (!subscription) throw error;
        }
      }
      digitalPurchase.linkedSubscriptionId = subscription._id;
    } else {
      const pkg = product.coinPackage;
      const totalCoins = pkg.coins;
      const paymentOrderId = `apple_${environment}_${transaction.transactionId}`;
      let coinPurchase = await CoinPurchase.findOne({ paymentOrderId, userId });
      if (!coinPurchase) {
        try {
          coinPurchase = await CoinPurchase.create({
            userId,
            packageId: pkg._id,
            packageSnapshot: {
              name: pkg.name,
              coins: pkg.coins,
              price: amountPaid || pkg.platforms?.ios?.price || 0,
              currency: transaction.currency || pkg.platforms?.ios?.currency || 'INR',
              description: pkg.description || '',
            },
            amount: amountPaid || pkg.platforms?.ios?.price || 0,
            currency: transaction.currency || pkg.platforms?.ios?.currency || 'INR',
            purchasedCoins: pkg.coins,
            totalCoins,
            paymentOrderId,
            paymentId: String(transaction.transactionId),
            paymentStatus: 'pending',
          });
        } catch (error) {
          if (error.code !== 11000) throw error;
          coinPurchase = await CoinPurchase.findOne({ paymentOrderId, userId });
          if (!coinPurchase) throw error;
        }
      }
      digitalPurchase.linkedCoinPurchaseId = coinPurchase._id;
    }

    await digitalPurchase.save();
    return digitalPurchase;
  }

  async fulfillSubscription(purchase, transaction) {
    const expiresAt = asDate(transaction.expiresDate);
    if (!expiresAt) throw new ApiError(400, 'Apple subscription transaction has no expiry date');
    return fulfillmentService.fulfillSubscription(purchase, {
      startedAt: asDate(transaction.purchaseDate) || new Date(),
      expiresAt,
      coinIdempotencyKey: `apple-subscription:${transaction.originalTransactionId || transaction.transactionId}:${transaction.transactionId}`,
    });
  }

  async fulfillCoinPurchase(purchase, transaction) {
    return fulfillmentService.fulfillCoinPurchase(purchase, {
      idempotencyKey: `apple-coin-purchase:${purchase.environment}:${transaction.transactionId}`,
    });
  }

  async handleNotification(signedPayload) {
    const { notification, environment, verifier } = await appleProvider.verifyNotification(signedPayload);
    const notificationType = notification.notificationType;
    if (notificationType === 'TEST') return { processed: true, notificationType };

    const grantEvents = new Set(['SUBSCRIBED', 'DID_RENEW', 'DID_RECOVER', 'OFFER_REDEEMED', 'ONE_TIME_CHARGE']);
    const lifecycleEvents = new Set(['EXPIRED', 'REFUND', 'REVOKE', 'DID_FAIL_TO_RENEW']);
    if (!grantEvents.has(notificationType) && !lifecycleEvents.has(notificationType)) {
      return { processed: true, ignored: true, notificationType };
    }

    const signedTransactionInfo = notification.data?.signedTransactionInfo;
    if (!signedTransactionInfo) return { processed: false, reason: 'Notification has no transaction data', notificationType };
    let transaction;
    try {
      transaction = await verifier.verifyAndDecodeTransaction(signedTransactionInfo);
    } catch (error) {
      throw new ApiError(400, 'Apple notification transaction signature verification failed');
    }
    const storeEnvironment = appleEnvironmentName(environment);
    const notificationId = notification.notificationUUID;
    const existing = await DigitalPurchase.findOne({
      provider: 'apple',
      environment: storeEnvironment,
      providerTransactionId: String(transaction.transactionId),
    });
    const chain = !existing && transaction.originalTransactionId
      ? await DigitalPurchase.findOne({
        provider: 'apple',
        environment: storeEnvironment,
        providerOriginalTransactionId: String(transaction.originalTransactionId),
        productType: 'subscription',
      }).sort({ createdAt: -1 })
      : null;
    const owner = existing || chain;

    if (notificationType === 'DID_FAIL_TO_RENEW' && notification.subtype === 'GRACE_PERIOD') {
      const signedRenewalInfo = notification.data?.signedRenewalInfo;
      if (!owner?.linkedSubscriptionId || !signedRenewalInfo) {
        throw new ApiError(503, 'Apple grace-period notification is missing linked purchase data');
      }
      let renewalInfo;
      try {
        renewalInfo = await verifier.verifyAndDecodeRenewalInfo(signedRenewalInfo);
      } catch (error) {
        throw new ApiError(400, 'Apple renewal information signature verification failed');
      }
      const graceExpiry = asDate(renewalInfo.gracePeriodExpiresDate);
      if (graceExpiry && graceExpiry > new Date()) {
        await UserSubscription.updateOne(
          { _id: owner.linkedSubscriptionId, expiresAt: { $lt: graceExpiry } },
          { $set: { status: 'active', expiresAt: graceExpiry } }
        );
      }
      if (notificationId && owner) {
        await DigitalPurchase.updateOne({ _id: owner._id }, { $addToSet: { notificationIds: notificationId } });
      }
      return { processed: true, notificationType, subtype: notification.subtype };
    }

    if (['EXPIRED', 'REFUND', 'REVOKE'].includes(notificationType)) {
      if (!owner) return { processed: false, reason: 'No linked purchase found for lifecycle notification', notificationType };
      if (notificationId) {
        const newlyRecorded = await DigitalPurchase.updateOne(
          { _id: owner._id, notificationIds: { $ne: notificationId } },
          { $addToSet: { notificationIds: notificationId } }
        );
        if (newlyRecorded.modifiedCount === 0) {
          await purchaseOperations.record({ eventType: 'duplicate_notification', provider: 'apple', productType: owner.productType, environment: storeEnvironment, purchaseId: owner._id, userId: owner.userId });
          return { processed: true, duplicate: true, notificationType };
        }
      }
      if (owner.productType === 'subscription' && owner.linkedSubscriptionId) {
        const currentSubscription = await UserSubscription.findById(owner.linkedSubscriptionId).select('expiresAt');
        const eventExpiry = asDate(transaction.expiresDate);
        const eventMatchesCurrentPeriod = !currentSubscription?.expiresAt || !eventExpiry ||
          currentSubscription.expiresAt <= eventExpiry;
        if (eventMatchesCurrentPeriod) {
          const expiryFilter = notificationType === 'EXPIRED'
            ? { expiresAt: { $lte: new Date() } }
            : {};
          await UserSubscription.updateOne(
            { _id: owner.linkedSubscriptionId, ...expiryFilter },
            {
              $set: {
                status: notificationType === 'EXPIRED' ? 'expired' : 'cancelled',
                ...(notificationType === 'EXPIRED' ? {} : { expiresAt: new Date() }),
              },
            }
          );
        }
      }
      if (notificationType !== 'EXPIRED') {
        const exactTransactionPurchase = String(owner.providerTransactionId) === String(transaction.transactionId);
        if (exactTransactionPurchase) await purchaseService.markRevoked(owner._id);
        if (exactTransactionPurchase && owner.productType === 'coin_pack') {
          await DigitalPurchase.updateOne(
            { _id: owner._id },
            { $set: { lastError: 'Apple refunded or revoked this coin purchase; wallet adjustment requires review.' } }
          );
        }
      }
      return {
        processed: true,
        notificationType,
        ...(owner.productType === 'coin_pack' ? { coinRefundRequiresReview: true } : {}),
      };
    }

    const product = await this.findProductForNotification(transaction.productId);
    if (!product) return { processed: false, reason: 'Store product is not mapped', notificationType };
    if (!owner && !transaction.appAccountToken) {
      return { processed: false, reason: 'Transaction has no Arangtik account binding', notificationType };
    }
    const userId = owner?.userId || (await User.findOne({
      appleAppAccountToken: String(transaction.appAccountToken).toLowerCase(),
    }).select('_id'))?._id;
    if (!userId) return { processed: false, reason: 'No Arangtik account matches the transaction', notificationType };

    const result = await this.processVerifiedTransaction({
      transaction,
      environment,
      expectedUserId: userId,
      expectedProductType: product.productType,
      signedTransactionInfo,
    });
    if (notificationId) {
      await DigitalPurchase.updateOne(
        { _id: result.purchase?._id },
        { $addToSet: { notificationIds: notificationId } }
      );
    }
    return { processed: true, notificationType, purchaseId: result.purchase?._id };
  }
}

module.exports = new ApplePurchaseService();
