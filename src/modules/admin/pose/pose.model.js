const mongoose = require('mongoose');

const LEGACY_CATEGORIES = ['SAREE', 'LEHENGA', 'KURTA', 'FORMAL', 'WESTERN', 'NORMAL'];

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
  imageUrl: { type: String, required: true, trim: true },
  imageFilename: { type: String, required: true, trim: true },
  prompt: { type: String, required: true, trim: true, maxlength: 2000 },
  promptModel: { type: String, trim: true, default: '' },
  isActive: { type: Boolean, default: true, index: true },
  lastUsedAt: { type: Date, default: null },
}, { timestamps: true });

poseSchema.index({ clothCategoryId: 1, isActive: 1, lastUsedAt: 1 });
poseSchema.index({ category: 1, isActive: 1, lastUsedAt: 1 });

poseSchema.statics.LEGACY_CATEGORIES = LEGACY_CATEGORIES;

module.exports = mongoose.models.Pose || mongoose.model('Pose', poseSchema);
