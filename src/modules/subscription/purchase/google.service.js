const crypto = require('crypto');
const User = require('../../auth/user.model');
const SubscriptionPlan = require('../plan.model');
const UserSubscription = require('../userSubscription.model');
const CoinPackage = require('../coins/coinPackage.model');
const CoinPurchase = require('../coins/coinPurchase.model');
const DigitalPurchase = require('./purchase.model');
const purchaseService = require('./purchase.service');
const fulfillmentService = require('./fulfillment.service');
const googleProvider = require('./providers/google.provider');
const { encryptPurchaseProof } = require('./purchaseProofCrypto');
const purchaseOperations = require('./purchaseOperations.service');
const { GOOGLE_PLAY_ACCOUNT_ID_SECRET, GOOGLE_PLAY_BILLING_ENABLED } = require('../../../config/env.config');
const ApiError = require('../../../utils/apiError');

const asDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

class GooglePurchaseService {
  async getOrCreateAccountId(userId) {
    if (!GOOGLE_PLAY_ACCOUNT_ID_SECRET || GOOGLE_PLAY_ACCOUNT_ID_SECRET.length < 32) {
      throw new ApiError(503, 'Google Play account binding secret is not configured');
    }
    const current = await User.findById(userId).select('googlePlayObfuscatedAccountId');
    if (!current) throw new ApiError(404, 'User not found');
    if (current.googlePlayObfuscatedAccountId) return current.googlePlayObfuscatedAccountId;
    const obfuscatedId = crypto.createHmac('sha256', GOOGLE_PLAY_ACCOUNT_ID_SECRET).update(String(userId)).digest('hex');
    await User.updateOne({ _id: userId, googlePlayObfuscatedAccountId: { $exists: false } }, { $set: { googlePlayObfuscatedAccountId: obfuscatedId } });
    const updated = await User.findById(userId).select('googlePlayObfuscatedAccountId');
    if (!updated?.googlePlayObfuscatedAccountId) throw new ApiError(500, 'Unable to create Google Play account ID');
    return updated.googlePlayObfuscatedAccountId;
  }

  async resolveProduct(productType, productId) {
    if (productType === 'subscription') {
      const plan = await SubscriptionPlan.findOne({ isActive: true, 'pricing.platforms.android.productId': productId });
      const tier = plan?.pricing?.find((entry) => entry.platforms?.android?.productId === productId);
      if (plan && tier) return { productType, plan, tier };
    } else if (productType === 'coin_pack') {
      const coinPackage = await CoinPackage.findOne({ isActive: true, 'platforms.android.productId': productId });
      if (coinPackage) return { productType, coinPackage };
    }
    throw new ApiError(404, 'Active Google Play product is not configured');
  }

  async verifyPurchase(userId, { productType, productId, purchaseToken }) {
    try {
      return await this.verifyPurchaseInternal(userId, { productType, productId, purchaseToken });
    } catch (error) {
      await purchaseOperations.record({ eventType: 'verification_failure', provider: 'google', productType, userId });
      throw error;
    }
  }

