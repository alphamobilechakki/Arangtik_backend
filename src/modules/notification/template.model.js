const mongoose = require('mongoose');

const TEMPLATE_CATEGORIES = [
  'ORDERS',
  'PAYMENTS',
  'SUBSCRIPTIONS',
  'FREQUENT_CONNECT',
  'HARDWARE',
  'AI_STYLIST',
  'JEWELLERY',
  'SECURITY',
  'MARKETING',
  'SYSTEM',
];

const TARGET_ROLES = ['USER', 'VENDOR', 'ADMIN', 'ALL'];

const localizedContentSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    body: {
      type: String,
      required: true,
      trim: true,
      maxlength: 1000,
    },
  },
  { _id: false }
);

const actionButtonSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true },
    title: { type: String, required: true, trim: true, maxlength: 40 },
    deepLink: { type: String, trim: true, default: '' },
  },
  { _id: false }
);

const templateHistorySchema = new mongoose.Schema(
  {
    version: { type: Number, required: true },
    languages: { type: mongoose.Schema.Types.Mixed, required: true },
    fcmConfig: { type: mongoose.Schema.Types.Mixed },
    channels: { type: mongoose.Schema.Types.Mixed },
    isActive: { type: Boolean },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      default: null,
    },
    changeNote: { type: String, trim: true, default: '' },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

/**
 * Dynamic Notification Template Schema
 * Controlled from the Admin Panel for runtime text updates, localization,
 * channel routing, FCM tuning, and revision auditing.
 */
const notificationTemplateSchema = new mongoose.Schema(
  {
    templateKey: {
      type: String,
      required: [true, 'Template key is required'],
      unique: true,
      uppercase: true,
      trim: true,
      index: true,
    },
    name: {
      type: String,
      required: [true, 'Template display name is required'],
      trim: true,
    },
    description: {
      type: String,
      trim: true,
      default: '',
    },
    category: {
      type: String,
      enum: TEMPLATE_CATEGORIES,
      required: [true, 'Template category is required'],
      index: true,
    },
    targetRole: {
      type: String,
      enum: TARGET_ROLES,
      default: 'USER',
      index: true,
    },
    languages: {
      en: {
        type: localizedContentSchema,
        required: [true, 'English (en) template content is required'],
      },
      hi: {
        type: localizedContentSchema,
        required: false,
      },
    },
    // Whitelist of allowed {{placeholder}} variable names for template linting
    variables: {
      type: [String],
      default: [],
    },
    // Sample values used by Admin UI for live preview and test-send
    sampleVariables: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    channels: {
      fcm: { type: Boolean, default: true },
      inApp: { type: Boolean, default: true },
      sms: { type: Boolean, default: false },
      whatsapp: { type: Boolean, default: false },
    },
    fcmConfig: {
      channelId: { type: String, trim: true, default: 'arangtik_orders' },
      sound: { type: String, trim: true, default: 'default' },
      priority: { type: String, enum: ['high', 'normal'], default: 'high' },
      ttlSeconds: { type: Number, default: 86400, min: 0 },
      collapseKeyPrefix: { type: String, trim: true, default: '' },
      clickAction: { type: String, trim: true, default: 'FLUTTER_NOTIFICATION_CLICK' },
      deepLink: { type: String, trim: true, default: '' },
      imageUrl: { type: String, trim: true, default: '' },
      actions: { type: [actionButtonSchema], default: [] },
    },
    bypassQuietHours: {
      type: Boolean,
      default: false,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    version: {
      type: Number,
      default: 1,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      default: null,
    },
    history: {
      type: [templateHistorySchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

notificationTemplateSchema.index({ category: 1, isActive: 1 });

const NotificationTemplate =
  mongoose.models.NotificationTemplate ||
  mongoose.model('NotificationTemplate', notificationTemplateSchema);

module.exports = NotificationTemplate;
module.exports.TEMPLATE_CATEGORIES = TEMPLATE_CATEGORIES;
module.exports.TARGET_ROLES = TARGET_ROLES;
