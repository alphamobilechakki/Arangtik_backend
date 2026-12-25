const mongoose = require('mongoose');
const { formatUploadUrl } = require('../../utils/url.util');

const combinationSchema = new mongoose.Schema(
  {
    title: { type: String, trim: true, default: '' },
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
    outerwearId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'WardrobeItem',
      default: null,
    },
    jewelleryIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Jewellery',
      },
    ],
    matchScore: { type: Number, default: 85 },
    styleNotes: { type: String, trim: true, default: '' },
  },
  { _id: false }
);

const aiSuggestionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    wardrobeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Wardrobe',
      required: true,
      index: true,
    },
    eventType: {
      type: String,
      trim: true,
      uppercase: true,
      default: '',
    },
    season: {
      type: String,
      enum: ['SUMMER', 'WINTER', 'MONSOON', 'SPRING', 'AUTUMN', 'ALL_SEASON', ''],
      default: '',
      uppercase: true,
      trim: true,
    },
    timeOfDay: {
      type: String,
      enum: ['DAY', 'EVENING', 'NIGHT', ''],
      default: '',
      uppercase: true,
      trim: true,
    },
    customPrompt: {
      type: String,
      trim: true,
      maxlength: 300,
      default: '',
    },
    avatarUrl: {
      type: String,
      required: true,
      trim: true,
    },
    combinations: {
      type: [combinationSchema],
      default: [],
    },
    selectedCombinationIndex: {
      type: Number,
      default: 0,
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
    outerwearId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'WardrobeItem',
      default: null,
    },
    jewelleryIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Jewellery',
      },
    ],
    suggestionTitle: {
      type: String,
      trim: true,
      default: '',
    },
    styleNotes: {
      type: String,
      trim: true,
      default: '',
    },
    matchScore: {
      type: Number,
      default: 85,
    },
    status: {
      type: String,
      enum: ['SUGGESTED', 'PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'],
      default: 'SUGGESTED',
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
    errorMessage: {
      type: String,
      default: '',
      trim: true,
    },
    idempotencyKey: {
      type: String,
      default: undefined,
      trim: true,
    },
    generationAttempt: { type: Number, default: 0, min: 0 },
    poseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Pose',
      default: null,
      index: true,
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
    isFavorite: {
      type: Boolean,
      default: false,
    },
    wornAt: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      default: null,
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

aiSuggestionSchema.pre('save', function (next) {
  if (this.avatarUrl) {
    this.avatarUrl = formatUploadUrl(this.avatarUrl);
  }
  if (this.generatedImageUrl) {
    this.generatedImageUrl = formatUploadUrl(this.generatedImageUrl);
  }
  next();
});

aiSuggestionSchema.index({ userId: 1, isDeleted: 1, createdAt: -1 });
aiSuggestionSchema.index({ userId: 1, status: 1, isDeleted: 1 });
aiSuggestionSchema.index(
  { userId: 1, idempotencyKey: 1 },
  {
    name: 'userId_1_idempotencyKey_1_valid_unique',
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
  }
);
aiSuggestionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.AiSuggestion || mongoose.model('AiSuggestion', aiSuggestionSchema);
