const mongoose = require('mongoose');

const CAMPAIGN_AUDIENCES = [
  'ALL_USERS',
  'CUSTOMERS',
  'VENDORS',
  'CLUSTER',
  'SPECIFIC_USERS',
];

const CAMPAIGN_STATUSES = [
  'DRAFT',
  'SCHEDULED',
  'QUEUED',
  'PROCESSING',
  'SENT',
  'FAILED',
  'CANCELLED',
];

/**
 * Admin Broadcast & Promotional Campaign Schema
 * Supports immediate or scheduled bulk push notifications to targeted segments.
 */
const notificationCampaignSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: [true, 'Campaign title is required'],
      trim: true,
      maxlength: 200,
    },
    body: {
      type: String,
      required: [true, 'Campaign body is required'],
      trim: true,
      maxlength: 1000,
    },
    imageUrl: {
      type: String,
      trim: true,
      default: '',
    },
    deepLink: {
      type: String,
      trim: true,
      default: '',
    },
    data: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    targetAudience: {
      type: String,
      enum: CAMPAIGN_AUDIENCES,
      required: true,
      default: 'ALL_USERS',
      index: true,
    },
    targetClusterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FCCluster',
      default: null,
    },
    targetUserIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      },
    ],
    fcmConfig: {
      channelId: { type: String, default: 'arangtik_marketing' },
      sound: { type: String, default: 'default' },
      priority: { type: String, enum: ['high', 'normal'], default: 'normal' },
    },
    respectQuietHours: {
      type: Boolean,
      default: true,
    },
    status: {
      type: String,
      enum: CAMPAIGN_STATUSES,
      default: 'DRAFT',
      index: true,
    },
    scheduledAt: {
      type: Date,
      default: null,
      index: true,
    },
    startedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    stats: {
      totalRecipients: { type: Number, default: 0 },
      sentCount: { type: Number, default: 0 },
      failedCount: { type: Number, default: 0 },
      invalidTokensCleaned: { type: Number, default: 0 },
    },
    failureReason: {
      type: String,
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

notificationCampaignSchema.index({ status: 1, scheduledAt: 1 });

const NotificationCampaign =
  mongoose.models.NotificationCampaign ||
  mongoose.model('NotificationCampaign', notificationCampaignSchema);

module.exports = NotificationCampaign;
module.exports.CAMPAIGN_AUDIENCES = CAMPAIGN_AUDIENCES;
module.exports.CAMPAIGN_STATUSES = CAMPAIGN_STATUSES;
