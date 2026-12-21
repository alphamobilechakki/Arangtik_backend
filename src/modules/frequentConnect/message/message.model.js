const mongoose = require('mongoose');

const recipientStatusSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    status: {
      type: String,
      enum: ['SENT', 'DELIVERED', 'SEEN', 'PLAYED'],
      default: 'SENT',
      uppercase: true,
    },
    statusAt: {
      type: Date,
      default: Date.now,
    },
    seenAt: {
      type: Date,
      default: null,
    },
    playedAt: {
      type: Date,
      default: null,
    },
    voiceNotificationRepeatCount: { type: Number, default: 0, min: 0 },
    voiceNotificationRepeatSentAt: { type: Date, default: null },
  },
  { _id: false }
);

const messageSchema = new mongoose.Schema(
  {
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FCConversation',
      required: [true, 'Conversation ID is required'],
      index: true,
    },
    senderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Sender ID is required'],
      index: true,
    },
    type: {
      type: String,
      enum: ['TEXT', 'VOICE', 'WALKIE_TALKIE'],
      default: 'TEXT',
      uppercase: true,
    },
    content: {
      type: String,
      trim: true,
      default: '',
    },
    voiceUrl: {
      type: String,
      trim: true,
      default: '',
    },
    voiceDuration: {
      type: Number,
      default: 0,
    },
    transcription: {
      status: {
        type: String,
        enum: ['NOT_REQUESTED', 'PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'],
        default: 'NOT_REQUESTED',
      },
      text: { type: String, trim: true, default: '' },
      language: { type: String, trim: true, default: 'en' },
      error: { type: String, trim: true, default: '' },
      completedAt: { type: Date, default: null },
      attempt: { type: Number, default: 0, min: 0 },
    },
    status: {
      type: String,
      enum: ['SENT', 'DELIVERED', 'SEEN', 'PLAYED'],
      default: 'SENT',
      uppercase: true,
    },
    recipientStatuses: [recipientStatusSchema],
    deletedForEveryone: {
      type: Boolean,
      default: false,
    },
    deletedForEveryoneAt: {
      type: Date,
      default: null,
    },
    deletedForEveryoneBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    originalType: {
      type: String,
      enum: ['TEXT', 'VOICE', 'WALKIE_TALKIE'],
      default: null,
    },
    expiresAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

// Indexes
messageSchema.index({ conversationId: 1, createdAt: -1 });
messageSchema.index({ 'recipientStatuses.userId': 1 });
messageSchema.index({ expiresAt: 1 }, { sparse: true });
messageSchema.index({ content: 'text' });

module.exports = mongoose.model('FCMessage', messageSchema);
