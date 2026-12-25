const mongoose = require('mongoose');

const LEGACY_CATEGORIES = ['SAREE', 'LEHENGA', 'KURTA', 'FORMAL', 'WESTERN', 'NORMAL'];
const FRAMING_TYPES = ['full_body', 'mid_thigh', 'upper_body', 'unknown'];
const POSTURE_TYPES = ['standing', 'walking', 'seated', 'leaning', 'unknown'];
const SELECTION_MODES = ['auto', 'fixed'];

const poseSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  targetGender: { type: String, enum: ['MALE', 'FEMALE', 'UNISEX'], default: undefined, index: true },
  category: {
    type: String,
    enum: LEGACY_CATEGORIES,
    default: undefined,
    index: true,
  },
  clothCategoryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ClothCategory',
    default: null,
    index: true,
  },
  clothCategoryIds: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ClothCategory',
  }],
  framingType: { type: String, enum: FRAMING_TYPES, default: 'unknown' },
  postureType: { type: String, enum: POSTURE_TYPES, default: 'unknown' },
  occasionTags: [{ type: String, trim: true, lowercase: true }],
  requiredProp: { type: String, trim: true, default: 'none' },
  selectionMode: { type: String, enum: SELECTION_MODES, default: 'auto' },
  priority: { type: Number, default: 0 },
  imageUrl: { type: String, required: true, trim: true },
  imageFilename: { type: String, required: true, trim: true },
  prompt: { type: String, required: true, trim: true, maxlength: 2000 },
  promptModel: { type: String, trim: true, default: '' },
  isActive: { type: Boolean, default: true, index: true },
  lastUsedAt: { type: Date, default: null },
}, { timestamps: true });

poseSchema.index({ clothCategoryId: 1, isActive: 1, lastUsedAt: 1 });
poseSchema.index({ clothCategoryIds: 1, isActive: 1, lastUsedAt: 1 });
poseSchema.index({ category: 1, isActive: 1, lastUsedAt: 1 });

poseSchema.statics.LEGACY_CATEGORIES = LEGACY_CATEGORIES;
poseSchema.statics.FRAMING_TYPES = FRAMING_TYPES;
poseSchema.statics.POSTURE_TYPES = POSTURE_TYPES;
poseSchema.statics.SELECTION_MODES = SELECTION_MODES;

module.exports = mongoose.models.Pose || mongoose.model('Pose', poseSchema);
