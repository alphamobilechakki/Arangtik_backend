const Conversation = require('./conversation.model');
const Cluster = require('../cluster/cluster.model');
const User = require('../../auth/user.model');
const contactService = require('../contact/contact.service');
const ApiError = require('../../../utils/apiError');
const mongoose = require('mongoose');

const AUTO_DELETE_PRESETS = [
  { label: 'Default (Global 15m)', minutes: null, mode: 'INHERIT', isDefault: true },
  { label: '5 min', minutes: 5, mode: 'CUSTOM' },
  { label: '15 min', minutes: 15, mode: 'CUSTOM' },
  { label: '1 hour', minutes: 60, mode: 'CUSTOM' },
  { label: '24 hours', minutes: 1440, mode: 'CUSTOM' },
  { label: 'Off', minutes: 0, mode: 'OFF' },
];

class ConversationService {
  /**
   * Get or create a direct 1:1 conversation between two users
   */
  async getOrCreateDirectConversation(userId, targetUserId) {
    if (userId.toString() === targetUserId.toString()) {
      throw new ApiError(400, 'Cannot create a direct conversation with yourself');
    }

    const targetUser = await User.findById(targetUserId).select('_id name phone status').lean();
    if (!targetUser) {
      throw new ApiError(404, 'Recipient user not found');
    }

    let conversation = await Conversation.findOne({
      type: 'DIRECT',
      participants: { $all: [userId, targetUserId], $size: 2 },
    }).populate('participants', 'name phone profileImage status');

    if (!conversation) {
      conversation = await Conversation.create({
        type: 'DIRECT',
        participants: [userId, targetUserId],
        directRequest: {
          requesterId: userId,
          recipientId: targetUserId,
          status: 'PENDING',
        },
        autoDeleteMode: 'INHERIT',
      });
      const effective = await this.resolveEffectiveAutoDelete(conversation);
      conversation.autoDelete = effective.enabled;
      conversation.autoDeleteMinutes = effective.minutes || 15;
      await conversation.save();
      conversation = await conversation.populate('participants', 'name phone profileImage status');
    }

    if (conversation.directRequest?.status === 'DECLINED') {
      throw new ApiError(403, 'This direct message request was declined');
    }
    if (
      conversation.directRequest?.status === 'PENDING' &&
      conversation.directRequest.recipientId?.toString() === userId.toString()
    ) {
      throw new ApiError(409, 'This conversation is waiting for your response in message requests');
    }

    return conversation;
  }

  /**
   * Ensure a cluster has an associated conversation
   */
  async getOrCreateClusterConversation(clusterId, participantIds = []) {
    let conversation = await Conversation.findOne({
      type: 'CLUSTER',
      clusterId,
    });

    if (!conversation) {
      conversation = await Conversation.create({
        type: 'CLUSTER',
        clusterId,
        participants: participantIds,
      });

      await Cluster.findByIdAndUpdate(clusterId, { conversationId: conversation._id });
    } else if (participantIds.length > 0) {
      conversation.participants = participantIds;
      await conversation.save();
    }

    return conversation;
  }

