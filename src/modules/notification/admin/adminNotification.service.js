const NotificationTemplate = require('../template.model');
const NotificationCampaign = require('../campaign.model');
const Notification = require('../notification.model');
const DeviceToken = require('../deviceToken.model');
require('../../admin/auth/admin.model'); // Ensure Admin schema is registered for .populate()
const templateCache = require('../dispatcher/templateCache');
const {
  resolveLocalizedContent,
  validateTemplateSyntax,
} = require('../dispatcher/templateEngine');
const notificationService = require('../notification.service');
const { enqueueBroadcastJob } = require('../../../queues/notification/notification.queue');
const ApiError = require('../../../utils/apiError');

class AdminNotificationService {
  /**
   * List all notification templates with filtering and pagination
   */
  async listTemplates(query = {}) {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const filter = {};
    if (query.category && query.category !== 'ALL') {
      filter.category = query.category.toUpperCase().trim();
    }
    if (query.targetRole && query.targetRole !== 'ALL') {
      filter.targetRole = query.targetRole.toUpperCase().trim();
    }
    if (query.isActive !== undefined && query.isActive !== '') {
      filter.isActive = query.isActive === 'true' || query.isActive === true;
    }
    if (query.search) {
      const rx = new RegExp(query.search.trim(), 'i');
      filter.$or = [{ templateKey: rx }, { name: rx }, { description: rx }];
    }

    const [templates, total] = await Promise.all([
      NotificationTemplate.find(filter)
        .select('-history')
        .sort({ category: 1, templateKey: 1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      NotificationTemplate.countDocuments(filter),
    ]);

    return {
      templates,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * Get single template by key (including revision history)
   */
  async getTemplateByKey(key) {
    const templateKey = String(key).trim().toUpperCase();
    const template = await NotificationTemplate.findOne({ templateKey })
      .populate('updatedBy', 'name email')
      .lean();

    if (!template) {
      throw new ApiError(404, `Notification template "${templateKey}" not found`);
    }

    return template;
  }

  /**
   * Update template copy, channels, FCM config, or active status.
   * Lints {{variables}}, snapshots revision history, and invalidates Redis cache.
   */
  async updateTemplate(key, payload = {}, adminId = null) {
    const templateKey = String(key).trim().toUpperCase();
    const template = await NotificationTemplate.findOne({ templateKey });

    if (!template) {
      throw new ApiError(404, `Notification template "${templateKey}" not found`);
    }

    const allowedVars = template.variables || [];

    // 1. Validate syntax & variable whitelist for every provided language
    if (payload.languages) {
      for (const [lang, content] of Object.entries(payload.languages)) {
        if (!content) continue;
        if (content.title !== undefined) {
          const check = validateTemplateSyntax(content.title, allowedVars);
          if (!check.valid) {
            throw new ApiError(400, `Invalid title syntax (${lang}): ${check.errors.join('; ')}`);
          }
        }
        if (content.body !== undefined) {
          const check = validateTemplateSyntax(content.body, allowedVars);
          if (!check.valid) {
            throw new ApiError(400, `Invalid body syntax (${lang}): ${check.errors.join('; ')}`);
          }
        }
      }
    }

    if (payload.fcmConfig?.deepLink !== undefined) {
      const check = validateTemplateSyntax(payload.fcmConfig.deepLink, allowedVars);
      if (!check.valid) {
        throw new ApiError(400, `Invalid deepLink syntax: ${check.errors.join('; ')}`);
      }
    }

    // 2. Snapshot current state into revision history (keep last 20 revisions)
    template.history.unshift({
      version: template.version,
      languages: JSON.parse(JSON.stringify(template.languages)),
      fcmConfig: JSON.parse(JSON.stringify(template.fcmConfig)),
      channels: JSON.parse(JSON.stringify(template.channels)),
      isActive: template.isActive,
      updatedBy: template.updatedBy,
      changeNote: payload.changeNote || 'Updated via Admin Panel',
      updatedAt: template.updatedAt || new Date(),
    });
    if (template.history.length > 20) {
      template.history = template.history.slice(0, 20);
    }

    // 3. Apply updates
    if (payload.name !== undefined) template.name = payload.name;
    if (payload.description !== undefined) template.description = payload.description;
    if (payload.isActive !== undefined) template.isActive = payload.isActive;
    if (payload.bypassQuietHours !== undefined) template.bypassQuietHours = payload.bypassQuietHours;

    if (payload.languages) {
      for (const [lang, content] of Object.entries(payload.languages)) {
        if (!content) continue;
        template.languages[lang] = {
          title: content.title ?? template.languages[lang]?.title ?? '',
          body: content.body ?? template.languages[lang]?.body ?? '',
        };
      }
    }

    if (payload.channels) {
      template.channels = {
        ...template.channels.toObject(),
        ...payload.channels,
      };
    }

    if (payload.fcmConfig) {
      template.fcmConfig = {
        ...template.fcmConfig.toObject(),
        ...payload.fcmConfig,
      };
    }

    template.version = (template.version || 1) + 1;
    template.updatedBy = adminId;
    await template.save();

    // 4. Immediately invalidate Redis & L1 memory cache
    await templateCache.invalidateTemplate(templateKey);

    return template;
  }

  /**
   * Rollback template to a previous version from revision history
   */
  async rollbackTemplate(key, targetVersion, adminId = null) {
    const templateKey = String(key).trim().toUpperCase();
    const versionNum = parseInt(targetVersion, 10);
    const template = await NotificationTemplate.findOne({ templateKey });

    if (!template) {
      throw new ApiError(404, `Notification template "${templateKey}" not found`);
    }

    const revision = template.history.find((h) => h.version === versionNum);
    if (!revision) {
      throw new ApiError(404, `Version ${versionNum} not found in template history`);
    }

    return this.updateTemplate(
      templateKey,
      {
        languages: revision.languages,
        fcmConfig: revision.fcmConfig,
        channels: revision.channels,
        isActive: revision.isActive,
        changeNote: `Rolled back to version ${versionNum}`,
      },
      adminId
    );
  }

  /**
   * Render a live preview of a template using sampleVariables + custom overrides
   */
  async previewTemplate(key, { language = 'en', variables = {} } = {}) {
    const templateKey = String(key).trim().toUpperCase();
    const template = await NotificationTemplate.findOne({ templateKey }).lean();

    if (!template) {
      throw new ApiError(404, `Notification template "${templateKey}" not found`);
    }

    const mergedVars = {
      ...(template.sampleVariables || {}),
      ...(variables || {}),
    };

    const rendered = resolveLocalizedContent(template, language, mergedVars);
    return {
      templateKey,
      allowedVariables: template.variables,
      usedVariables: mergedVars,
      preview: rendered,
    };
  }

  /**
   * Send a test push notification to a specific device token or user ID
   */
  async sendTestNotification({
    templateKey,
    title,
    body,
    targetToken,
    userId,
    language = 'en',
    variables = {},
  }) {
    let finalTitle = title;
    let finalBody = body;
    let extraData = { isTest: 'true' };

    if (templateKey) {
      const template = await NotificationTemplate.findOne({
        templateKey: String(templateKey).trim().toUpperCase(),
      }).lean();

      if (!template) {
        throw new ApiError(404, `Notification template "${templateKey}" not found`);
      }

      const mergedVars = { ...(template.sampleVariables || {}), ...(variables || {}) };
      const rendered = resolveLocalizedContent(template, language, mergedVars);
      finalTitle = rendered.title;
      finalBody = rendered.body;
      extraData = {
        ...extraData,
        eventKey: template.templateKey,
        deepLink: rendered.deepLink,
      };
    }

    if (targetToken) {
      return notificationService.sendToToken(targetToken, {
        title: finalTitle,
        body: finalBody,
        data: extraData,
        type: 'SYSTEM',
      });
    }

    return notificationService.sendToUser(userId, {
      title: finalTitle,
      body: finalBody,
      data: extraData,
      type: 'SYSTEM',
    });
  }

  /**
   * Create and dispatch (or schedule) a broadcast notification campaign
   */
  async createCampaign(payload, adminId) {
    const scheduledDate = payload.scheduledAt ? new Date(payload.scheduledAt) : null;
    const isScheduledForFuture = Boolean(scheduledDate && scheduledDate.getTime() > Date.now());

    const campaign = await NotificationCampaign.create({
      title: payload.title.trim(),
      body: payload.body.trim(),
      imageUrl: payload.imageUrl || '',
      deepLink: payload.deepLink || '',
      data: payload.data || {},
      targetAudience: payload.targetAudience || 'ALL_USERS',
      targetClusterId: payload.targetClusterId || null,
      targetUserIds: payload.targetUserIds || [],
      fcmConfig: payload.fcmConfig || { channelId: 'arangtik_marketing', priority: 'normal' },
      respectQuietHours: payload.respectQuietHours !== false,
      status: isScheduledForFuture ? 'SCHEDULED' : 'QUEUED',
      scheduledAt: scheduledDate,
      createdBy: adminId,
    });

    // Immediate campaigns enqueue right away; future campaigns are picked up by broadcastScheduler.cron.js
    if (!isScheduledForFuture) {
      await enqueueBroadcastJob(campaign._id);
    }

    return campaign;
  }

  /**
   * Update or reschedule a SCHEDULED / DRAFT broadcast campaign
   */
  async updateCampaign(campaignId, payload = {}) {
    const campaign = await NotificationCampaign.findById(campaignId);
    if (!campaign) {
      throw new ApiError(404, 'Campaign not found');
    }
    if (!['SCHEDULED', 'DRAFT'].includes(campaign.status)) {
      throw new ApiError(400, `Cannot modify campaign in "${campaign.status}" state`);
    }

    if (payload.title !== undefined) campaign.title = String(payload.title).trim();
    if (payload.body !== undefined) campaign.body = String(payload.body).trim();
    if (payload.deepLink !== undefined) campaign.deepLink = String(payload.deepLink).trim();
    if (payload.targetAudience !== undefined) campaign.targetAudience = payload.targetAudience;

    if (payload.scheduledAt !== undefined) {
      const nextDate = payload.scheduledAt ? new Date(payload.scheduledAt) : null;
      if (nextDate && Number.isNaN(nextDate.getTime())) {
        throw new ApiError(400, 'Invalid scheduledAt date format');
      }
      campaign.scheduledAt = nextDate;
      campaign.status = nextDate && nextDate.getTime() > Date.now() ? 'SCHEDULED' : 'QUEUED';
    }

    await campaign.save();

    if (campaign.status === 'QUEUED') {
      await enqueueBroadcastJob(campaign._id);
    }

    return campaign;
  }

  /**
   * Cancel a SCHEDULED / DRAFT broadcast campaign before it fires
   */
  async cancelCampaign(campaignId) {
    const campaign = await NotificationCampaign.findById(campaignId);
    if (!campaign) {
      throw new ApiError(404, 'Campaign not found');
    }
    if (!['SCHEDULED', 'DRAFT'].includes(campaign.status)) {
      throw new ApiError(400, `Cannot cancel campaign in "${campaign.status}" state`);
    }

    campaign.status = 'CANCELLED';
    await campaign.save();
    return campaign;
  }

  /**
   * List broadcast campaigns with pagination
   */
  async listCampaigns(query = {}) {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const filter = {};
    if (query.status && query.status !== 'ALL') {
      filter.status = query.status.toUpperCase();
    }

    const [campaigns, total] = await Promise.all([
      NotificationCampaign.find(filter)
        .populate('createdBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      NotificationCampaign.countDocuments(filter),
    ]);

    return {
      campaigns,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * Notification system delivery & token health analytics
   */
  async getAnalytics() {
    const [
      totalTemplates,
      activeTemplates,
      notificationStats,
      tokenStats,
      campaignStats,
    ] = await Promise.all([
      NotificationTemplate.countDocuments(),
      NotificationTemplate.countDocuments({ isActive: true }),
      Notification.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      DeviceToken.aggregate([
        {
          $group: {
            _id: { platform: '$platform', isActive: '$isActive' },
            count: { $sum: 1 },
          },
        },
      ]),
      NotificationCampaign.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
    ]);

    const deliverySummary = { DELIVERED: 0, FAILED: 0, PENDING: 0 };
    notificationStats.forEach((s) => {
      if (s._id) deliverySummary[s._id] = s.count;
    });

    let activeTokens = 0;
    let inactiveTokens = 0;
    const byPlatform = {};
    tokenStats.forEach((t) => {
      const platform = t._id?.platform || 'OTHER';
      if (!byPlatform[platform]) byPlatform[platform] = { active: 0, inactive: 0 };
      if (t._id?.isActive) {
        activeTokens += t.count;
        byPlatform[platform].active += t.count;
      } else {
        inactiveTokens += t.count;
        byPlatform[platform].inactive += t.count;
      }
    });

    return {
      templates: {
        total: totalTemplates,
        active: activeTemplates,
        inactive: totalTemplates - activeTemplates,
      },
      deliveries: deliverySummary,
      deviceTokens: {
        active: activeTokens,
        inactive: inactiveTokens,
        byPlatform,
      },
      campaigns: campaignStats.reduce((acc, c) => {
        acc[c._id] = c.count;
        return acc;
      }, {}),
    };
  }
}

module.exports = new AdminNotificationService();
