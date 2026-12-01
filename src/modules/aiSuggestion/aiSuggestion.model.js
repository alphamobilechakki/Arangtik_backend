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
aiSuggestionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.AiSuggestion || mongoose.model('AiSuggestion', aiSuggestionSchema);
