const Message = require('./message.model');
const User = require('../../auth/user.model');
const Conversation = require('../conversation/conversation.model');
const conversationService = require('../conversation/conversation.service');
const contactService = require('../contact/contact.service');
const { sanitizeMessageContent } = require('./message.validation');
const { resolveUserPreferredLanguage } = require('./transcription.service');
const { deleteVoiceFileIfExists } = require('../../../utils/voiceFile.util');
const fcAuditLogService = require('../audit/fcAuditLog.service');
const ApiError = require('../../../utils/apiError');

const DELETED_MESSAGE_PLACEHOLDER = 'This message was deleted.';

class MessageService {
  async schedulePendingVoiceRepeats(conversationId, userId) {
    const conversation = await Conversation.findOne({ _id: conversationId, participants: userId }).lean();
    const preference = conversation?.userPreferences?.find((item) => item.userId.toString() === userId.toString());
    if (!conversation || !preference?.repeatVoiceNotifications || preference.muted) return 0;
    const messages = await Message.find({
      conversationId,
      type: 'VOICE',
      voiceUrl: { $ne: '' },
      senderId: { $ne: userId },
      deletedForEveryone: { $ne: true },
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
      recipientStatuses: { $elemMatch: { userId, seenAt: null } },
    }).select('_id recipientStatuses').lean();
    const { enqueueVoiceRepeatJob } = require('../../../queues/notification/notification.queue');
    const minutes = [10, 20].includes(Number(preference.voiceNotificationRepeatMinutes))
      ? Number(preference.voiceNotificationRepeatMinutes) : 10;
    for (const message of messages) {
      const status = message.recipientStatuses.find((item) => item.userId.toString() === userId.toString());
      if (!status) continue;
      const sequence = Number(status.voiceNotificationRepeatCount || 0) + 1;
      await enqueueVoiceRepeatJob({ messageId: message._id.toString(), userId: userId.toString(), sequence }, {
        delay: minutes * 60 * 1000,
        jobId: `fc-voice-repeat-${message._id}-${userId}-${sequence}`,
        replaceExisting: true,
      });
    }
    return messages.length;
  }

  async sendVoiceRepeatNotification({ messageId, userId, sequence }) {
    const message = await Message.findOne({ _id: messageId, type: 'VOICE', deletedForEveryone: { $ne: true } });
    const recipient = message?.recipientStatuses.find((item) => item.userId.toString() === String(userId));
    if (!message || !recipient || recipient.seenAt || (recipient.voiceNotificationRepeatCount || 0) + 1 !== Number(sequence)) {
      return { skipped: true, reason: 'MESSAGE_NO_LONGER_ELIGIBLE' };
    }
    const conversation = await Conversation.findOne({ _id: message.conversationId, participants: userId }).lean();
    const preference = conversation?.userPreferences?.find((item) => item.userId.toString() === String(userId));
    if (!preference?.repeatVoiceNotifications || preference.muted) return { skipped: true, reason: 'REPEATS_DISABLED_OR_MUTED' };

    const sender = await User.findById(message.senderId).select('name').lean();
    const clusterName = conversation.clusterId
      ? (await require('../cluster/cluster.model').findById(conversation.clusterId).select('name').lean())?.name
      : null;
    const notificationService = require('../../notification/notification.service');
    const delivery = await notificationService.sendToUser(userId, {
      title: clusterName ? `${sender?.name || 'Frequent Connect'} in ${clusterName}` : (sender?.name || 'Frequent Connect'),
      body: 'You have an unheard voice note',
      type: 'FC_VOICE_MESSAGE',
      data: {
        type: 'VOICE',
        messageId: String(message._id),
        conversationId: String(message.conversationId),
        senderId: String(message.senderId),
        repeatSequence: String(sequence),
        isRepeat: 'true',
      },
    });
    if (!delivery.success || delivery.sentCount < 1) {
      if (delivery.reason === 'NO_ACTIVE_TOKENS') {
        return { sent: false, reason: 'NO_ACTIVE_TOKENS' };
      }
      throw new Error(delivery.error || 'Voice repeat FCM delivery failed');
    }

    const now = new Date();
    const updated = await Message.findOneAndUpdate(
      { _id: messageId, type: 'VOICE', recipientStatuses: { $elemMatch: { userId, voiceNotificationRepeatCount: Number(sequence) - 1 } } },
      { $inc: { 'recipientStatuses.$.voiceNotificationRepeatCount': 1 }, $set: { 'recipientStatuses.$.voiceNotificationRepeatSentAt': now } },
      { new: true }
    ).lean();
    if (!updated) return { sent: true, countRecorded: false, stoppedAfterSeen: true };

    const currentRecipient = updated.recipientStatuses.find((item) => item.userId.toString() === String(userId));
    try {
      const { getIO } = require('../../../config/socket.config');
      getIO().of('/fc').to(`conversation:${message.conversationId}`).emit('voice-notification-repeat-update', {
        messageId: String(messageId), conversationId: String(message.conversationId),
        recipientId: String(userId), count: currentRecipient.voiceNotificationRepeatCount,
        sentAt: now,
      });
    } catch (_) { /* Socket updates are optional; message history contains the count. */ }
    await this.scheduleNextVoiceRepeat(messageId, userId, sequence, preference.voiceNotificationRepeatMinutes);
    return { sent: true, count: currentRecipient.voiceNotificationRepeatCount };
  }

