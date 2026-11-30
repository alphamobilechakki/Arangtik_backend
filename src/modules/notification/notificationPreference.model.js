const mongoose = require('mongoose');

/**
 * Per-User Notification Preferences Schema
 * Allows users to opt in/out of specific notification categories,
 * configure delivery channels, and enforce timezone-aware quiet hours.
 */
const notificationPreferenceSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      unique: true,
      index: true,
    },
    preferredLanguage: {
      type: String,
      enum: ['en', 'hi'],
      default: 'en',
    },
    categories: {
      ORDERS: { type: Boolean, default: true },
      PAYMENTS: { type: Boolean, default: true },
      SUBSCRIPTIONS: { type: Boolean, default: true },
      FREQUENT_CONNECT: { type: Boolean, default: true },
      HARDWARE: { type: Boolean, default: true },
      AI_STYLIST: { type: Boolean, default: true },
      JEWELLERY: { type: Boolean, default: true },
      MARKETING: { type: Boolean, default: true },
      // SECURITY and SYSTEM are always enabled for safety/compliance
    },
    channels: {
      fcm: { type: Boolean, default: true },
      inApp: { type: Boolean, default: true },
      sms: { type: Boolean, default: true },
      whatsapp: { type: Boolean, default: false },
    },
    timezone: {
      type: String,
      trim: true,
      default: 'Asia/Kolkata',
    },
    quietHours: {
      enabled: { type: Boolean, default: false },
      startHour: { type: Number, default: 22, min: 0, max: 23 }, // 10:00 PM
      endHour: { type: Number, default: 8, min: 0, max: 23 },    // 8:00 AM
    },
  },
  {
    timestamps: true,
  }
);

const NotificationPreference =
  mongoose.models.NotificationPreference ||
  mongoose.model('NotificationPreference', notificationPreferenceSchema);

module.exports = NotificationPreference;
