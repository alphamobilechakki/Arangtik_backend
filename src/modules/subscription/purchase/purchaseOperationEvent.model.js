const mongoose = require('mongoose');

const purchaseOperationEventSchema = new mongoose.Schema({
  eventType: {
    type: String,
    enum: [
      'verification_failure',
      'duplicate_notification',
      'fulfillment_failure',
      'provider_revocation',
      'reconciliation_attempt',
      'reconciliation_success',
      'reconciliation_failure',
    ],
    required: true,
    index: true,
  },
  provider: { type: String, enum: ['apple', 'google', 'razorpay'], required: true, index: true },
  productType: { type: String, enum: ['subscription', 'coin_pack'], default: null },
  environment: { type: String, enum: ['production', 'sandbox', 'test'], default: null },
  purchaseId: { type: mongoose.Schema.Types.ObjectId, ref: 'DigitalPurchase', default: null, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  message: { type: String, maxlength: 200, default: null },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

purchaseOperationEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
purchaseOperationEventSchema.index({ createdAt: -1, eventType: 1 });

module.exports = mongoose.models.PurchaseOperationEvent || mongoose.model('PurchaseOperationEvent', purchaseOperationEventSchema);
