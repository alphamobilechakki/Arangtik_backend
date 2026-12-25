const mongoose = require('mongoose');
const { formatUploadUrl } = require('../../utils/url.util');

const aiLookSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    // Sparse unique lock: one active paid try-on per user, even for concurrent requests.
    activeUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      select: false,
    },
    eventId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Event',
      default: null,
    },
    topWearId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'WardrobeItem',
      default: null,
    },
    bottomWearId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'WardrobeItem',
      default: null,
    },
    poseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Pose',
      default: null,
    },
    jewelleryIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Jewellery',
      },
    ],
    avatarUrl: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'],
      default: 'PENDING',
      index: true,
    },
    bullmqJobId: {
      type: String,
      default: '',
    },
    pythonJobId: {
      type: String,
      default: '',
    },
    generatedImageUrl: {
      type: String,
      default: '',
      trim: true,
    },
    styleNotes: {
      type: String,
      default: '',
      trim: true,
    },
    errorMessage: {
      type: String,
      default: '',
      trim: true,
    },
    failureStage: {
      type: String,
      default: '',
      trim: true,
    },
    failureDetail: {
      type: String,
      default: '',
      trim: true,
    },
    idempotencyKey: {
      type: String,
      default: undefined,
      trim: true,
    },
    poseSelection: {
      mode: { type: String, default: '' },
      reason: { type: String, default: '' },
      primaryPoolSize: { type: Number, default: 0 },
      expandedPoolSize: { type: Number, default: 0 },
      candidatePoolSize: { type: Number, default: 0 },
      compatiblePoseIdCount: { type: Number, default: 0 },
      compatibleGeometryFamilyCount: { type: Number, default: 0 },
      compatibleNearDuplicateGroupCount: { type: Number, default: 0 },
      unknownGeometryCount: { type: Number, default: 0 },
      geometryFamilyId: { type: String, default: null },
      semanticStyleId: { type: String, default: null },
      semanticProfileConfidence: { type: String, default: 'unknown' },
      compatibleSemanticStyleCount: { type: Number, default: 0 },
      recentlyUsedSemanticStyles: { type: [String], default: [] },
      semanticRepeat: { type: Boolean, default: null },
      semanticDiversityApplied: { type: Boolean, default: false },
      fallbackReason: { type: String, default: '' },
      geometryConfidence: { type: Number, default: null },
      geometryDiversityApplied: { type: Boolean, default: false },
      geometryRepeat: { type: Boolean, default: false },
      recentExcludedCount: { type: Number, default: 0 },
      usedSavedPosePrompt: { type: Boolean, default: false },
      selectionMs: { type: Number, default: 0 },
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

aiLookSchema.pre('save', function (next) {
  if (this.avatarUrl) {
    this.avatarUrl = formatUploadUrl(this.avatarUrl);
  }
  if (this.generatedImageUrl) {
    this.generatedImageUrl = formatUploadUrl(this.generatedImageUrl);
  }
  next();
});

aiLookSchema.index({ userId: 1, isDeleted: 1, createdAt: -1 });
aiLookSchema.index(
  { userId: 1, idempotencyKey: 1 },
  {
    name: 'userId_1_idempotencyKey_1_valid_unique',
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
  }
);
aiLookSchema.index({ activeUserId: 1 }, { unique: true, sparse: true });

module.exports = mongoose.models.AiLook || mongoose.model('AiLook', aiLookSchema);
