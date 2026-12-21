const mongoose = require('mongoose');

const conversationSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['DIRECT', 'CLUSTER'],
      required: true,
      uppercase: true,
      index: true,
    },
    clusterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FCCluster',
      default: null,
      index: true,
    },
    participants: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
      },
    ],
    directRequest: {
      requesterId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
      },
      recipientId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
      },
      status: {
        type: String,
        enum: ['PENDING', 'ACCEPTED', 'DECLINED'],
        default: 'ACCEPTED',
      },
      respondedAt: {
        type: Date,
        default: null,
      },
    },
    userPreferences: [
      {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        pinned: { type: Boolean, default: false },
        muted: { type: Boolean, default: false },
        repeatVoiceNotifications: { type: Boolean, default: false },
        voiceNotificationRepeatMinutes: { type: Number, enum: [10, 20], default: 10 },
        _id: false,
      },
    ],
    lastMessage: {
      messageId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FCMessage',
      },
      content: {
        type: String,
        default: '',
      },
      senderId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      },
      type: {
        type: String,
        enum: ['TEXT', 'VOICE', 'WALKIE_TALKIE'],
        default: 'TEXT',
      },
      sentAt: {
        type: Date,
        default: null,
      },
    },
    autoDeleteMode: {
      type: String,
      enum: ['INHERIT', 'CUSTOM', 'OFF'],
      default: 'INHERIT',
      index: true,
    },
    autoDelete: {
      type: Boolean,
      default: true,
      index: true,
    },
    autoDeleteMinutes: {
      type: Number,
      default: 15,
      min: 1,
      max: 43200,
    },
  },
  { timestamps: true }
);

// Indexes
conversationSchema.index({ participants: 1 });
conversationSchema.index({ updatedAt: -1 });

module.exports = mongoose.model('FCConversation', conversationSchema);
