const mongoose = require('mongoose');

const PlatformProductSchema = new mongoose.Schema(
  {
    price: { type: Number, min: 0 },
    currency: { type: String, trim: true, uppercase: true, default: 'INR' },
    productId: { type: String, trim: true, default: '' },
  },
  { _id: false }
);

const coinPackageSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Package name is required'],
      trim: true,
    },

    coins: {
      type: Number,
      required: [true, 'Coins amount is required'],
      min: [1, 'Coins must be a positive integer'],
    },

    bonusCoins: {
      type: Number,
      default: 0,
      min: [0, 'Bonus coins cannot be negative'],
    },

    platforms: {
      android: { type: PlatformProductSchema, default: () => ({}) },
      ios: { type: PlatformProductSchema, default: () => ({}) },
    },

    description: {
      type: String,
      trim: true,
      default: '',
    },

    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

// Unique index on name (case-insensitive)
coinPackageSchema.index(
  { name: 1 },
  { unique: true, collation: { locale: 'en', strength: 2 } }
);

module.exports = mongoose.model('CoinPackage', coinPackageSchema);

