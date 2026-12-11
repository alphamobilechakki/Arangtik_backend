const authService = require('./auth.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/apiResponse');
const { formatUploadUrl } = require('../../utils/url.util');
const { LandingPreferenceService } = require('./landingPreference.service');
const landingPreferenceService = new LandingPreferenceService();

class AuthController {
  /**
   * @desc    Send OTP to user phone via SMS and check if existing user
   * @route   POST /api/auth/send-otp
   * @access  Public
   */
  sendOtp = asyncHandler(async (req, res) => {
    const { phone } = req.body;
    const result = await authService.sendOtp(phone);
    return ApiResponse.success(res, result, 'OTP sent successfully to your mobile number');
  });

  /**
   * @desc    Verify OTP and login or register user (registers FCM device token if provided)
   * @route   POST /api/auth/verify-otp
   * @access  Public
   */
  verifyOtp = asyncHandler(async (req, res) => {
    const {
      phone,
      otp,
      name,
      preferredLanguage,
      fcmToken,
      deviceToken,
      platform,
      deviceId,
      deviceModel,
      appVersion,
      location,
      latitude,
      longitude,
      lat,
      lng,
      coordinates,
    } = req.body;
    const tokenToRegister = fcmToken || deviceToken || req.body?.token;
    const deviceData = tokenToRegister
      ? {
        token: tokenToRegister,
        platform,
        deviceId,
        deviceModel,
        appVersion,
      }
      : null;

    const locationData =
      location !== undefined
        ? location
        : latitude !== undefined ||
          longitude !== undefined ||
          lat !== undefined ||
          lng !== undefined ||
          coordinates !== undefined
          ? { latitude, longitude, lat, lng, coordinates }
          : undefined;

    const result = await authService.verifyOtp(phone, otp, name, deviceData, locationData, preferredLanguage);
    return ApiResponse.success(res, result, 'Authentication successful');
  });

  /**
   * @desc    Get currently logged in user profile
   * @route   GET /api/auth/me
   * @access  Private
   */
  getMe = asyncHandler(async (req, res) => {
    const user = await authService.getCurrentUser(req.user.id);
    return ApiResponse.success(res, user, 'User profile fetched successfully');
  });

  /**
   * @desc    Logout user (permanently deletes device token from DB if specified, or deletes all user device tokens)
   * @route   POST /api/auth/logout
   * @access  Private
   */
  logout = asyncHandler(async (req, res) => {
    const token = req.body?.fcmToken || req.body?.deviceToken || req.body?.token;
    if (req.user?.id) {
      try {
        const notificationService = require('../notification/notification.service');
        if (token) {
          await notificationService.deleteDeviceToken(req.user.id, token);
        } else {
          await notificationService.deleteAllUserDeviceTokens(req.user.id);
        }
      } catch (tokenErr) {
        console.warn('[Logout Token Deletion Warning]:', tokenErr.message);
        // Non-fatal, allow logout to succeed
      }
    }
    return ApiResponse.success(res, null, 'Logged out successfully');
  });

  /**
   * @desc    Update user profile details (name, gender, accountType, country, currency, preferredLanguage, autoPlay, profileImage / file)
   * @route   PATCH /api/auth/profile
   * @access  Private
   */
  updateProfile = asyncHandler(async (req, res) => {
    const file = req.file || (req.files?.image ? req.files.image[0] : (req.files?.profileImage ? req.files.profileImage[0] : null));
    const user = await authService.updateProfile(req.user.id, req.body, file);
    return ApiResponse.success(res, user, 'Profile updated successfully');
  });

  /**
   * @desc    Add or update user avatar (supports multipart file upload or JSON avatar URL)
   * @route   PATCH /api/auth/avatar
   * @access  Private
   */
  updateAvatar = asyncHandler(async (req, res) => {
    const file = req.file || (req.files?.avatar ? req.files.avatar[0] : (req.files?.image ? req.files.image[0] : null));
    const avatarValue = req.body?.avatar !== undefined ? req.body.avatar : (req.body?.avatarUrl !== undefined ? req.body.avatarUrl : req.body?.image);

    const result = await authService.updateAvatar(req.user.id, avatarValue, file, req.body || {});
    const message = result.aiProcessing ? 'Avatar generation started' : 'Avatar updated successfully';
    return ApiResponse.success(res, result, message);
  });

  /**
   * @desc    Get user avatar
   * @route   GET /api/auth/avatar
   * @access  Private
   */
  getAvatar = asyncHandler(async (req, res) => {
    const result = await authService.getAvatar(req.user.id);
    return ApiResponse.success(res, result, 'Avatar retrieved successfully');
  });

  /**
   * @desc    Upload user profile image & automatically register reference face embedding
   * @route   POST /api/auth/profile-image
   * @access  Private
   */
  uploadProfileImage = asyncHandler(async (req, res) => {
    const file = req.file;
    if (!file) {
      return res.status(400).json({
        success: false,
        statusCode: 400,
        message: 'No profile image file uploaded',
      });
    }

    const imagePath = formatUploadUrl(`/uploads/${file.filename}`);
    const result = await authService.updateProfileImage(req.user.id, imagePath, file.path);
    return ApiResponse.success(res, result, 'Profile image uploaded and reference face biometric registered successfully');
  });

  /**
   * @desc    Get user's top-level Frequent Connect 15-minute auto-delete setting
   * @route   GET /api/auth/fc-auto-delete
   * @access  Private
   */
  getFcAutoDeleteSetting = asyncHandler(async (req, res) => {
    const result = await authService.getFcAutoDeleteSetting(req.user.id);
    return ApiResponse.success(res, result, 'User auto-delete setting retrieved successfully');
  });

  /**
   * @desc    Toggle user's top-level Frequent Connect 15-minute auto-delete (ON / OFF)
   * @route   PATCH /api/auth/fc-auto-delete
   * @access  Private
   */
  updateFcAutoDeleteSetting = asyncHandler(async (req, res) => {
    const { autoDeleteEnabled } = req.body || {};
    const result = await authService.updateFcAutoDeleteSetting(req.user.id, autoDeleteEnabled);
    return ApiResponse.success(
      res,
      result,
      result.autoDeleteEnabled
        ? 'Top-level 15-minute auto-delete enabled for default chats'
        : 'Top-level 15-minute auto-delete disabled for default chats'
    );
  });

  getLandingPreference = asyncHandler(async (req, res) => {
    const result = await landingPreferenceService.get(req.user.id);
    return ApiResponse.success(res, result, 'Landing preference retrieved successfully');
  });

  updateLandingPreference = asyncHandler(async (req, res) => {
    const result = await landingPreferenceService.updateOverride(req.user.id, req.body.manualOverride);
    return ApiResponse.success(res, result, 'Landing preference updated successfully');
  });

  recordLandingUsage = asyncHandler(async (req, res) => {
    const result = await landingPreferenceService.recordUsage(req.user.id, req.body.events);
    return ApiResponse.success(res, result, 'Feature usage recorded successfully');
  });
}

module.exports = new AuthController();