  /**
   * Fetch all conversations for a user with preview of last message & partner info
   */
  async getUserConversations(userId) {
    const conversations = await Conversation.find({
      participants: userId,
      $or: [
        { type: 'CLUSTER' },
        {
          type: 'DIRECT',
          $or: [
            { 'directRequest.status': 'ACCEPTED' },
            { 'directRequest.status': { $exists: false } },
            {
              'directRequest.status': 'PENDING',
              'directRequest.requesterId': userId,
              'lastMessage.sentAt': { $ne: null },
            },
          ],
        },
      ],
    })
      .populate('participants', 'name phone profileImage status')
      .populate('clusterId', 'name icon color priority type memberCount')
      .populate('lastMessage.senderId', 'name phone')
      .sort({ updatedAt: -1 })
      .lean();

    const conversationIds = conversations.map((c) => c._id);
    const unreadCounts = conversationIds.length
      ? await require('../message/message.model').aggregate([
        { $match: { conversationId: { $in: conversationIds }, recipientStatuses: { $elemMatch: { userId: new mongoose.Types.ObjectId(userId), status: { $in: ['SENT', 'DELIVERED'] } } } } },
        { $group: { _id: '$conversationId', count: { $sum: 1 } } },
      ])
      : [];
    const unreadByConversation = new Map(unreadCounts.map((x) => [x._id.toString(), x.count]));

    for (const conv of conversations) {
      const preference = (conv.userPreferences || []).find((p) => p.userId.toString() === userId.toString());
      conv.isPinned = Boolean(preference?.pinned);
      conv.isMuted = Boolean(preference?.muted);
      conv.repeatVoiceNotifications = Boolean(preference?.repeatVoiceNotifications);
      conv.voiceNotificationRepeatMinutes = preference?.voiceNotificationRepeatMinutes || 10;
      conv.unreadCount = unreadByConversation.get(conv._id.toString()) || 0;
      const effective = await this.resolveEffectiveAutoDelete(conv);
      conv.effectiveAutoDelete = effective;
      conv.autoDelete = effective.enabled;
      if (effective.minutes) {
        conv.autoDeleteMinutes = effective.minutes;
      }
    }

    conversations.sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || new Date(b.updatedAt) - new Date(a.updatedAt));

    await this._resolveConversationNames(conversations, userId);