  async scheduleNextVoiceRepeat(messageId, userId, sequence, minutes) {
    const message = await Message.findOne({ _id: messageId, type: 'VOICE', recipientStatuses: { $elemMatch: { userId, seenAt: null, voiceNotificationRepeatCount: Number(sequence) } } }).select('_id conversationId').lean();
    if (!message) return;
    const conversation = await Conversation.findOne({ _id: message.conversationId }).lean();
    const preference = conversation?.userPreferences?.find((item) => item.userId.toString() === String(userId));
    if (!preference?.repeatVoiceNotifications || preference.muted) return;
    const interval = [10, 20].includes(Number(preference.voiceNotificationRepeatMinutes)) ? Number(preference.voiceNotificationRepeatMinutes) : Number(minutes) || 10;
    const nextSequence = Number(sequence) + 1;
    const { enqueueVoiceRepeatJob } = require('../../../queues/notification/notification.queue');
    await enqueueVoiceRepeatJob({ messageId: String(messageId), userId: String(userId), sequence: nextSequence }, {
      delay: interval * 60 * 1000,
      jobId: `fc-voice-repeat-${messageId}-${userId}-${nextSequence}`,
    });
  }

  /** Fetch incoming voice notes this user has neither seen nor played, oldest first. */
  async getVoiceQueue(userId) {
    const messages = await Message.find({
      type: 'VOICE',
      voiceUrl: { $ne: '' },
      deletedForEveryone: { $ne: true },
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
      recipientStatuses: {
        $elemMatch: {
          userId,
          seenAt: null,
          playedAt: null,
          status: { $nin: ['SEEN', 'PLAYED'] },
        },
      },
    })
      .sort({ createdAt: 1, _id: 1 })
      .populate('senderId', 'name phone profileImage')
      .lean();

    const phones = messages.map((message) => message.senderId?.phone).filter(Boolean);
    const savedNameMap = await contactService.getSavedNameMap(userId, phones);
    const queue = messages.map((message) => {
      const sender = message.senderId;
      if (!sender) return message;
      const resolved = contactService.resolveName(
        { phone: sender.phone, profileName: sender.name },
        savedNameMap
      );
      return {
        ...message,
        senderId: {
          ...sender,
          username: resolved.displayName,
          displayName: resolved.displayName,
          profileName: resolved.profileName,
          isSavedContact: resolved.isSavedContact,
          savedName: resolved.savedName,
        },
      };
    });

    return { messages: queue, count: queue.length };
  }