  async verifyPurchaseInternal(userId, { productType, productId, purchaseToken }) {
    if (!GOOGLE_PLAY_BILLING_ENABLED) throw new ApiError(503, 'Google Play purchases are currently disabled');
    const product = await this.resolveProduct(productType, productId);
    const user = await User.findById(userId).select('googlePlayObfuscatedAccountId');
    const accountId = await this.getOrCreateAccountId(userId);
    if (user?.googlePlayObfuscatedAccountId && user.googlePlayObfuscatedAccountId !== accountId) {
      throw new ApiError(403, 'Google Play account binding does not match this account');
    }
    if (productType === 'subscription') {
      const details = await googleProvider.getSubscription(purchaseToken);
      const lineItem = details.lineItems?.find((item) => item.productId === productId);
      if (!lineItem) throw new ApiError(400, 'Google Play subscription product does not match the catalogue');
      const linkedToken = details.linkedPurchaseToken;
      const tokenHash = googleProvider.hashPurchaseToken(purchaseToken);
      const environment = details.testPurchase ? 'test' : 'production';
      let seed = await DigitalPurchase.findOne({ provider: 'google', environment, providerPurchaseTokenHash: tokenHash });
      if (!seed && linkedToken) {
        seed = await DigitalPurchase.findOne({ provider: 'google', environment, providerPurchaseTokenHash: googleProvider.hashPurchaseToken(linkedToken) });
      }
      const externalAccountId = details.externalAccountIdentifiers?.obfuscatedExternalAccountId;
      if (externalAccountId && externalAccountId !== accountId) throw new ApiError(409, 'Google Play purchase belongs to another Arangtik account');
      if (!seed && externalAccountId !== accountId) throw new ApiError(403, 'Google Play purchase is not bound to this Arangtik account');
      if (seed && String(seed.userId) !== String(userId)) throw new ApiError(409, 'Google Play purchase is already linked to another Arangtik account');
      return this.processSubscription({ userId, product, details, lineItem, purchaseToken, tokenHash, seed });
    }

    const details = await googleProvider.getProduct(productId, purchaseToken);
    if (Number(details.purchaseState) === 2) return { success: false, pending: true, message: 'Google Play purchase is pending' };
    if (Number(details.purchaseState) !== 0) throw new ApiError(409, 'Google Play product purchase is not completed');
    const storeAccountId = details.obfuscatedExternalAccountId;
    if (storeAccountId && storeAccountId !== accountId) throw new ApiError(409, 'Google Play purchase belongs to another Arangtik account');
    const tokenHash = googleProvider.hashPurchaseToken(purchaseToken);
    let purchase = await DigitalPurchase.findOne({ provider: 'google', environment: Number(details.purchaseType) === 0 ? 'test' : 'production', providerPurchaseTokenHash: tokenHash });
    if (purchase && String(purchase.userId) !== String(userId)) throw new ApiError(409, 'Google Play purchase is already linked to another Arangtik account');
    if (!purchase && Number(details.consumptionState) === 1) throw new ApiError(409, 'Google Play product was consumed before this server recorded fulfillment');
    if (!purchase && !storeAccountId) throw new ApiError(403, 'Google Play purchase is not bound to this Arangtik account');
    if (!purchase) purchase = await this.createCoinPurchase({ userId, product, details, purchaseToken, tokenHash });
    await purchaseService.storeProviderProof(purchase._id, encryptPurchaseProof(purchaseToken));
    await purchaseService.markVerified(purchase._id, {
      providerTransactionId: details.orderId || `token:${tokenHash}`,
      providerOrderId: details.orderId || `token:${tokenHash}`,
      providerProductId: productId,
      purchasedAt: asDate(details.purchaseTimeMillis),
    });
    return this.fulfillCoin(purchase, productId, purchaseToken, details);
  }

