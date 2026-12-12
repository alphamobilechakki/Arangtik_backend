const mongoose = require('mongoose');

const CoinActionPriceSchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ['suggestion', 'tryOnImage'],
      required: true,
      unique: true,
      index: true,
    },
    coins: {
      type: Number,
      required: true,
      min: 0,
      validate: { validator: Number.isInteger, message: 'Coin price must be an integer' },
    },
    isActive: { type: Boolean, default: true, index: true },
  },
  { timestamps: true }
);

module.exports = mongoose.models.CoinActionPrice || mongoose.model('CoinActionPrice', CoinActionPriceSchema);