  /** Mark only the caller's queued voice notes as seen; never modifies other recipients. */
  async markVoiceQueueSeen(userId, messageIds) {
    const uniqueIds = [...new Set(messageIds)];
    if (uniqueIds.length === 0) return { updatedCount: 0, messageIds: [] };

    const messages = await Message.find({
      _id: { $in: uniqueIds },
      type: 'VOICE',
      deletedForEveryone: { $ne: true },
      recipientStatuses: { $elemMatch: { userId } },
    }).select('_id');
    if (messages.length !== uniqueIds.length) {
      throw new ApiError(403, 'One or more messages are not voice notes available to this user');
    }

    const results = await Promise.all(
      uniqueIds.map((messageId) => this.updateMessageStatus(messageId, userId, 'SEEN'))
    );
    return {
      updatedCount: results.length,
      messageIds: results.map((result) => result.messageId),
    };
  }

  /** Delete selected messages for everyone when sent by the caller and not yet auto-deleted. */
  async deleteMessagesForEveryone(userId, messageIds) {
    const uniqueIds = [...new Set(messageIds)];
    const now = new Date();
    const messages = await Message.find({ _id: { $in: uniqueIds } }).lean();
    const messageById = new Map(messages.map((message) => [message._id.toString(), message]));
    const conversationIds = [...new Set(messages.map((message) => message.conversationId.toString()))];
    const accessibleConversations = await Conversation.find({
      _id: { $in: conversationIds },
      participants: userId,
    }).select('_id').lean();
    const accessibleConversationIds = new Set(accessibleConversations.map((conversation) => conversation._id.toString()));
    const results = [];

    for (const messageId of uniqueIds) {
      const message = messageById.get(messageId);
      if (
        !message ||
        message.senderId.toString() !== userId.toString() ||
        !accessibleConversationIds.has(message.conversationId.toString())
      ) {
        results.push({ messageId, status: 'NOT_FOUND_OR_NOT_AUTHORIZED' });
        continue;
      }

      if (message.deletedForEveryone) {
        results.push({ messageId, status: 'ALREADY_DELETED' });
        continue;
      }

      if (message.expiresAt && new Date(message.expiresAt) <= now) {
        results.push({ messageId, status: 'AUTO_DELETE_ELAPSED' });
        continue;
      }

      const tombstone = await Message.findOneAndUpdate(
        {
          _id: message._id,
          senderId: userId,
          deletedForEveryone: { $ne: true },
          $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
        },
        {
          $set: {
            deletedForEveryone: true,
            deletedForEveryoneAt: now,
            deletedForEveryoneBy: userId,
            originalType: message.type,
            content: DELETED_MESSAGE_PLACEHOLDER,
            voiceUrl: '',
            voiceDuration: 0,
            transcription: {
              status: 'NOT_REQUESTED',
              text: '',
              language: 'en',
              error: '',
              completedAt: null,
              attempt: 0,
            },
          },
        },
        { new: false }
      ).lean();

      if (!tombstone) {
        const latest = await Message.findById(message._id).select('deletedForEveryone expiresAt').lean();
        results.push({
          messageId,
          status: latest?.deletedForEveryone
            ? 'ALREADY_DELETED'
            : latest?.expiresAt && new Date(latest.expiresAt) <= new Date()
              ? 'AUTO_DELETE_ELAPSED'
              : 'NOT_DELETED',
        });
        continue;
      }

      if (tombstone.type === 'VOICE') deleteVoiceFileIfExists(tombstone.voiceUrl);

      const conversationUpdate = await Conversation.updateOne(
        { _id: tombstone.conversationId, 'lastMessage.messageId': tombstone._id },
        { $set: { 'lastMessage.content': DELETED_MESSAGE_PLACEHOLDER, updatedAt: now } }
      );

      try {
        const { getIO } = require('../../../config/socket.config');
        const room = getIO().of('/fc').to(`conversation:${tombstone.conversationId}`);
        room.emit('message-deleted-for-everyone', {
          messageId: tombstone._id,
          conversationId: tombstone.conversationId,
          senderId: tombstone.senderId,
          type: tombstone.type,
          deletedForEveryone: true,
          deletedForEveryoneAt: now,
          content: DELETED_MESSAGE_PLACEHOLDER,
        });
        if (conversationUpdate.modifiedCount > 0) {
          room.emit('conversation-updated', {
            conversationId: tombstone.conversationId,
            lastMessage: {
              messageId: tombstone._id,
              content: DELETED_MESSAGE_PLACEHOLDER,
              senderId: tombstone.senderId,
              type: tombstone.type,
              sentAt: tombstone.createdAt,
            },
          });
        }
      } catch (socketError) {
        // Socket may not be initialized for API or test contexts.
      }

      await fcAuditLogService.logEvent({
        eventCategory: 'MESSAGE',
        action: 'MESSAGE_DELETED_FOR_EVERYONE',
        actorId: userId,
        targetType: 'MESSAGE',
        targetId: tombstone._id,
        conversationId: tombstone.conversationId,
        metadata: { originalType: tombstone.type },
      });

      results.push({ messageId, status: 'DELETED', deletedForEveryoneAt: now });
    }

    return {
      updatedCount: results.filter((result) => result.status === 'DELETED').length,
      results,
    };
  }

