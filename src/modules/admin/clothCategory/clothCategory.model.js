const mongoose = require('mongoose');

const TRY_ON_ROLES = ['UPPER_WEAR', 'LOWER_WEAR', 'ONE_PIECE', 'OUTERWEAR', 'FULL_BODY'];

const clothCategorySchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 100 },
  slug: { type: String, required: true, trim: true, lowercase: true, unique: true, index: true },
  aliases: { type: [String], default: [] },
  tryOnRole: { type: String, required: true, enum: TRY_ON_ROLES, index: true },
  description: { type: String, trim: true, maxlength: 300, default: '' },
  isActive: { type: Boolean, default: true, index: true },
  sortOrder: { type: Number, default: 0 },
}, { timestamps: true });

clothCategorySchema.index({ isActive: 1, sortOrder: 1, name: 1 });

clothCategorySchema.statics.TRY_ON_ROLES = TRY_ON_ROLES;

module.exports = mongoose.models.ClothCategory || mongoose.model('ClothCategory', clothCategorySchema, 'cloth_categories');
