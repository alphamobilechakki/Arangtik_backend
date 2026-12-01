const adminNotificationService = require('./adminNotification.service');
const asyncHandler = require('../../../utils/asyncHandler');
const ApiResponse = require('../../../utils/apiResponse');

class AdminNotificationController {
  /**
   * @desc    List all notification templates
   * @route   GET /api/admin/notifications/templates
   * @access  Private (Admin)
   */
  listTemplates = asyncHandler(async (req, res) => {
    const result = await adminNotificationService.listTemplates(req.query);
    return ApiResponse.success(res, result, 'Notification templates retrieved successfully');
  });

  /**
   * @desc    Get single notification template by key (with revision history)
   * @route   GET /api/admin/notifications/templates/:key
   * @access  Private (Admin)
   */
  getTemplate = asyncHandler(async (req, res) => {
    const template = await adminNotificationService.getTemplateByKey(req.params.key);
    return ApiResponse.success(res, template, 'Notification template retrieved successfully');
  });

  /**
   * @desc    Update notification template text, channels, or status
   * @route   PUT /api/admin/notifications/templates/:key
   * @access  Private (Admin)
   */
  updateTemplate = asyncHandler(async (req, res) => {
    const adminId = req.admin?._id || req.admin?.id || req.user?.id || null;
    const updated = await adminNotificationService.updateTemplate(
      req.params.key,
      req.body,
      adminId
    );
    return ApiResponse.success(res, updated, 'Notification template updated successfully');
  });

  /**
   * @desc    Rollback template to a previous revision version
   * @route   POST /api/admin/notifications/templates/:key/rollback/:version
   * @access  Private (Admin)
   */
  rollbackTemplate = asyncHandler(async (req, res) => {
    const adminId = req.admin?._id || req.admin?.id || req.user?.id || null;
    const updated = await adminNotificationService.rollbackTemplate(
      req.params.key,
      req.params.version,
      adminId
    );
    return ApiResponse.success(
      res,
      updated,
      `Template rolled back to version ${req.params.version}`
    );
  });

  /**
   * @desc    Preview rendered template with sample or custom variables
   * @route   POST /api/admin/notifications/templates/:key/preview
   * @access  Private (Admin)
   */
  previewTemplate = asyncHandler(async (req, res) => {
    const result = await adminNotificationService.previewTemplate(req.params.key, req.body);
    return ApiResponse.success(res, result, 'Template preview rendered successfully');
  });

  /**
   * @desc    Send a test push notification to a device token or user
   * @route   POST /api/admin/notifications/test
   * @access  Private (Admin)
   */
  sendTestNotification = asyncHandler(async (req, res) => {
    const result = await adminNotificationService.sendTestNotification(req.body);
    return ApiResponse.success(res, result, 'Test notification dispatched');
  });

  /**
   * @desc    Create and dispatch/schedule a broadcast campaign
   * @route   POST /api/admin/notifications/broadcast
   * @access  Private (Admin)
   */
  createCampaign = asyncHandler(async (req, res) => {
    const adminId = req.admin?._id || req.admin?.id || req.user?.id;
    const campaign = await adminNotificationService.createCampaign(req.body, adminId);
    return ApiResponse.created(res, campaign, 'Broadcast campaign created and queued');
  });

  /**
   * @desc    List broadcast campaigns
   * @route   GET /api/admin/notifications/campaigns
   * @access  Private (Admin)
   */
  listCampaigns = asyncHandler(async (req, res) => {
    const result = await adminNotificationService.listCampaigns(req.query);
    return ApiResponse.success(res, result, 'Broadcast campaigns retrieved successfully');
  });

  /**
   * @desc    Update or reschedule a scheduled broadcast campaign
   * @route   PATCH /api/admin/notifications/campaigns/:id
   * @access  Private (Admin)
   */
  updateCampaign = asyncHandler(async (req, res) => {
    const campaign = await adminNotificationService.updateCampaign(req.params.id, req.body);
    return ApiResponse.success(res, campaign, 'Broadcast campaign updated successfully');
  });

  /**
   * @desc    Cancel a scheduled broadcast campaign
   * @route   POST /api/admin/notifications/campaigns/:id/cancel
   * @access  Private (Admin)
   */
  cancelCampaign = asyncHandler(async (req, res) => {
    const campaign = await adminNotificationService.cancelCampaign(req.params.id);
    return ApiResponse.success(res, campaign, 'Broadcast campaign cancelled');
  });

  /**
   * @desc    Get notification delivery & token health analytics
   * @route   GET /api/admin/notifications/analytics
   * @access  Private (Admin)
   */
  getAnalytics = asyncHandler(async (req, res) => {
    const stats = await adminNotificationService.getAnalytics();
    return ApiResponse.success(res, stats, 'Notification analytics retrieved successfully');
  });
}

module.exports = new AdminNotificationController();