  async retryVoiceTranscription(messageId, userId) {
    const message = await Message.findById(messageId);
    if (!message || message.type !== 'VOICE' || message.deletedForEveryone || !message.voiceUrl) {
      throw new ApiError(404, 'Voice message not found');
    }
    await conversationService.getConversationById(message.conversationId, userId);
    if (!['FAILED', 'NOT_REQUESTED'].includes(message.transcription?.status || 'NOT_REQUESTED')) {
      throw new ApiError(409, 'Transcription is already queued or completed');
    }
    const preferredLanguage = await resolveUserPreferredLanguage(
      message.senderId,
      message.transcription?.language || 'en'
    );
    message.transcription = {
      status: 'PENDING',
      text: '',
      language: preferredLanguage,
      error: '',
      completedAt: null,
      attempt: (message.transcription?.attempt || 0) + 1,
    };
    await message.save();
    try {
      const { enqueueVoiceTranscription } = require('../../../queues/fcTranscription/fcTranscription.queue');
      await enqueueVoiceTranscription(message._id, message.transcription.attempt);
    } catch (err) {
      message.transcription.status = 'FAILED';
      message.transcription.error = 'Transcription queue is unavailable';
      await message.save();
      throw new ApiError(503, 'Transcription service is temporarily unavailable');
    }
    return { messageId: message._id, status: 'PENDING' };
  }

