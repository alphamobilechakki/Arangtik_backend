const mongoose = require('mongoose');

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      trim: true,
      default: '',
    },
    phone: {
      type: String,
      required: [true, 'Phone number is required'],
      unique: true,
      trim: true,
      index: true,
    },
    role: {
      type: String,
      default: 'user',
    },
    status: {
      type: String,
      enum: ['active', 'inactive', 'blocked'],
      default: 'active',
    },
    gender: {
      type: String,
      enum: ['MALE', 'FEMALE', 'OTHER', 'UNSPECIFIED'],
      default: 'UNSPECIFIED',
      uppercase: true,
      trim: true,
    },
    accountType: {
      type: String,
      enum: ['INDIVIDUAL', 'COMMERCIAL'],
      default: 'INDIVIDUAL',
      uppercase: true,
      trim: true,
    },
    country: {
      type: String,
      trim: true,
      default: 'India',
    },
    currency: {
      type: String,
      trim: true,
      uppercase: true,
      default: 'INR',
    },
    appleAppAccountToken: {
      type: String,
      trim: true,
      lowercase: true,
      default: undefined,
    },
    googlePlayObfuscatedAccountId: {
      type: String,
      trim: true,
      default: undefined,
    },
    preferredLanguage: {
      type: String,
      trim: true,
      default: 'en',
    },
    // GeoJSON Point: [longitude, latitude]
    location: {
      type: {
        type: String,
        enum: ['Point'],
      },
      coordinates: {
        type: [Number],
      },
    },
    profileImage: {
      type: String,
      trim: true,
      default: '',
    },
    avatar: {
      type: String,
      trim: true,
      default: '',
    },
    avatarStatus: {
      type: String,
      enum: ['NONE', 'PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'],
      default: 'NONE',
    },
    avatarProgress: {
      type: Number,
      min: 0,
      max: 100,
      default: 0,
    },
    avatarError: {
      type: String,
      trim: true,
      default: '',
    },
    autoPlay: {
      type: Boolean,
      default: true
    },
    wallet: {
      type: Number,
      default: 0,
      min: [0, 'Wallet balance cannot be negative'],
    },
    referenceFace: {
      embedding: {
        type: [Number],
        select: false, // Hidden by default from queries for privacy and security
      },
      boundingBox: {
        x: Number,
        y: Number,
        width: Number,
        height: Number,
      },
      detectionConfidence: Number,
      lastGeneratedAt: Date,
      imagePath: String,
    },
    fcSettings: {
      autoDeleteEnabled: {
        type: Boolean,
        default: true,
      },
    },
    landingPreference: {
      scores: {
        wardrobe: { type: Number, default: 0, min: 0 },
        tiniTini: { type: Number, default: 0, min: 0 },
        jewellery: { type: Number, default: 0, min: 0 },
      },
      defaultFeature: {
        type: String,
        enum: ['wardrobe', 'tiniTini', 'jewellery'],

      },
      manualOverride: {
        type: String,
        enum: ['AUTO', 'wardrobe', 'tiniTini', 'jewellery'],
        default: 'AUTO',
      },
      lastUpdatedAt: { type: Date, default: Date.now },
    },
  },
  { timestamps: true }
);

userSchema.index({ appleAppAccountToken: 1 }, { unique: true, sparse: true });
userSchema.index({ googlePlayObfuscatedAccountId: 1 }, { unique: true, sparse: true });

// Indexes
userSchema.index({ location: '2dsphere' }, { sparse: true });

const { formatUploadUrl } = require('../../utils/url.util');

userSchema.pre('save', function (next) {
  if (this.location && (!Array.isArray(this.location.coordinates) || this.location.coordinates.length !== 2)) {
    this.location = undefined;
  }
  if (this.profileImage) {
    this.profileImage = formatUploadUrl(this.profileImage);
  }
  if (this.avatar) {
    this.avatar = formatUploadUrl(this.avatar);
  }
  if (this.referenceFace && this.referenceFace.imagePath) {
    this.referenceFace.imagePath = formatUploadUrl(this.referenceFace.imagePath);
  }
  next();
});

module.exports = mongoose.model('User', userSchema);