    return conversations;
  }

  async getDirectMessageRequests(userId, query = {}) {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(query.limit, 10) || 20));
    const filter = {
      type: 'DIRECT',
      'directRequest.recipientId': userId,
      'directRequest.status': { $in: ['PENDING', 'DECLINED'] },
      'lastMessage.sentAt': { $ne: null },
    };
    const [conversations, total] = await Promise.all([
      Conversation.find(filter)
        .sort({ updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('directRequest.requesterId', 'name phone profileImage')
        .lean(),
      Conversation.countDocuments(filter),
    ]);

    return {
      results: conversations,
      pagination: { total, page, limit, pages: Math.ceil(total / limit) || 1 },
    };
  }

  async respondToDirectMessageRequest(conversationId, userId, action) {
    const response = String(action || '').toUpperCase();
    if (!['ACCEPT', 'DECLINE'].includes(response)) {
      throw new ApiError(400, 'action must be ACCEPT or DECLINE');
    }

    const conversation = await Conversation.findOne({ _id: conversationId, type: 'DIRECT' });
    if (!conversation) throw new ApiError(404, 'Message request not found');
    if (conversation.directRequest?.recipientId?.toString() !== userId.toString()) {
      throw new ApiError(403, 'Only the request recipient can respond');
    }

    const status = conversation.directRequest.status;
    if (status === 'ACCEPTED' && response === 'ACCEPT') {
      return { conversationId, status };
    }
    if (status === 'DECLINED' && response === 'DECLINE') {
      return { conversationId, status };
    }
    if (status !== 'PENDING') {
      throw new ApiError(409, 'Message request is no longer pending');
    }

    const nextStatus = response === 'ACCEPT' ? 'ACCEPTED' : 'DECLINED';
    const updatedConversation = await Conversation.findOneAndUpdate(
      {
        _id: conversationId,
        type: 'DIRECT',
        'directRequest.recipientId': userId,
        'directRequest.status': 'PENDING',
      },
      {
        $set: {
          'directRequest.status': nextStatus,
          'directRequest.respondedAt': new Date(),
        },
      },
      { new: true }
    ).select('directRequest.status');

    if (!updatedConversation) {
      const latest = await Conversation.findById(conversationId).select('directRequest.status').lean();
      if (latest?.directRequest?.status === nextStatus) {
        return { conversationId, status: nextStatus };
      }
      throw new ApiError(409, 'Message request was already answered');
    }

    try {
      const { getIO } = require('../../../config/socket.config');
      const io = getIO();
      io.of('/fc').to(`user:${conversation.directRequest.requesterId}`).emit('message-request-updated', {
        conversationId: conversation._id,
        status: nextStatus,
      });
    } catch (_) {
      // Realtime updates are optional; clients can refresh the request list.
    }

    return { conversationId, status: nextStatus };
  }

  async updateUserPreferences(conversationId, userId, updates = {}) {
    const conversation = await Conversation.findOne({ _id: conversationId, participants: userId });
    if (!conversation) throw new ApiError(404, 'Conversation not found');
    const allowed = {};
    for (const key of ['pinned', 'muted', 'repeatVoiceNotifications']) {
      if (updates[key] !== undefined) {
        if (typeof updates[key] !== 'boolean') throw new ApiError(400, `${key} must be a boolean`);
        allowed[key] = updates[key];
      }
    }
    if (updates.voiceNotificationRepeatMinutes !== undefined) {
      const minutes = Number(updates.voiceNotificationRepeatMinutes);
      if (![10, 20].includes(minutes)) throw new ApiError(400, 'voiceNotificationRepeatMinutes must be 10 or 20');
      allowed.voiceNotificationRepeatMinutes = minutes;
    }
    if (!Object.keys(allowed).length) throw new ApiError(400, 'Provide a supported conversation preference');
    let preference = conversation.userPreferences.find((p) => p.userId.toString() === userId.toString());
    if (!preference) {
      conversation.userPreferences.push({ userId, pinned: false, muted: false, repeatVoiceNotifications: false });
      preference = conversation.userPreferences[conversation.userPreferences.length - 1];
    }
    Object.assign(preference, allowed);
    await conversation.save();
    if (allowed.repeatVoiceNotifications === true || allowed.voiceNotificationRepeatMinutes !== undefined || allowed.muted === false) {
      await require('../message/message.service').schedulePendingVoiceRepeats(conversationId, userId);
    }
    return {
      conversationId,
      pinned: preference.pinned,
      muted: preference.muted,
      repeatVoiceNotifications: preference.repeatVoiceNotifications,
      voiceNotificationRepeatMinutes: preference.voiceNotificationRepeatMinutes,
    };
  }

  /**
   * Resolve per-viewer display names for participants & lastMessage.senderId
   */
  async _resolveConversationNames(conversations, viewerId) {
    if (!Array.isArray(conversations) || conversations.length === 0) return;

    const phones = [];
    for (const conv of conversations) {
      for (const p of conv.participants || []) {
        if (p && p.phone) phones.push(p.phone);
      }
      if (conv.lastMessage?.senderId?.phone) {
        phones.push(conv.lastMessage.senderId.phone);
      }
    }

    const savedNameMap = await contactService.getSavedNameMap(viewerId, phones);

    for (const conv of conversations) {
      if (Array.isArray(conv.participants)) {
        conv.participants = conv.participants.map((p) => {
          if (!p || typeof p !== 'object' || !p.phone) return p;
          const resolved = contactService.resolveName(
            { phone: p.phone, profileName: p.name },
            savedNameMap
          );
          return {
            ...p,
            displayName: resolved.displayName,
            profileName: resolved.profileName,
            isSavedContact: resolved.isSavedContact,
            savedName: resolved.savedName,
          };
        });
      }

      if (conv.lastMessage?.senderId && typeof conv.lastMessage.senderId === 'object' && conv.lastMessage.senderId.phone) {
        const s = conv.lastMessage.senderId;
        const resolved = contactService.resolveName(
          { phone: s.phone, profileName: s.name },
          savedNameMap
        );
        conv.lastMessage.senderId = {
          ...s,
          displayName: resolved.displayName,
          profileName: resolved.profileName,
          isSavedContact: resolved.isSavedContact,
          savedName: resolved.savedName,
        };
      }
    }
  }

  /**
   * Get conversation details by ID with access check
   */
  async getConversationById(conversationId, userId) {
    const conversation = await Conversation.findById(conversationId)
      .populate('participants', 'name phone profileImage status')
      .populate('clusterId', 'name icon color priority type memberCount')
      .populate('lastMessage.senderId', 'name phone')
      .lean();

    if (!conversation) {
      throw new ApiError(404, 'Conversation not found');
    }

    const isParticipant = conversation.participants.some(
      (p) => (p._id || p).toString() === userId.toString()
    );

    if (!isParticipant) {
      throw new ApiError(403, 'You are not a participant in this conversation');
    }

    const effective = await this.resolveEffectiveAutoDelete(conversation);
    const ownPreference = (conversation.userPreferences || []).find((p) => p.userId.toString() === userId.toString());
    conversation.repeatVoiceNotifications = Boolean(ownPreference?.repeatVoiceNotifications);
    conversation.voiceNotificationRepeatMinutes = ownPreference?.voiceNotificationRepeatMinutes || 10;
    conversation.effectiveAutoDelete = effective;
    conversation.autoDelete = effective.enabled;
    if (effective.minutes) {
      conversation.autoDeleteMinutes = effective.minutes;
    }

    await this._resolveConversationNames([conversation], userId);

    return conversation;
  }

  /**
   * Resolve effective 2-level auto-delete policy for a conversation.
   * Priority: Conversation Level (OFF / CUSTOM) > User Top-Level (15-min ON/OFF).
   */
  async resolveEffectiveAutoDelete(conversation) {
    const mode = conversation.autoDeleteMode || 'INHERIT';

    if (mode === 'OFF') {
      return {
        enabled: false,
        minutes: null,
        mode: 'OFF',
        source: 'CONVERSATION_OVERRIDE',
      };
    }

    if (mode === 'CUSTOM') {
      const mins = Number(conversation.autoDeleteMinutes) > 0 ? Number(conversation.autoDeleteMinutes) : 15;
      return {
        enabled: true,
        minutes: mins,
        mode: 'CUSTOM',
        source: 'CONVERSATION_OVERRIDE',
      };
    }

    // INHERIT: fall back to User Top-Level 15-minute ON/OFF setting
    const participantIds = (conversation.participants || []).map((p) => p._id || p);
    let anyUserEnabled = true;

    if (participantIds.length > 0) {
      const users = await User.find({ _id: { $in: participantIds } })
        .select('fcSettings')
        .lean();
      if (users.length > 0) {
        anyUserEnabled = users.some((u) => u.fcSettings?.autoDeleteEnabled !== false);
      }
    }

    return {
      enabled: anyUserEnabled,
      minutes: anyUserEnabled ? 15 : null,
      mode: 'INHERIT',
      source: 'USER_TOP_LEVEL',
    };
  }

  /**
   * Return preset auto-delete timer options for the client UI
   */
  getAutoDeletePresets() {
    return AUTO_DELETE_PRESETS;
  }

  /**
   * Toggle or update conversation-level auto-delete timer (default: true, 15 minutes after seen)
   */
  async toggleAutoDelete(conversationId, userId, payload) {
    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      throw new ApiError(404, 'Conversation not found');
    }

    const isParticipant = conversation.participants.some(
      (p) => p.toString() === userId.toString()
    );
    if (!isParticipant) {
      throw new ApiError(403, 'You are not a participant in this conversation');
    }

    // Support both legacy boolean argument and { autoDelete, autoDeleteMinutes, autoDeleteMode } object
    const options =
      typeof payload === 'boolean' ? { autoDelete: payload } : payload || {};

    if (options.autoDeleteMode === 'INHERIT') {
      conversation.autoDeleteMode = 'INHERIT';
      const inherited = await this.resolveEffectiveAutoDelete(conversation);
      conversation.autoDelete = inherited.enabled;
      conversation.autoDeleteMinutes = 15;
    } else if (
      options.autoDeleteMode === 'OFF' ||
      options.autoDeleteMinutes === 0 ||
      options.autoDelete === false
    ) {
      conversation.autoDeleteMode = 'OFF';
      conversation.autoDelete = false;
    } else if (typeof options.autoDeleteMinutes === 'number' && options.autoDeleteMinutes >= 1) {
      conversation.autoDeleteMode = 'CUSTOM';
      conversation.autoDeleteMinutes = options.autoDeleteMinutes;
      conversation.autoDelete = true;
    } else if (options.autoDeleteMode === 'CUSTOM' || options.autoDelete === true) {
      conversation.autoDeleteMode = 'CUSTOM';
      conversation.autoDelete = true;
      if (!conversation.autoDeleteMinutes || conversation.autoDeleteMinutes < 1) {
        conversation.autoDeleteMinutes = 15;
      }
    } else {
      // Legacy no-argument toggle
      const current = await this.resolveEffectiveAutoDelete(conversation);
      if (current.enabled) {
        conversation.autoDeleteMode = 'OFF';
        conversation.autoDelete = false;
      } else {
        conversation.autoDeleteMode = 'CUSTOM';
        conversation.autoDelete = true;
      }
    }

    await conversation.save();
    const effective = await this.resolveEffectiveAutoDelete(conversation);

    // If auto-delete is disabled, clear pending expirations so messages stay saved
    if (!effective.enabled) {
      const Message = require('../message/message.model');
      await Message.updateMany(
        { conversationId: conversation._id, expiresAt: { $ne: null } },
        { $set: { expiresAt: null } }
      );
    }

    // Broadcast real-time update to conversation participants via Socket.IO
    try {
      const { getIO } = require('../../../config/socket.config');
      const io = getIO();
      io.of('/fc').to(`conversation:${conversationId}`).emit('conversation-updated', {
        conversationId: conversation._id,
        autoDelete: effective.enabled,
        autoDeleteMinutes: effective.minutes || conversation.autoDeleteMinutes,
        autoDeleteMode: conversation.autoDeleteMode,
        effectiveAutoDelete: effective,
      });
    } catch (wsErr) {
      // Non-fatal if socket is not initialized
    }

    // Log audit event
    try {
      const fcAuditLogService = require('../audit/fcAuditLog.service');
      fcAuditLogService.logEvent({
        eventCategory: 'AUTO_DELETE',
        action: 'AUTO_DELETE_SCHEDULED',
        actorId: userId,
        conversationId: conversation._id,
        targetType: 'CONVERSATION',
        targetId: conversation._id,
        metadata: {
          autoDeleteMode: conversation.autoDeleteMode,
          autoDelete: effective.enabled,
          autoDeleteMinutes: effective.minutes,
          source: effective.source,
        },
      });
    } catch (auditErr) {
      // Non-fatal
    }

    return {
      conversationId: conversation._id,
      autoDeleteMode: conversation.autoDeleteMode,
      autoDelete: effective.enabled,
      autoDeleteMinutes: effective.minutes || conversation.autoDeleteMinutes,
      effectiveAutoDelete: effective,
    };
  }

  /**
   * Synchronize cluster participants with its cluster conversation
   */
  async syncClusterParticipants(clusterId) {
    const cluster = await Cluster.findById(clusterId).select('members').lean();
    if (!cluster) return null;

    const participantIds = (cluster.members || [])
      .filter((m) => m.status === 'ACTIVE' && m.userId)
      .map((m) => m.userId);

    let conversation = await Conversation.findOne({ type: 'CLUSTER', clusterId });
    if (conversation) {
      conversation.participants = participantIds;
      await conversation.save();
    } else {
      conversation = await this.getOrCreateClusterConversation(clusterId, participantIds);
    }

    return conversation;
  }
}

module.exports = new ConversationService();
