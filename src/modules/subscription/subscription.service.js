const crypto = require('crypto');
const SubscriptionPlan = require('./plan.model');
const UserSubscription = require('./userSubscription.model');
const ApiError = require('../../utils/apiError');
const coinService = require('./coins/coin.service');
const { getRazorpayInstance } = require('../../config/razorpay.config');
const { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = require('../../config/env.config');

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
  async getPublicPlans() {
    const plans = await SubscriptionPlan.find({ isActive: true }).sort({ displayOrder: 1 });
    return plans;
  }

  /**
   * Create Razorpay order for purchasing a plan
   */
  async createSubscriptionOrder(userId, { planCode, planId, durationMonths, includesJewellery = false }) {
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

    const priceInRupees = tier.price;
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

    // Create or update pending subscription record
    await UserSubscription.findOneAndUpdate(
      { userId, status: 'pending' },
      {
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
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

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

    const plan = await SubscriptionPlan.findById(userSub.planId);
    if (!plan) {
      throw new ApiError(404, 'Associated plan could not be found');
    }

    const now = new Date();
    // Expiration = now + (durationMonths * 30 days) or calendar months
    const expiresAt = new Date(now);
    expiresAt.setMonth(expiresAt.getMonth() + userSub.durationMonths);

    // End cycle for monthly rolling quotas
    const cycleEndAt = new Date(now);
    cycleEndAt.setDate(cycleEndAt.getDate() + 30);

    // Update subscription to ACTIVE with snapshots
    userSub.status = 'active';
    userSub.razorpayPaymentId = razorpayPaymentId;
    userSub.razorpaySignature = razorpaySignature;
    userSub.startedAt = now;
    userSub.expiresAt = expiresAt;

    // Snapshot the selected plan so later admin edits don't alter this purchase.
    userSub.planSnapshot = buildPlanSnapshot(plan);
    userSub.limitsSnapshot = userSub.planSnapshot.limits;

    userSub.monthlyUsage = {
      laundryOrders: 0,
      cycleStartAt: now,
      cycleEndAt,
    };

    await userSub.save();

    await grantSubscriptionCoins(userSub);

    return {
      success: true,
      subscription: userSub,
    };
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
        if (sub && sub.status === 'active') {
          await grantSubscriptionCoins(sub);
        } else if (sub && sub.status === 'pending') {
          const plan = await SubscriptionPlan.findById(sub.planId);
          if (plan) {
            const now = new Date();
            const expiresAt = new Date(now);
            expiresAt.setMonth(expiresAt.getMonth() + sub.durationMonths);

            sub.status = 'active';
            sub.razorpayPaymentId = paymentId;
            sub.startedAt = now;
            sub.expiresAt = expiresAt;
            sub.planSnapshot = buildPlanSnapshot(plan);
            sub.limitsSnapshot = sub.planSnapshot.limits;
            await sub.save();
            await grantSubscriptionCoins(sub);
          }
        }
      }
    }

    return { status: 'processed' };
  }
}

module.exports = new SubscriptionService();

