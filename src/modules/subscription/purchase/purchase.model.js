const mongoose = require('mongoose');

const digitalPurchaseSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    productType: {
      type: String,
      enum: ['subscription', 'coin_pack'],
      required: true,
    },
    productRef: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    productSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    provider: {
      type: String,
      enum: ['apple', 'google', 'razorpay'],
      required: true,
    },
    platform: {
      type: String,
      enum: ['ios', 'android', 'web'],
      required: true,
    },
    providerProductId: { type: String, trim: true, default: null },
    providerOrderId: { type: String, trim: true, default: null },
    providerTransactionId: { type: String, trim: true, default: null },
    providerOriginalTransactionId: { type: String, trim: true, default: null },
    providerPurchaseTokenHash: { type: String, trim: true, default: null },
    providerProofEncrypted: { type: String, select: false, default: null },
    indiaAlternativeBilling: {
      program: { type: String, enum: ['user_choice'], default: undefined },
      reportingStatus: { type: String, enum: ['pending', 'reported'], default: undefined, index: true },
      externalTransactionId: { type: String, trim: true, default: null },
      externalTransactionTokenEncrypted: { type: String, select: false, default: null },
      administrativeArea: { type: String, trim: true, default: null },
      preTaxAmountPaise: { type: Number, min: 0, default: null },
      taxAmountPaise: { type: Number, min: 0, default: null },
      taxRatePercent: { type: Number, min: 0, max: 100, default: null },
      reportingAttempts: { type: Number, min: 0, default: 0 },
      reportingLockAt: { type: Date, default: null },
      nextReportingAttemptAt: { type: Date, default: null },
      reportedAt: { type: Date, default: null },
      lastReportingError: { type: String, default: null },
    },
    environment: {
      type: String,
      enum: ['production', 'sandbox', 'test'],
      required: true,
    },
    status: {
      type: String,
      enum: ['pending', 'verified', 'fulfilling', 'fulfilled', 'failed', 'revoked'],
      default: 'pending',
      index: true,
    },
    amountPaid: { type: Number, min: 0, default: null },
    currency: { type: String, trim: true, uppercase: true, default: null },
    purchasedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    fulfilledAt: { type: Date, default: null },
    fulfillmentLockAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    notificationIds: { type: [String], default: [] },
    linkedSubscriptionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'UserSubscription',
      default: null,
    },
    linkedCoinPurchaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CoinPurchase',
      default: null,
    },
  },
  { timestamps: true }
);

digitalPurchaseSchema.index(
  { provider: 1, environment: 1, providerOrderId: 1 },
  { unique: true, partialFilterExpression: { providerOrderId: { $type: 'string' } } }
);
digitalPurchaseSchema.index(
  { provider: 1, environment: 1, providerTransactionId: 1 },
  { unique: true, partialFilterExpression: { providerTransactionId: { $type: 'string' } } }
);
digitalPurchaseSchema.index(
  { provider: 1, environment: 1, providerPurchaseTokenHash: 1 },
  { unique: true, partialFilterExpression: { providerPurchaseTokenHash: { $type: 'string' } } }
);
digitalPurchaseSchema.index({ userId: 1, createdAt: -1 });
digitalPurchaseSchema.index({ status: 1, fulfillmentLockAt: 1, updatedAt: 1 });
digitalPurchaseSchema.index({
  'indiaAlternativeBilling.reportingStatus': 1,
  'indiaAlternativeBilling.nextReportingAttemptAt': 1,
  createdAt: 1,
});

module.exports = mongoose.models.DigitalPurchase || mongoose.model('DigitalPurchase', digitalPurchaseSchema);