  async processSubscription({ userId, product, details, lineItem, purchaseToken, tokenHash, seed }) {
    const environment = details.testPurchase ? 'test' : 'production';
    const expiry = asDate(lineItem.expiryTime);
    const state = details.subscriptionState;
    if (!expiry) throw new ApiError(400, 'Google Play subscription has no valid expiry time');
    if (!['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'SUBSCRIPTION_STATE_CANCELED'].includes(state) || expiry <= new Date()) {
      if (seed?.linkedSubscriptionId) {
        await UserSubscription.updateOne({ _id: seed.linkedSubscriptionId, userId }, { $set: { status: expiry <= new Date() ? 'expired' : 'cancelled', ...(expiry <= new Date() ? {} : { expiresAt: new Date() }) } });
      }
      throw new ApiError(409, 'Google Play subscription is not currently entitled');
    }
    const orderId = lineItem.latestSuccessfulOrderId || details.latestOrderId;
    if (!orderId) throw new ApiError(400, 'Google Play subscription order ID is missing');
    let purchase = await purchaseService.getByOrder('google', environment, orderId);
    if (!purchase) {
      const plan = product.plan;
      const platformPrice = product.tier.platforms?.android;
      const productSnapshot = {
        planCode: plan.code,
        planName: plan.name,
        durationMonths: product.tier.durationMonths,
        limits: plan.limits?.toObject?.() || plan.limits,
        planSnapshot: plan.toObject(),
      };
      const amountPaid = platformPrice?.price ?? product.tier.price ?? 0;
      purchase = await purchaseService.createPending({
        userId,
        productType: 'subscription',
        productRef: plan._id,
        productSnapshot,
        provider: 'google',
        platform: 'android',
        providerProductId: product.tier.platforms.android.productId,
        providerOrderId: orderId,
        providerTransactionId: orderId,
        providerOriginalTransactionId: null,
        providerPurchaseTokenHash: seed?.providerPurchaseTokenHash === tokenHash ? null : tokenHash,
        environment,
        amountPaid,
        currency: platformPrice?.currency || 'INR',
        purchasedAt: asDate(details.startTime),
        expiresAt: expiry,
      }).catch(async (error) => {
        if (error.code !== 11000) throw error;
        return purchaseService.getByOrder('google', environment, orderId);
      });
      if (!purchase) throw new ApiError(409, 'Google Play subscription purchase could not be recorded');
      if (seed?.linkedSubscriptionId) purchase.linkedSubscriptionId = seed.linkedSubscriptionId;
      else {
        const subscription = await UserSubscription.create({
          digitalPurchaseId: purchase._id,
          userId,
          planId: plan._id,
          planCode: plan.code,
          planName: plan.name,
          planSnapshot: plan.toObject(),
          durationMonths: product.tier.durationMonths,
          status: 'pending',
          amountPaid,
          currency: platformPrice?.currency || 'INR',
        });
        purchase.linkedSubscriptionId = subscription._id;
      }
      await purchase.save();
    }
    if (String(purchase.userId) !== String(userId)) throw new ApiError(409, 'Google Play order is linked to another account');
    await purchaseService.storeProviderProof(purchase._id, encryptPurchaseProof(purchaseToken));
    await purchaseService.markVerified(purchase._id, { providerTransactionId: orderId, expiresAt: expiry, purchasedAt: asDate(details.startTime) });
    const result = await purchaseService.fulfillOnce(purchase._id, (record) => fulfillmentService.fulfillSubscription(record, {
      startedAt: asDate(details.startTime) || new Date(),
      expiresAt: expiry,
      coinIdempotencyKey: `google-subscription:${orderId}`,
    }));
    if (details.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING') {
      await googleProvider.acknowledgeSubscription(product.tier.platforms.android.productId, purchaseToken);
    }
    return { success: true, alreadyProcessed: result.alreadyProcessed, processing: result.inProgress || false, purchase: result.purchase, fulfillment: result.fulfillmentResult || null };
  }

  async createCoinPurchase({ userId, product, details, purchaseToken, tokenHash }) {
    const pkg = product.coinPackage;
    const environment = Number(details.purchaseType) === 0 ? 'test' : 'production';
    const price = pkg.platforms?.android?.price ?? pkg.price ?? 0;
    const currency = pkg.platforms?.android?.currency || pkg.currency || 'INR';
    const orderId = details.orderId || `google_${environment}_${tokenHash}`;
    let purchase;
    try {
      purchase = await purchaseService.createPending({
        userId, productType: 'coin_pack', productRef: pkg._id,
        productSnapshot: { name: pkg.name, coins: pkg.coins, bonusCoins: pkg.bonusCoins || 0, totalCoins: pkg.coins + (pkg.bonusCoins || 0) },
        provider: 'google', platform: 'android', providerProductId: product.coinPackage.platforms.android.productId,
        providerOrderId: orderId, providerTransactionId: orderId, providerPurchaseTokenHash: tokenHash,
        environment, amountPaid: price, currency, purchasedAt: asDate(details.purchaseTimeMillis),
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      purchase = await DigitalPurchase.findOne({ provider: 'google', environment, providerPurchaseTokenHash: tokenHash });
      if (!purchase) throw error;
    }
    if (!purchase.linkedCoinPurchaseId) {
      const paymentOrderId = `google_${environment}_${tokenHash}`;
      let coinPurchase = await CoinPurchase.findOne({ paymentOrderId, userId });
      if (!coinPurchase) coinPurchase = await CoinPurchase.create({
        userId, packageId: pkg._id,
        packageSnapshot: { name: pkg.name, coins: pkg.coins, bonusCoins: pkg.bonusCoins || 0, price, currency, description: pkg.description || '' },
        amount: price, currency, purchasedCoins: pkg.coins, bonusCoins: pkg.bonusCoins || 0,
        totalCoins: pkg.coins + (pkg.bonusCoins || 0), paymentOrderId, paymentId: orderId, paymentStatus: 'pending',
      });
      purchase.linkedCoinPurchaseId = coinPurchase._id;
      await purchase.save();
    }
    return purchase;
  }

  async fulfillCoin(purchase, productId, purchaseToken, details) {
    if (['pending', 'verified'].includes(purchase.status)) await purchaseService.markVerified(purchase._id);
    return purchaseService.fulfillOnce(purchase._id, (record) => fulfillmentService.fulfillCoinPurchase(record, {
      idempotencyKey: `google-coin:${record.environment}:${record.providerPurchaseTokenHash}`,
      afterCredit: Number(details.consumptionState) === 0 ? () => googleProvider.consumeProduct(productId, purchaseToken) : null,
    })).then((result) => ({ success: true, alreadyProcessed: result.alreadyProcessed, processing: result.inProgress || false, purchase: result.purchase, fulfillment: result.fulfillmentResult || null }));
  }

  async handleNotification(authorization, body) {
    await googleProvider.verifyRtdnPushAuthorization(authorization);
    const data = googleProvider.decodeRtdnMessage(body);
    const notificationId = body.message.messageId || body.messageId;
    if (notificationId && await DigitalPurchase.exists({ provider: 'google', notificationIds: notificationId })) {
      await purchaseOperations.record({ eventType: 'duplicate_notification', provider: 'google' });
      return { processed: true, duplicate: true };
    }
    if (data.testNotification) return { processed: true, test: true };
    if (data.subscriptionNotification) {
      const { purchaseToken, subscriptionId } = data.subscriptionNotification;
      const notificationType = Number(data.subscriptionNotification.notificationType);
      const details = await googleProvider.getSubscription(purchaseToken);
      const tokenHash = googleProvider.hashPurchaseToken(purchaseToken);
      const seed = await DigitalPurchase.findOne({ provider: 'google', providerPurchaseTokenHash: tokenHash });
      if (!seed) return { processed: false, reason: 'No linked Google Play subscription purchase found' };
      if (notificationId && seed.notificationIds.includes(notificationId)) return { processed: true, duplicate: true };
      if ([5, 10, 12, 13].includes(notificationType)) {
        const expiry = asDate(details.lineItems?.find((item) => item.productId === subscriptionId)?.expiryTime);
        if (seed.linkedSubscriptionId) {
          await UserSubscription.updateOne(
            { _id: seed.linkedSubscriptionId, userId: seed.userId },
            { $set: { status: notificationType === 13 || (expiry && expiry <= new Date()) ? 'expired' : 'cancelled', expiresAt: notificationType === 13 || (expiry && expiry <= new Date()) ? (expiry || new Date()) : new Date() } }
          );
        }
        if (notificationType === 12) await purchaseService.markRevoked(seed._id);
        if (notificationId) await DigitalPurchase.updateOne({ _id: seed._id }, { $addToSet: { notificationIds: notificationId } });
        return { processed: true, notificationType };
      }
      const lineItem = details.lineItems?.find((item) => item.productId === subscriptionId);
      const product = await this.resolveProduct('subscription', subscriptionId);
      if (!lineItem) return { processed: true, ignored: true, reason: 'No matching subscription line item' };
      const result = await this.processSubscription({ userId: seed.userId, product, details, lineItem, purchaseToken, tokenHash, seed });
      if (notificationId) await DigitalPurchase.updateOne({ _id: result.purchase?._id }, { $addToSet: { notificationIds: notificationId } });
      return { processed: true, purchaseId: result.purchase?._id };
    }
    if (data.oneTimeProductNotification) {
      const { purchaseToken, sku } = data.oneTimeProductNotification;
      if ([3, 12, 13].includes(Number(data.oneTimeProductNotification.notificationType))) return { processed: true, ignored: true };
      const notificationType = Number(data.oneTimeProductNotification.notificationType);
      const tokenHash = googleProvider.hashPurchaseToken(purchaseToken);
      const knownPurchase = await DigitalPurchase.findOne({ provider: 'google', providerPurchaseTokenHash: tokenHash });
      if (notificationType === 2) {
        if (knownPurchase) {
          await purchaseService.markRevoked(knownPurchase._id);
          await DigitalPurchase.updateOne({ _id: knownPurchase._id }, { $set: { lastError: 'Google Play canceled this coin purchase; wallet adjustment requires review.' }, ...(notificationId ? { $addToSet: { notificationIds: notificationId } } : {}) });
        }
        return { processed: Boolean(knownPurchase), coinRefundRequiresReview: Boolean(knownPurchase) };
      }
      if (notificationId && knownPurchase?.notificationIds.includes(notificationId)) return { processed: true, duplicate: true };
      const product = await this.resolveProduct('coin_pack', sku);
      const details = await googleProvider.getProduct(sku, purchaseToken);
      const existing = knownPurchase;
      if (!existing) return { processed: false, reason: 'No linked Google Play coin purchase found' };
      if (notificationId && existing.notificationIds.includes(notificationId)) return { processed: true, duplicate: true };
      if ([1, 2].includes(Number(data.oneTimeProductNotification.notificationType))) {
        await purchaseService.markRevoked(existing._id);
        await DigitalPurchase.updateOne({ _id: existing._id }, { $set: { lastError: 'Google Play voided this coin purchase; wallet adjustment requires review.' } });
        return { processed: true, coinRefundRequiresReview: true };
      }
      const result = await this.verifyPurchase(existing.userId, { productType: 'coin_pack', productId: sku, purchaseToken });
      if (notificationId) await DigitalPurchase.updateOne({ _id: existing._id }, { $addToSet: { notificationIds: notificationId } });
      return { processed: true, product: product.coinPackage.name, purchaseId: result.purchase?._id };
    }
    if (data.voidedPurchaseNotification) {
      const tokenHash = googleProvider.hashPurchaseToken(data.voidedPurchaseNotification.purchaseToken);
      const existing = await DigitalPurchase.findOne({ provider: 'google', providerPurchaseTokenHash: tokenHash });
      if (existing) {
        if (notificationId && existing.notificationIds.includes(notificationId)) return { processed: true, duplicate: true };
        await purchaseService.markRevoked(existing._id);
        await DigitalPurchase.updateOne({ _id: existing._id }, {
          ...(existing.productType === 'coin_pack' ? { $set: { lastError: 'Google Play voided this coin purchase; wallet adjustment requires review.' } } : {}),
          ...(notificationId ? { $addToSet: { notificationIds: notificationId } } : {}),
        });
      }
      return { processed: Boolean(existing), coinRefundRequiresReview: existing?.productType === 'coin_pack' };
    }
    return { processed: true, ignored: true };
  }
}

module.exports = new GooglePurchaseService();
