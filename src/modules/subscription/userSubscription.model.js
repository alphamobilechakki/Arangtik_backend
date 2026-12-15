const mongoose = require('mongoose');
const SubscriptionPlan = require('./plan.model');

const PlanPricingSchema = SubscriptionPlan.schema.path('pricing').schema;
const PlanLimitsSchema = SubscriptionPlan.schema.path('limits').schema;

const PlanSnapshotSchema = new mongoose.Schema(
  {
    code: { type: String, enum: ['basic', 'plus', 'pro'] },
    name: { type: String, trim: true },
    description: { type: String, trim: true, default: '' },
    displayOrder: { type: Number, default: 0 },
    isPopular: { type: Boolean, default: false },
    pricing: { type: [PlanPricingSchema], default: [] },
    limits: { type: PlanLimitsSchema, default: () => ({}) },
    isActive: { type: Boolean, default: true },
  },
  { _id: false }
);

const MonthlyUsageSchema = new mongoose.Schema(
  {
    laundryOrders: {
      type: Number,
      default: 0,
      min: 0,
    },
    cycleStartAt: {
      type: Date,
      default: Date.now,
    },
    cycleEndAt: {
      type: Date,
      default: null,
    },
  },
  { _id: false }
);

const UserSubscriptionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      index: true,
    },
    digitalPurchaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'DigitalPurchase',
      default: undefined,
    },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SubscriptionPlan',
      required: [true, 'Plan ID is required'],
    },
    planCode: {
      type: String,
      required: true,
      enum: ['basic', 'plus', 'pro'],
    },
    planName: {
      type: String,
      required: true,
    },
    planSnapshot: {
      type: PlanSnapshotSchema,
      default: () => ({}),
    },
    durationMonths: {
      type: Number,
      required: true,
      enum: [1, 3, 6, 12],
    },
    includesJewellery: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: ['pending', 'active', 'expired', 'cancelled'],
      default: 'pending',
      index: true,
    },
    // Razorpay Details
    razorpayOrderId: {
      type: String,
      trim: true,
      index: true,
      sparse: true,
    },
    razorpayPaymentId: {
      type: String,
      trim: true,
      index: true,
      sparse: true,
    },
    razorpaySignature: {
      type: String,
      trim: true,
    },
    amountPaid: {
      type: Number,
      default: 0,
    },
    currency: {
      type: String,
      default: 'INR',
      uppercase: true,
    },
    // Active subscription validity duration
    startedAt: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      default: null,
      index: true,
    },
    // Monthly usage credits (resets each 30 days or month cycle)
    monthlyUsage: {
      type: MonthlyUsageSchema,
      default: () => ({}),
    },
    // Immutable snapshot of limits & features assigned at subscription activation
    limitsSnapshot: {
      type: PlanLimitsSchema,
      default: () => ({}),
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

UserSubscriptionSchema.index({ userId: 1, status: 1 });
UserSubscriptionSchema.index({ userId: 1, createdAt: -1 });
UserSubscriptionSchema.index({ digitalPurchaseId: 1 }, { unique: true, sparse: true });

module.exports =
  mongoose.models.UserSubscription ||
  mongoose.model('UserSubscription', UserSubscriptionSchema);

