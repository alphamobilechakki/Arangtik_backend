const crypto = require('crypto');
const SubscriptionPlan = require('./plan.model');
const UserSubscription = require('./userSubscription.model');
const ApiError = require('../../utils/apiError');
const coinService = require('./coins/coin.service');
const { getRazorpayInstance } = require('../../config/razorpay.config');
const { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = require('../../config/env.config');
const purchaseService = require('./purchase/purchase.service');
const { normalizePlatform, selectPlanPlatform } = require('./catalog/platformCatalog');

const getRazorpayEnvironment = () => (RAZORPAY_KEY_ID.startsWith('rzp_live_') ? 'production' : 'test');

const grantSubscriptionCoins = async (subscription) => {
  const coins = Number(subscription.limitsSnapshot?.coins ?? subscription.planSnapshot?.limits?.coins ?? 0);
  if (coins <= 0) return null;
  return coinService.creditCoins(subscription.userId, {
    amount: coins,
    reason: `Plan coins: ${subscription.planName}`,
    referenceId: `subscription:${subscription._id}`,
    idempotencyKey: `subscription-coins:${subscription._id}`,
    metadata: { subscriptionId: String(subscription._id), planCode: subscription.planCode },
  });
};

const buildPlanSnapshot = (plan) => ({
  code: plan.code,
  name: plan.name,
  description: plan.description,
  displayOrder: plan.displayOrder,
  isPopular: plan.isPopular,
  pricing: plan.pricing?.map((price) => price.toObject ? price.toObject() : price) || [],
  limits: plan.limits?.toObject ? plan.limits.toObject() : plan.limits,
  isActive: plan.isActive,
});

class SubscriptionService {
  /**
   * Get active subscription plans for user/public display
   */
  async getPublicPlans(requestedPlatform) {
    const platform = normalizePlatform(requestedPlatform);
    const plans = await SubscriptionPlan.find({ isActive: true }).sort({ displayOrder: 1 });
    if (!platform) return plans;
    return plans.map((plan) => selectPlanPlatform(plan, platform)).filter(Boolean);
  }

  /**
   * Create Razorpay order for purchasing a plan
   */
  async createSubscriptionOrder(userId, { planCode, planId, durationMonths, includesJewellery = false, platform }) {
    if ((!planCode && !planId) || !durationMonths) {
      throw new ApiError(400, 'Plan code (or planId) and duration (in months) are required');
    }

    const duration = parseInt(durationMonths, 10);
    if (isNaN(duration) || ![1, 3, 6, 12].includes(duration)) {
      throw new ApiError(400, 'Duration must be 1, 3, 6, or 12 months');
    }

    let plan = null;
    if (planId) {
      plan = await SubscriptionPlan.findOne({ _id: planId, isActive: true });
    }
    if (!plan && planCode) {
      plan = await SubscriptionPlan.findOne({
        code: String(planCode).toLowerCase().trim(),
        isActive: true,
      });
    }
    if (!plan) {
      throw new ApiError(404, `Active plan '${planCode || planId}' not found`);
    }

    // Find price matching duration
    const tier = plan.pricing.find((p) => p.durationMonths === duration);
    if (!tier) {
      throw new ApiError(400, `Pricing tier for ${duration} months not configured for ${plan.name} plan`);
    }

    const normalizedPlatform = normalizePlatform(platform);
    const priceInRupees = normalizedPlatform
      ? tier.platforms?.[normalizedPlatform]?.price
      : (tier.price ?? tier.platforms?.android?.price ?? tier.platforms?.ios?.price);
    if (priceInRupees === undefined || priceInRupees === null || priceInRupees <= 0) {
      throw new ApiError(400, 'Invalid price configured for selected tier');
    }

    // Amount in paise for Razorpay (1 INR = 100 paise)
    const amountInPaise = Math.round(priceInRupees * 100);

    const razorpay = getRazorpayInstance();
    const shortReceipt = `sub_${String(userId).slice(-6)}_${Date.now().toString().slice(-6)}`;

    let order;
    try {
      order = await razorpay.orders.create({
        amount: amountInPaise,
        currency: 'INR',
        receipt: shortReceipt,
        notes: {
          userId: String(userId),
          planCode: plan.code,
          durationMonths: String(duration),
          includesJewellery: String(includesJewellery),
        },
      });
    } catch (rzpErr) {
      console.error('[Razorpay Order Creation Failed]:', JSON.stringify(rzpErr, null, 2));
      const rzpDescription =
        rzpErr?.error?.description ||
        rzpErr?.error?.reason ||
        rzpErr?.error?.message ||
        rzpErr?.message ||
        'Unable to create order';
      throw new ApiError(500, `Payment gateway error: ${rzpDescription}`);
    }

    // Keep each order attached to its own pending entitlement record.
    const subscription = await UserSubscription.create({
      userId,
      planId: plan._id,
      planCode: plan.code,
      planName: plan.name,
      planSnapshot: buildPlanSnapshot(plan),
      durationMonths: duration,
      includesJewellery: Boolean(includesJewellery),
      status: 'pending',
      razorpayOrderId: order.id,
      amountPaid: priceInRupees,
      currency: 'INR',
    });

    await purchaseService.createPending({
      userId,
      productType: 'subscription',
      productRef: plan._id,
      productSnapshot: {
        planCode: plan.code,
        planName: plan.name,
        durationMonths: duration,
        limits: plan.limits?.toObject?.() || plan.limits,
        planSnapshot: buildPlanSnapshot(plan),
      },
      provider: 'razorpay',
      platform: 'web',
      providerProductId: `${plan.code}_${duration}m`,
      providerOrderId: order.id,
      environment: getRazorpayEnvironment(),
      amountPaid: priceInRupees,
      currency: 'INR',
      linkedSubscriptionId: subscription._id,
    });

    return {
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: RAZORPAY_KEY_ID,
      plan: {
        code: plan.code,
        name: plan.name,
        durationMonths: duration,
        includesJewellery,
        priceInRupees,
      },
    };
  }

  /**
   * Verify Razorpay Payment Signature and activate user subscription
   */
  async verifyAndActivateSubscription(userId, { razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      throw new ApiError(400, 'Order ID, Payment ID, and Signature are required');
    }

    // Verify HMAC-SHA256 signature
    const generatedSignature = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(`${razorpayOrderId}|${razorpayPaymentId}`)
      .digest('hex');

    if (generatedSignature !== razorpaySignature) {
      throw new ApiError(400, 'Invalid payment signature. Verification failed');
    }

    const digitalPurchase = await purchaseService.getByOrder(
      'razorpay', getRazorpayEnvironment(), razorpayOrderId, userId
    );
    if (digitalPurchase) {
      await purchaseService.markVerified(digitalPurchase._id, {
        providerTransactionId: razorpayPaymentId,
        purchasedAt: new Date(),
      });
      const result = await purchaseService.fulfillOnce(digitalPurchase._id, async (purchase) => {
        const userSub = await UserSubscription.findOne({
          _id: purchase.linkedSubscriptionId,
          userId: purchase.userId,
          razorpayOrderId: purchase.providerOrderId,
        });
        if (!userSub) throw new ApiError(404, 'Purchase subscription record was not found');
        if (userSub.status === 'active') {
          await grantSubscriptionCoins(userSub);
          return userSub;
        }
        if (userSub.status !== 'pending') throw new ApiError(409, 'Subscription order is no longer pending');
        userSub.razorpayPaymentId = razorpayPaymentId;
        userSub.razorpaySignature = razorpaySignature;
        return this.activateSubscription(userSub);
      });
      return {
        success: true,
        alreadyProcessed: result.alreadyProcessed,
        processing: result.inProgress || false,
        subscription: result.fulfillmentResult || await UserSubscription.findById(digitalPurchase.linkedSubscriptionId),
      };
    }

    // Locate the pending subscription record
    const userSub = await UserSubscription.findOne({
      userId,
      razorpayOrderId,
    });

    if (!userSub) {
      throw new ApiError(404, 'No pending subscription found for this order');
    }

    if (userSub.status === 'active') {
      await grantSubscriptionCoins(userSub);
      return { success: true, alreadyProcessed: true, subscription: userSub };
    }
    if (userSub.status !== 'pending') throw new ApiError(409, 'Subscription order is no longer pending');

    userSub.razorpayPaymentId = razorpayPaymentId;
    userSub.razorpaySignature = razorpaySignature;
    await this.activateSubscription(userSub);

    return {
      success: true,
      subscription: userSub,
    };
  }

  async activateSubscription(userSub) {
    const now = new Date();
    const expiresAt = new Date(now);
    expiresAt.setMonth(expiresAt.getMonth() + userSub.durationMonths);
    const cycleEndAt = new Date(now);
    cycleEndAt.setDate(cycleEndAt.getDate() + 30);

    let planSnapshot = userSub.planSnapshot;
    if (!planSnapshot?.limits) {
      const plan = await SubscriptionPlan.findById(userSub.planId);
      if (!plan) throw new ApiError(404, 'Associated plan could not be found');
      planSnapshot = buildPlanSnapshot(plan);
    }
    const activeSubscription = await UserSubscription.findOneAndUpdate(
      { _id: userSub._id, status: 'pending' },
      {
        $set: {
          status: 'active',
          startedAt: now,
          expiresAt,
          ...(userSub.razorpayPaymentId ? { razorpayPaymentId: userSub.razorpayPaymentId } : {}),
          ...(userSub.razorpaySignature ? { razorpaySignature: userSub.razorpaySignature } : {}),
          planSnapshot,
          limitsSnapshot: planSnapshot.limits,
          monthlyUsage: { laundryOrders: 0, cycleStartAt: now, cycleEndAt },
        },
      },
      { new: true, runValidators: true }
    );
    if (!activeSubscription) {
      const current = await UserSubscription.findById(userSub._id);
      if (current?.status !== 'active') throw new ApiError(409, 'Subscription is no longer pending');
      await grantSubscriptionCoins(current);
      return current;
    }
    await grantSubscriptionCoins(activeSubscription);
    return activeSubscription;
  }

  /**
   * Retrieve current active user subscription with real-time usage stats
   */
  async getMySubscription(userId) {
    const sub = await UserSubscription.findOne({
      userId,
      status: 'active',
      expiresAt: { $gt: new Date() },
    }).populate('planId');

    if (!sub) {
      return {
        hasActiveSubscription: false,
        subscription: null,
      };
    }

    // Check if 30-day monthly rolling quota cycle needs reset
    const now = new Date();
    if (sub.monthlyUsage?.cycleEndAt && now > sub.monthlyUsage.cycleEndAt) {
      const nextCycleEnd = new Date(now);
      nextCycleEnd.setDate(nextCycleEnd.getDate() + 30);
      sub.monthlyUsage = {
        laundryOrders: 0,
        cycleStartAt: now,
        cycleEndAt: nextCycleEnd,
      };
      await sub.save();
    }

    return {
      hasActiveSubscription: true,
      subscription: sub,
    };
  }

  /**
   * Process Razorpay Server Webhooks (e.g. payment.captured)
   */
  async processRazorpayWebhook(webhookBody, signature) {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (webhookSecret && signature) {
      const expectedSignature = crypto
        .createHmac('sha256', webhookSecret)
        .update(JSON.stringify(webhookBody))
        .digest('hex');

      if (expectedSignature !== signature) {
        throw new ApiError(400, 'Invalid webhook signature');
      }
    }

    const event = webhookBody.event;
    if (event === 'payment.captured' || event === 'order.paid') {
      const paymentEntity = webhookBody.payload?.payment?.entity;
      const orderId = paymentEntity?.order_id;
      const paymentId = paymentEntity?.id;

      if (orderId && paymentId) {
        const sub = await UserSubscription.findOne({ razorpayOrderId: orderId });
        const digitalPurchase = await purchaseService.getByOrder(
          'razorpay', getRazorpayEnvironment(), orderId
        );
        if (digitalPurchase) {
          await purchaseService.markVerified(digitalPurchase._id, {
            providerTransactionId: paymentId,
            purchasedAt: new Date(),
          });
          await purchaseService.fulfillOnce(digitalPurchase._id, async (purchase) => {
            const linkedSub = await UserSubscription.findById(purchase.linkedSubscriptionId);
            if (!linkedSub) throw new ApiError(404, 'Purchase subscription record was not found');
            if (linkedSub.status === 'active') {
              await grantSubscriptionCoins(linkedSub);
              return linkedSub;
            }
            if (linkedSub.status !== 'pending') return linkedSub;
            linkedSub.razorpayPaymentId = paymentId;
            return this.activateSubscription(linkedSub);
          });
        } else if (sub && sub.status === 'active') {
          await grantSubscriptionCoins(sub);
        } else if (sub && sub.status === 'pending') {
          sub.razorpayPaymentId = paymentId;
          await this.activateSubscription(sub);
        }
      }
    }

    return { status: 'processed' };
  }
}

module.exports = new SubscriptionService();