  /**
   * Send a text message inside a conversation
   */
  async sendMessage(conversationId, senderId, data) {
    const conversation = await conversationService.getConversationById(conversationId, senderId);

    const directRequest = conversation.type === 'DIRECT' ? conversation.directRequest : null;
    if (directRequest?.status === 'DECLINED') {
      throw new ApiError(403, 'This message request was declined');
    }
    if (directRequest?.status === 'PENDING') {
      if (directRequest.recipientId.toString() === senderId.toString()) {
        await conversationService.respondToDirectMessageRequest(conversationId, senderId, 'ACCEPT');
        directRequest.status = 'ACCEPTED';
      } else if (directRequest.requesterId.toString() !== senderId.toString()) {
        throw new ApiError(403, 'You cannot send messages in this request');
      }
    }
    const isInitialDirectRequest =
      directRequest?.status === 'PENDING' &&
      directRequest.requesterId.toString() === senderId.toString() &&
      !conversation.lastMessage?.sentAt;

    const { content, type = 'TEXT', voiceUrl = '', voiceDuration = 0 } = data;
    const sanitizedContent = sanitizeMessageContent(content);

    // Build recipient statuses for all participants except sender
    const recipientStatuses = conversation.participants
      .filter((p) => (p._id || p).toString() !== senderId.toString())
      .map((p) => ({
        userId: p._id || p,
        status: 'SENT',
        statusAt: new Date(),
        seenAt: null,
        playedAt: null,
      }));

    const messageType = (type || 'TEXT').toUpperCase();
    const isVoiceWithUrl = messageType === 'VOICE' && Boolean(voiceUrl);
    const preferredLanguage = isVoiceWithUrl
      ? await resolveUserPreferredLanguage(senderId, 'en')
      : 'en';

    const message = await Message.create({
      conversationId,
      senderId,
      type: messageType,
      content: sanitizedContent,
      voiceUrl: voiceUrl ? voiceUrl.trim() : '',
      voiceDuration: Number(voiceDuration) || 0,
      transcription: isVoiceWithUrl
        ? { status: 'PENDING', language: preferredLanguage, attempt: 1 }
        : { status: 'NOT_REQUESTED' },
      status: 'SENT',
      recipientStatuses,
    });

    // Update conversation's lastMessage
    await Conversation.findByIdAndUpdate(conversationId, {
      lastMessage: {
        messageId: message._id,
        content: message.type === 'TEXT' ? message.content : `[${message.type}]`,
        senderId,
        type: message.type,
        sentAt: message.createdAt,
      },
      updatedAt: new Date(),
    });

    // Populate sender info for the response
    const populated = await Message.findById(message._id)
      .populate('senderId', 'name phone profileImage')
      .lean();

    // Trigger Socket.IO real-time delivery and offline FCM fallback
    try {
      const { getIO } = require('../../../config/socket.config');
      const { isUserOnline } = require('../frequentConnect.socket');
      const notificationService = require('../../notification/notification.service');
      const io = getIO();
      const fcNamespace = io.of('/fc');

      if (isInitialDirectRequest) {
        const recipientId = directRequest.recipientId.toString();
        fcNamespace.to(`user:${recipientId}`).emit('message-request', {
          conversationId: conversationId.toString(),
          message: populated,
        });
        fcNamespace.to(`conversation:${conversationId}`).emit('new-message', populated);
      } else {
        fcNamespace.to(`conversation:${conversationId}`).emit('new-message', populated);
      }

      // Offline FCM push notifications
      for (const participant of conversation.participants) {
        const participantId = (participant._id || participant).toString();
        if (participantId === senderId.toString()) continue;

        const userPreference = (conversation.userPreferences || []).find(
          (preference) => preference.userId.toString() === participantId
        );
        if (userPreference?.muted) continue;

        if (!isUserOnline(participantId)) {
          const senderName = populated.senderId?.name || 'Frequent Connect';
          const clusterName = conversation.clusterId?.name;
          const clusterIdStr = conversation.clusterId?._id
            ? conversation.clusterId._id.toString()
            : conversation.clusterId
              ? conversation.clusterId.toString()
              : '';
          const title = clusterName ? `${senderName} in ${clusterName}` : senderName;
          const body = message.type === 'VOICE'
            ? 'Sent a voice note'
            : message.type === 'TEXT'
              ? message.content
              : `Sent a ${message.type.toLowerCase()} message`;

          const pushData = {
            type: message.type,
            messageId: message._id.toString(),
            conversationId: conversationId.toString(),
            ...(clusterIdStr ? { clusterId: clusterIdStr } : {}),
            ...(message.type === 'VOICE' && message.voiceUrl ? { voiceUrl: message.voiceUrl } : {}),
            senderName,
            senderId: senderId.toString(),
          };

          const voiceApns = message.type === 'VOICE'
            ? {
                headers: {
                  'apns-priority': '10',
                },
                payload: {
                  aps: {
                    'content-available': 1,
                    'mutable-content': 1,
                    sound: 'tini_incoming.wav',
                  },
                },
              }
            : null;

          notificationService.sendToUser(participantId, {
            title: isInitialDirectRequest ? 'New message request' : title,
            body,
            type: isInitialDirectRequest
              ? 'FC_MESSAGE_REQUEST'
              : message.type === 'VOICE' ? 'FC_VOICE_MESSAGE' : 'FC_NEW_MESSAGE',
            data: pushData,
            ...(voiceApns ? { apns: voiceApns } : {}),
          }).catch((err) => console.warn('[FC FCM Push Error]:', err.message));
        }
      }

      if (message.type === 'VOICE' && message.voiceUrl) {
        for (const participant of conversation.participants) {
          const participantId = (participant._id || participant).toString();
          if (participantId === senderId.toString()) continue;
          const preference = (conversation.userPreferences || []).find((item) => item.userId.toString() === participantId);
          if (preference?.repeatVoiceNotifications && !preference.muted) {
            this.schedulePendingVoiceRepeats(conversationId, participantId)
              .catch((err) => console.warn('[FC Voice Repeat Schedule Error]:', err.message));
          }
        }
      }
    } catch (socketErr) {
      // Non-fatal if socket is not initialized in tests or CLI
    }

    if (message.type === 'VOICE' && message.voiceUrl) {
      try {
        const { enqueueVoiceTranscription } = require('../../../queues/fcTranscription/fcTranscription.queue');
        await enqueueVoiceTranscription(message._id, message.transcription.attempt || 1);
      } catch (queueErr) {
        await Message.findByIdAndUpdate(message._id, {
          $set: { 'transcription.status': 'FAILED', 'transcription.error': 'Transcription queue is unavailable' },
        });
        populated.transcription = {
          status: 'FAILED',
          text: '',
          language: preferredLanguage,
          error: 'Transcription queue is unavailable',
          completedAt: null,
          attempt: message.transcription.attempt || 1,
        };
        console.warn('[FC Transcription Queue Error]:', queueErr.message);
      }
    }

    return populated;
  }

