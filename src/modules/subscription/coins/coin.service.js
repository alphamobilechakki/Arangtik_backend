const crypto = require('crypto');
const mongoose = require('mongoose');
const CoinPackage = require('./coinPackage.model');
const CoinPurchase = require('./coinPurchase.model');
const CoinTransaction = require('./coinTransaction.model');
const CoinActionPrice = require('./coinActionPrice.model');
const { DEFAULT_ACTION_PRICES } = require('./coinActionPrice.constants');
const User = require('../../auth/user.model');
const ApiError = require('../../../utils/apiError');
const { getRazorpayInstance } = require('../../../config/razorpay.config');
const { normalizePlatform, selectCoinPackagePlatform } = require('../catalog/platformCatalog');
const { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = require('../../../config/env.config');
const purchaseService = require('../purchase/purchase.service');

const getRazorpayEnvironment = () => (RAZORPAY_KEY_ID.startsWith('rzp_live_') ? 'production' : 'test');

class CoinService {
  async getActionPrices() {
    await Promise.all(Object.entries(DEFAULT_ACTION_PRICES).map(([action, coins]) => CoinActionPrice.updateOne(
      { action },
      { $setOnInsert: { action, coins, isActive: true } },
      { upsert: true }
    )));
    const rows = await CoinActionPrice.find({ isActive: true }).select('action coins').lean();
    return rows.reduce((prices, row) => ({ ...prices, [row.action]: row.coins }), {});
  }

  async setActionPrice(action, coins) {
    if (DEFAULT_ACTION_PRICES[action] === undefined) throw new ApiError(400, 'Unsupported coin action');
    const price = Number(coins);
    if (!Number.isInteger(price) || price < 0) throw new ApiError(400, 'Coin price must be a non-negative integer');
    return CoinActionPrice.findOneAndUpdate(
      { action },
      { $set: { coins: price, isActive: true } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    );
  }

  async chargeAction(userId, { action, referenceId = null, metadata = {} }) {
    const defaultCoins = DEFAULT_ACTION_PRICES[action];
    if (defaultCoins === undefined) throw new ApiError(400, 'Unsupported coin action');
    const price = await CoinActionPrice.findOneAndUpdate(
      { action },
      { $setOnInsert: { action, coins: defaultCoins, isActive: true } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    if (!price?.isActive) throw new ApiError(503, `Coin price for ${action} is not configured`);
    if (price.coins === 0) return { debitedAmount: 0, remainingBalance: (await User.findById(userId).select('wallet'))?.wallet || 0 };
    return this.debitCoins(userId, {
      amount: price.coins,
      reason: action === 'suggestion' ? 'AI outfit suggestion' : 'AI try-on image generation',
      referenceId,
      metadata: { ...metadata, action, configuredPrice: price.coins },
    });
  }

  /**
   * Get active coin packages for user display
   */
  async getActivePackages(requestedPlatform) {
    const platform = normalizePlatform(requestedPlatform);
    const packages = await CoinPackage.find({ isActive: true }).sort({ coins: 1 });
    if (!platform) return packages;
    return packages
      .map((coinPackage) => selectCoinPackagePlatform(coinPackage, platform))
      .filter(Boolean)
      .sort((left, right) => (left.price ?? Number.MAX_SAFE_INTEGER) - (right.price ?? Number.MAX_SAFE_INTEGER) || left.coins - right.coins);
  }

  /**
   * Create Razorpay payment order for a coin package purchase
   */
  async createCoinOrder(userId, { packageId, platform }) {
    if (!packageId) {
      throw new ApiError(400, 'Package ID is required');
    }

    const pkg = await CoinPackage.findOne({ _id: packageId, isActive: true });
    if (!pkg) {
      throw new ApiError(404, 'Active coin package not found');
    }

    const normalizedPlatform = normalizePlatform(platform);
    const platformMapping = normalizedPlatform
      ? pkg.platforms?.[normalizedPlatform]
      : (pkg.platforms?.android?.price !== undefined ? pkg.platforms.android : pkg.platforms?.ios);
    const pkgPrice = platformMapping?.price ?? pkg.price;
    const pkgCurrency = platformMapping?.currency || pkg.currency || 'INR';

    if (pkgPrice === undefined || pkgPrice === null || pkgPrice <= 0) {
      throw new ApiError(400, 'Invalid price for selected coin package');
    }

    // Razorpay amount in paise (1 INR = 100 paise)
    const amountInPaise = Math.round(pkgPrice * 100);
    const shortReceipt = `coin_${String(userId).slice(-6)}_${Date.now().toString().slice(-6)}`;

    const razorpay = getRazorpayInstance();
    let order;

    try {
      order = await razorpay.orders.create({
        amount: amountInPaise,
        currency: pkgCurrency,
        receipt: shortReceipt,
        notes: {
          userId: String(userId),
          packageId: String(pkg._id),
          packageName: pkg.name,
          coins: String(pkg.coins),
          bonusCoins: String(pkg.bonusCoins || 0),
          type: 'coin_package_purchase',
        },
      });
    } catch (rzpErr) {
      console.error('[Razorpay Coin Order Creation Failed]:', JSON.stringify(rzpErr, null, 2));
      const rzpDescription =
        rzpErr?.error?.description ||
        rzpErr?.error?.reason ||
        rzpErr?.error?.message ||
        rzpErr?.message ||
        'Unable to create order';
      throw new ApiError(500, `Payment gateway error: ${rzpDescription}`);
    }

    const totalCoins = pkg.coins + (pkg.bonusCoins || 0);

    // Create pending purchase record
    const purchase = await CoinPurchase.create({
      userId,
      packageId: pkg._id,
      packageSnapshot: {
        name: pkg.name,
        coins: pkg.coins,
        bonusCoins: pkg.bonusCoins || 0,
        price: pkgPrice,
        currency: pkgCurrency,
        description: pkg.description || '',
      },
      amount: pkgPrice,
      currency: pkgCurrency,
      purchasedCoins: pkg.coins,
      bonusCoins: pkg.bonusCoins || 0,
      totalCoins,
      paymentOrderId: order.id,
      paymentStatus: 'pending',
    });

    await purchaseService.createPending({
      userId,
      productType: 'coin_pack',
      productRef: pkg._id,
      productSnapshot: {
        name: pkg.name,
        coins: pkg.coins,
        bonusCoins: pkg.bonusCoins || 0,
        totalCoins,
      },
      provider: 'razorpay',
      platform: 'web',
      providerProductId: String(pkg._id),
      providerOrderId: order.id,
      environment: getRazorpayEnvironment(),
      amountPaid: pkgPrice,
      currency: pkgCurrency,
      linkedCoinPurchaseId: purchase._id,
    });

    return {
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: RAZORPAY_KEY_ID,
      package: {
        id: pkg._id,
        name: pkg.name,
        coins: pkg.coins,
        bonusCoins: pkg.bonusCoins || 0,
        totalCoins,
        price: pkgPrice,
        currency: pkgCurrency,
      },
      purchaseId: purchase._id,
    };
  }

  /**
   * Verify Razorpay Payment Signature and credit coins to user's wallet
   * Idempotent: safe against duplicate calls
   */
  async verifyAndCreditCoinPurchase(
    userId,
    { razorpayOrderId, razorpayPaymentId, razorpaySignature, paymentOrderId, paymentId, signature }
  ) {
    const orderId = razorpayOrderId || paymentOrderId;
    const pmtId = razorpayPaymentId || paymentId;
    const sig = razorpaySignature || signature;

    if (!orderId || !pmtId || !sig) {
      throw new ApiError(400, 'Order ID, Payment ID, and Signature are required');
    }

    // Verify HMAC-SHA256 signature
    const generatedSignature = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${pmtId}`)
      .digest('hex');

    if (generatedSignature !== sig) {
      throw new ApiError(400, 'Invalid payment signature. Verification failed');
    }

    const digitalPurchase = await purchaseService.getByOrder(
      'razorpay', getRazorpayEnvironment(), orderId, userId
    );
    if (digitalPurchase) {
      await purchaseService.markVerified(digitalPurchase._id, {
        providerTransactionId: pmtId,
        purchasedAt: new Date(),
      });
      const result = await purchaseService.fulfillOnce(digitalPurchase._id, async (purchaseRecord) => {
        const coinPurchase = await CoinPurchase.findOneAndUpdate(
          { _id: purchaseRecord.linkedCoinPurchaseId, userId, paymentStatus: { $ne: 'completed' } },
          {
            $set: {
              paymentStatus: 'completed',
              paymentId: pmtId,
              paymentSignature: sig,
              completedAt: new Date(),
            },
          },
          { new: true }
        );
        const completedPurchase = coinPurchase || await CoinPurchase.findOne({
          _id: purchaseRecord.linkedCoinPurchaseId,
          userId,
          paymentStatus: 'completed',
        });
        if (!completedPurchase) throw new ApiError(404, 'No pending purchase found for this order');
        const credit = await this.creditCoins(userId, {
          amount: completedPurchase.totalCoins,
          reason: `Purchased ${completedPurchase.packageSnapshot?.name || 'Coin Package'}`,
          referenceId: String(completedPurchase._id),
          idempotencyKey: `coin-purchase:${completedPurchase._id}`,
          metadata: {
            paymentOrderId: orderId,
            paymentId: pmtId,
            purchasedCoins: completedPurchase.purchasedCoins,
            bonusCoins: completedPurchase.bonusCoins,
            amountPaid: completedPurchase.amount,
          },
        });
        return { purchase: completedPurchase, credit };
      });
      const fulfillment = result.fulfillmentResult;
      const user = await User.findById(userId).select('wallet');
      return {
        success: true,
        alreadyProcessed: result.alreadyProcessed || Boolean(fulfillment?.credit?.alreadyProcessed),
        processing: result.inProgress || false,
        message: result.alreadyProcessed ? 'Payment was already processed' : 'Payment verified and coins credited successfully',
        creditedCoins: fulfillment?.credit?.creditedAmount || 0,
        walletBalance: fulfillment?.credit?.currentBalance ?? user?.wallet ?? 0,
        purchase: fulfillment?.purchase || await CoinPurchase.findById(digitalPurchase.linkedCoinPurchaseId),
        transaction: fulfillment?.credit?.transaction,
      };
    }

    // Atomic update: only update if not already completed (prevents race conditions)
    const updatedPurchase = await CoinPurchase.findOneAndUpdate(
      {
        paymentOrderId: orderId,
        userId,
        paymentStatus: { $ne: 'completed' },
      },
      {
        $set: {
          paymentStatus: 'completed',
          paymentId: pmtId,
          paymentSignature: sig,
          completedAt: new Date(),
        },
      },
      { new: true }
    );

    // If purchase was already completed (e.g. by duplicate verify call or webhook)
    if (!updatedPurchase) {
      const existing = await CoinPurchase.findOne({ paymentOrderId: orderId, userId });
      if (existing && existing.paymentStatus === 'completed') {
        const user = await User.findById(existing.userId).select('wallet');
        return {
          success: true,
          alreadyProcessed: true,
          message: 'Payment was already processed and coins are in your wallet',
          walletBalance: user ? user.wallet : 0,
          purchase: existing,
        };
      }
      throw new ApiError(404, 'No pending purchase found for this order');
    }

    // Credit coins to user wallet directly
    const coinsToCredit = updatedPurchase.totalCoins;
    const updatedUser = await User.findByIdAndUpdate(
      updatedPurchase.userId,
      { $inc: { wallet: coinsToCredit } },
      { new: true }
    );

    if (!updatedUser) {
      throw new ApiError(404, 'User associated with purchase not found');
    }

    // Record credit transaction
    const transaction = await CoinTransaction.create({
      userId: updatedPurchase.userId,
      type: 'credit',
      amount: coinsToCredit,
      reason: `Purchased ${updatedPurchase.packageSnapshot?.name || 'Coin Package'}`,
      referenceId: String(updatedPurchase._id),
      status: 'success',
      metadata: {
        paymentOrderId: orderId,
        paymentId: pmtId,
        purchasedCoins: updatedPurchase.purchasedCoins,
        bonusCoins: updatedPurchase.bonusCoins,
        amountPaid: updatedPurchase.amount,
        balanceAfter: updatedUser.wallet,
      },
    });

    return {
      success: true,
      message: 'Payment verified and coins credited successfully',
      creditedCoins: coinsToCredit,
      walletBalance: updatedUser.wallet,
      purchase: updatedPurchase,
      transaction,
    };
  }

  /**
   * Process Razorpay Server Webhooks (e.g. payment.captured, order.paid)
   * Prevents duplicate credits if verify was already called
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

    const event = webhookBody?.event;
    if (event === 'payment.captured' || event === 'order.paid') {
      const paymentEntity = webhookBody.payload?.payment?.entity;
      const orderId = paymentEntity?.order_id;
      const paymentId = paymentEntity?.id;

      if (orderId && paymentId) {
        const digitalPurchase = await purchaseService.getByOrder(
          'razorpay', getRazorpayEnvironment(), orderId
        );
        if (digitalPurchase) {
          await purchaseService.markVerified(digitalPurchase._id, {
            providerTransactionId: paymentId,
            purchasedAt: new Date(),
          });
          const fulfillment = await purchaseService.fulfillOnce(digitalPurchase._id, async (purchaseRecord) => {
            const coinPurchase = await CoinPurchase.findById(purchaseRecord.linkedCoinPurchaseId);
            if (!coinPurchase) throw new ApiError(404, 'Purchase record not found');
            if (coinPurchase.paymentStatus !== 'completed') {
              coinPurchase.paymentStatus = 'completed';
              coinPurchase.paymentId = paymentId;
              coinPurchase.completedAt = new Date();
              await coinPurchase.save();
            }
            const credit = await this.creditCoins(coinPurchase.userId, {
              amount: coinPurchase.totalCoins,
              reason: `Purchased ${coinPurchase.packageSnapshot?.name || 'Coin Package'}`,
              referenceId: String(coinPurchase._id),
              idempotencyKey: `coin-purchase:${coinPurchase._id}`,
              metadata: { paymentOrderId: orderId, paymentId, viaWebhook: true },
            });
            return { purchase: coinPurchase, credit };
          });
          return {
            processed: !fulfillment.alreadyProcessed,
            orderId,
            coinsCredited: fulfillment.fulfillmentResult?.credit?.creditedAmount || 0,
          };
        }

        // Atomic update if not completed yet
        const updatedPurchase = await CoinPurchase.findOneAndUpdate(
          {
            paymentOrderId: orderId,
            paymentStatus: { $ne: 'completed' },
          },
          {
            $set: {
              paymentStatus: 'completed',
              paymentId,
              completedAt: new Date(),
            },
          },
          { new: true }
        );

        if (updatedPurchase) {
          const coinsToCredit = updatedPurchase.totalCoins;
          const updatedUser = await User.findByIdAndUpdate(
            updatedPurchase.userId,
            { $inc: { wallet: coinsToCredit } },
            { new: true }
          );

          if (updatedUser) {
            await CoinTransaction.create({
              userId: updatedPurchase.userId,
              type: 'credit',
              amount: coinsToCredit,
              reason: `Purchased ${updatedPurchase.packageSnapshot?.name || 'Coin Package'} (Webhook)`,
              referenceId: String(updatedPurchase._id),
              status: 'success',
              metadata: {
                paymentOrderId: orderId,
                paymentId,
                viaWebhook: true,
                balanceAfter: updatedUser.wallet,
              },
            });
          }
          return { processed: true, orderId, coinsCredited: coinsToCredit };
        }
      }
    }

    return { processed: false, reason: 'Event not applicable or already processed' };
  }

  /**
   * Reusable function to debit coins from user's wallet
   * Validates sufficient balance, updates wallet atomically, and records transaction
   */
  async debitCoins(userId, { amount, reason, referenceId = null, metadata = {} }) {
    const debitAmount = parseInt(amount, 10);
    if (isNaN(debitAmount) || debitAmount <= 0) {
      throw new ApiError(400, 'Debit amount must be a positive integer');
    }

    if (!reason || !String(reason).trim()) {
      throw new ApiError(400, 'Reason for coin debit is required');
    }

    // Atomic update with sufficient balance check ($gte)
    const user = await User.findOneAndUpdate(
      {
        _id: userId,
        wallet: { $gte: debitAmount },
      },
      {
        $inc: { wallet: -debitAmount },
      },
      { new: true }
    );

    if (!user) {
      // Find current balance to provide helpful error
      const currentUser = await User.findById(userId).select('wallet');
      if (!currentUser) {
        throw new ApiError(404, 'User not found');
      }
      const currentBalance = currentUser.wallet || 0;
      throw new ApiError(
        400,
        `Insufficient coin balance. Required: ${debitAmount}, Available: ${currentBalance}`
      );
    }

    // Record the debit transaction
    const transaction = await CoinTransaction.create({
      userId,
      type: 'debit',
      amount: debitAmount,
      reason: String(reason).trim(),
      referenceId: referenceId ? String(referenceId) : null,
      status: 'success',
      metadata: {
        ...metadata,
        balanceAfter: user.wallet,
      },
    });

    return {
      success: true,
      debitedAmount: debitAmount,
      remainingBalance: user.wallet,
      transaction,
    };
  }

  /**
   * Reusable function to credit coins to user's wallet (e.g. bonuses, refunds, rewards)
   */
  async creditCoins(userId, { amount, reason, referenceId = null, metadata = {}, idempotencyKey = null }) {
    const creditAmount = parseInt(amount, 10);
    if (isNaN(creditAmount) || creditAmount <= 0) {
      throw new ApiError(400, 'Credit amount must be a positive integer');
    }

    if (idempotencyKey) {
      const existingResult = async (existing) => {
        if (String(existing.userId) !== String(userId) || existing.amount !== creditAmount) {
          throw new ApiError(409, 'Idempotency key is already used for a different coin credit');
        }
        const currentUser = await User.findById(userId).select('wallet');
        return {
          success: true,
          alreadyProcessed: true,
          creditedAmount: 0,
          currentBalance: currentUser?.wallet || 0,
          transaction: existing,
        };
      };
      const existing = await CoinTransaction.findOne({ idempotencyKey });
      if (existing) return existingResult(existing);

      const session = await mongoose.startSession();
      let outcome;
      try {
        await session.withTransaction(async () => {
          const alreadyCreated = await CoinTransaction.findOne({ idempotencyKey }).session(session);
          if (alreadyCreated) {
            if (String(alreadyCreated.userId) !== String(userId) || alreadyCreated.amount !== creditAmount) {
              throw new ApiError(409, 'Idempotency key is already used for a different coin credit');
            }
            const currentUser = await User.findById(userId).select('wallet').session(session);
            outcome = {
              success: true,
              alreadyProcessed: true,
              creditedAmount: 0,
              currentBalance: currentUser?.wallet || 0,
              transaction: alreadyCreated,
            };
            return;
          }

          const user = await User.findByIdAndUpdate(
            userId,
            { $inc: { wallet: creditAmount } },
            { new: true, session }
          );
          if (!user) throw new ApiError(404, 'User not found');

          const [transaction] = await CoinTransaction.create([{
            userId,
            type: 'credit',
            amount: creditAmount,
            reason: (reason || 'Coins credited').trim(),
            referenceId: referenceId ? String(referenceId) : null,
            idempotencyKey,
            status: 'success',
            metadata: { ...metadata, balanceAfter: user.wallet },
          }], { session });

          outcome = {
            success: true,
            creditedAmount: creditAmount,
            currentBalance: user.wallet,
            transaction,
          };
        });
      } catch (err) {
        if (err.code === 11000) {
          const existingTransaction = await CoinTransaction.findOne({ idempotencyKey });
          if (existingTransaction) return existingResult(existingTransaction);
        }
        const transactionUnsupported = err.code === 20 || err.codeName === 'IllegalOperation' ||
          /transactions are not supported|replica set|mongos/i.test(err.message || '');
        if (transactionUnsupported) {
          // Local standalone MongoDB is used by the default development config.
          // Production should use a replica set so wallet + ledger writes are atomic.
          const racedTransaction = await CoinTransaction.findOne({ idempotencyKey });
          if (racedTransaction) return existingResult(racedTransaction);
          const transaction = await CoinTransaction.create({
            userId,
            type: 'credit',
            amount: creditAmount,
            reason: (reason || 'Coins credited').trim(),
            referenceId: referenceId ? String(referenceId) : null,
            idempotencyKey,
            status: 'success',
            metadata,
          });
          const user = await User.findByIdAndUpdate(userId, { $inc: { wallet: creditAmount } }, { new: true });
          if (!user) {
            await CoinTransaction.deleteOne({ _id: transaction._id });
            throw new ApiError(404, 'User not found');
          }
          transaction.metadata = { ...metadata, balanceAfter: user.wallet };
          await transaction.save();
          return { success: true, creditedAmount: creditAmount, currentBalance: user.wallet, transaction };
        }
        throw err;
      } finally {
        await session.endSession();
      }
      return outcome;
    }

    const user = await User.findByIdAndUpdate(userId, { $inc: { wallet: creditAmount } }, { new: true });

    if (!user) {
      throw new ApiError(404, 'User not found');
    }

    const transaction = await CoinTransaction.create({
      userId,
      type: 'credit',
      amount: creditAmount,
      reason: (reason || 'Coins credited').trim(),
      referenceId: referenceId ? String(referenceId) : null,
      status: 'success',
      metadata: {
        ...metadata,
        balanceAfter: user.wallet,
      },
    });

    return {
      success: true,
      creditedAmount: creditAmount,
      currentBalance: user.wallet,
      transaction,
    };
  }

  /**
   * Get user wallet balance and summary
   */
  async getWallet(userId) {
    const user = await User.findById(userId).select('wallet name phone');
    if (!user) {
      throw new ApiError(404, 'User not found');
    }

    const recentTransactions = await CoinTransaction.find({ userId })
      .sort({ createdAt: -1 })
      .limit(5);

    return {
      balance: user.wallet || 0,
      recentTransactions,
    };
  }

  /**
   * Get paginated transaction history
   */
  async getTransactions(userId, { page = 1, limit = 20, type = null }) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const filter = { userId };
    if (type && ['credit', 'debit'].includes(type.toLowerCase())) {
      filter.type = type.toLowerCase();
    }

    const [transactions, total] = await Promise.all([
      CoinTransaction.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limitNum),
      CoinTransaction.countDocuments(filter),
    ]);

    return {
      transactions,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    };
  }
}

module.exports = new CoinService();

