const mongoose = require('mongoose');

const contactSchema = new mongoose.Schema(
  {
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Owner user ID is required'],
      index: true,
    },
    phone: {
      type: String,
      required: [true, 'Phone number is required'],
      trim: true,
    },
    savedName: {
      type: String,
      required: [true, 'Saved name is required'],
      trim: true,
      maxlength: [100, 'Saved name cannot exceed 100 characters'],
    },
    contactUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
  },
  { timestamps: true }
);

// Each user can store at most one saved contact name per normalized phone number
contactSchema.index({ ownerId: 1, phone: 1 }, { unique: true });

module.exports = mongoose.model('FCContact', contactSchema);