  /**
   * Fetch paginated messages for a conversation
   */
  async getMessages(conversationId, userId, query = {}) {
    await conversationService.getConversationById(conversationId, userId);

    const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 50));
    const filter = { conversationId };

    if (query.before) {
      filter.createdAt = { $lt: new Date(query.before) };
    }

    const messages = await Message.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate('senderId', 'name phone profileImage')
      .lean();

    const phones = messages.map((m) => m.senderId?.phone).filter(Boolean);
    const savedNameMap = await contactService.getSavedNameMap(userId, phones);

    const resolvedMessages = messages.reverse().map((m) => {
      if (m.senderId && typeof m.senderId === 'object' && m.senderId.phone) {
        const resolved = contactService.resolveName(
          { phone: m.senderId.phone, profileName: m.senderId.name },
          savedNameMap
        );
        return {
          ...m,
          senderId: {
            ...m.senderId,
            displayName: resolved.displayName,
            profileName: resolved.profileName,
            isSavedContact: resolved.isSavedContact,
            savedName: resolved.savedName,
          },
        };
      }
      return m;
    });

    return {
      messages: resolvedMessages,
      hasMore: messages.length === limit,
    };
  }

  /**
   * Update message status (e.g. DELIVERED, SEEN, PLAYED)
   */
  async updateMessageStatus(messageId, userId, newStatus) {
    const message = await Message.findById(messageId);
    if (!message) {
      throw new ApiError(404, 'Message not found');
    }
    if (message.deletedForEveryone) {
      throw new ApiError(410, 'Message was deleted for everyone');
    }

    const statusUpper = newStatus.toUpperCase();

    // Recipient specific status update
    const recipientEntry = message.recipientStatuses.find(
      (rs) => rs.userId.toString() === userId.toString()
    );

    if (!recipientEntry) {
      throw new ApiError(403, 'User is not a recipient of this message');
    }

    const now = new Date();
    const statusOrder = { SENT: 0, DELIVERED: 1, SEEN: 2, PLAYED: 3 };
    if ((statusOrder[statusUpper] ?? -1) > (statusOrder[recipientEntry.status] ?? -1)) {
      recipientEntry.status = statusUpper;
      recipientEntry.statusAt = now;
    }

    if (statusUpper === 'SEEN' && !recipientEntry.seenAt) {
      recipientEntry.seenAt = now;
    }

    let shouldAcceptDirectRequest = false;
    if (statusUpper === 'PLAYED') {
      recipientEntry.playedAt = now;
      if (!recipientEntry.seenAt) {
        recipientEntry.seenAt = now;
      }

      if (message.type === 'VOICE') {
        const directRequest = await Conversation.findOne({
          _id: message.conversationId,
          type: 'DIRECT',
          'directRequest.recipientId': userId,
          'directRequest.status': 'PENDING',
        }).select('_id');
        if (directRequest) {
          shouldAcceptDirectRequest = true;
        }
      }
    }

    // Determine overall message status (lowest common denominator or highest reached)
    const allStatuses = message.recipientStatuses.map((rs) => rs.status);
    if (allStatuses.every((s) => s === 'PLAYED')) {
      message.status = 'PLAYED';
    } else if (allStatuses.some((s) => s === 'SEEN' || s === 'PLAYED')) {
      message.status = 'SEEN';
    } else if (allStatuses.some((s) => s === 'DELIVERED')) {
      message.status = 'DELIVERED';
    }

    // Start auto-delete countdown once all recipients have seen the message
    const allRecipientsSeen =
      message.recipientStatuses.length > 0 &&
      message.recipientStatuses.every((rs) => Boolean(rs.seenAt));

    if (allRecipientsSeen && !message.expiresAt) {
      const conv = await Conversation.findById(message.conversationId)
        .select('autoDeleteMode autoDelete autoDeleteMinutes participants')
        .lean();
      if (conv) {
        const effective = await conversationService.resolveEffectiveAutoDelete(conv);
        if (effective.enabled && effective.minutes) {
          message.expiresAt = new Date(now.getTime() + effective.minutes * 60 * 1000);
        }
      }
    }

    await message.save();

    if (shouldAcceptDirectRequest) {
      await conversationService.respondToDirectMessageRequest(
        message.conversationId,
        userId,
        'ACCEPT'
      );
    }

    return {
      messageId: message._id,
      status: message.status,
      recipientStatuses: message.recipientStatuses,
      expiresAt: message.expiresAt,
    };
  }

  /**
   * Bulk-mark all unread messages in a conversation as SEEN for a user
   */
  async markConversationAsSeen(conversationId, userId) {
    const conversation = await conversationService.getConversationById(conversationId, userId);
    const now = new Date();

    const unreadMessages = await Message.find({
      conversationId,
      deletedForEveryone: { $ne: true },
      recipientStatuses: {
        $elemMatch: {
          userId,
          seenAt: null,
        },
      },
    });

    if (!unreadMessages || unreadMessages.length === 0) {
      return { conversationId, updatedCount: 0, messageIds: [] };
    }

    const effective = await conversationService.resolveEffectiveAutoDelete(conversation);
    const updatedMessageIds = [];

    for (const message of unreadMessages) {
      const recipientEntry = message.recipientStatuses.find(
        (rs) => rs.userId.toString() === userId.toString()
      );
      if (!recipientEntry || recipientEntry.seenAt) continue;

      recipientEntry.seenAt = now;
      recipientEntry.statusAt = now;
      if (recipientEntry.status === 'SENT' || recipientEntry.status === 'DELIVERED') {
        recipientEntry.status = 'SEEN';
      }

      const allStatuses = message.recipientStatuses.map((rs) => rs.status);
      if (allStatuses.every((s) => s === 'PLAYED')) {
        message.status = 'PLAYED';
      } else if (allStatuses.some((s) => s === 'SEEN' || s === 'PLAYED')) {
        message.status = 'SEEN';
      }

      const allRecipientsSeen =
        message.recipientStatuses.length > 0 &&
        message.recipientStatuses.every((rs) => Boolean(rs.seenAt));

      if (allRecipientsSeen && effective.enabled && effective.minutes && !message.expiresAt) {
        message.expiresAt = new Date(now.getTime() + effective.minutes * 60 * 1000);
      }

      await message.save();
      updatedMessageIds.push(message._id);

      try {
        const { getIO } = require('../../../config/socket.config');
        const io = getIO();
        io.of('/fc').to(`conversation:${conversationId}`).emit('message-status-update', {
          messageId: message._id,
          conversationId,
          userId,
          status: 'SEEN',
          recipientStatuses: message.recipientStatuses,
          expiresAt: message.expiresAt,
        });
      } catch (wsErr) {
        // Non-fatal if socket is not initialized
      }
    }

    return {
      conversationId,
      updatedCount: updatedMessageIds.length,
      messageIds: updatedMessageIds,
    };
  }

}

module.exports = new MessageService();
