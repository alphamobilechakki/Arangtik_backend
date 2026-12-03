const path = require('path');
const fs = require('fs');
const Message = require('../modules/frequentConnect/message/message.model');
const Conversation = require('../modules/frequentConnect/conversation/conversation.model');
const fcAuditLogService = require('../modules/frequentConnect/audit/fcAuditLog.service');

const DEFAULT_AUTO_DELETE_MINUTES = 15;
let cronInterval = null;

/**
 * Delete physical voice file from disk if present
 */
const deleteVoiceFileIfExists = (voiceUrl) => {
  if (!voiceUrl) return;
  try {
    const urlPath = voiceUrl.split('?')[0];
    const filename = path.basename(urlPath);
    const voiceDir = path.resolve(process.cwd(), 'uploads/voice');
    const filePath = path.join(voiceDir, filename);

    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      console.log(`[Auto-Delete]: Removed voice file ${filename}`);
    }
  } catch (fileErr) {
    console.warn('[Auto-Delete]: Error deleting physical voice file:', fileErr.message);
  }
};

/**
 * Execute auto-delete cycle:
 * 1. Find messages whose per-conversation seen countdown (expiresAt <= now) has elapsed
 *    (plus any legacy seen messages without expiresAt in autoDelete: true conversations)
 * 2. Delete physical voice file (if any) and hard-delete the message
 * 3. Broadcast message-deleted & record audit log
 * 4. For affected conversations: if 0 messages remain in a DIRECT auto-delete chat,
 *    delete the conversation and notify participants; otherwise update lastMessage.
 */
const runAutoDeleteCycle = async () => {
  try {
    const now = new Date();
    const expiredMap = new Map();

    // Primary O(1) indexed query: messages with expiresAt <= now
    const scheduledMessages = await Message.find({
      expiresAt: { $ne: null, $lte: now },
    }).limit(200);

    for (const msg of scheduledMessages) {
      expiredMap.set(msg._id.toString(), msg);
    }

    // Legacy fallback: seen messages without expiresAt in autoDelete: true conversations
    const autoDeleteConvs = await Conversation.find({ autoDelete: true })
      .select('_id autoDeleteMinutes')
      .lean();

    if (autoDeleteConvs.length > 0) {
      const convDurationMap = new Map();
      let minCutoffMs = Infinity;

      for (const c of autoDeleteConvs) {
        const mins = Number(c.autoDeleteMinutes) > 0 ? Number(c.autoDeleteMinutes) : DEFAULT_AUTO_DELETE_MINUTES;
        const cutoff = new Date(now.getTime() - mins * 60 * 1000);
        convDurationMap.set(c._id.toString(), cutoff);
        if (cutoff.getTime() < minCutoffMs) {
          minCutoffMs = cutoff.getTime();
        }
      }

      const legacyCandidates = await Message.find({
        conversationId: { $in: autoDeleteConvs.map((c) => c._id) },
        expiresAt: null,
        recipientStatuses: {
          $elemMatch: {
            seenAt: { $ne: null, $lte: new Date(now.getTime() - 60 * 1000) },
          },
        },
      }).limit(100);

      for (const msg of legacyCandidates) {
        if (expiredMap.has(msg._id.toString())) continue;
        const cutoff = convDurationMap.get(msg.conversationId.toString());
        if (!cutoff) continue;

        const allSeenPastCutoff =
          Array.isArray(msg.recipientStatuses) &&
          msg.recipientStatuses.length > 0 &&
          msg.recipientStatuses.every((rs) => rs.seenAt && rs.seenAt <= cutoff);

        if (allSeenPastCutoff) {
          expiredMap.set(msg._id.toString(), msg);
        }
      }
    }

    if (expiredMap.size === 0) {
      return;
    }

    let messagesDeletedCount = 0;
    const affectedConversationIds = new Set();

    let io = null;
    try {
      const { getIO } = require('../config/socket.config');
      io = getIO();
    } catch (wsErr) {
      // Socket may not be active in non-server contexts
    }

    for (const msg of expiredMap.values()) {
      deleteVoiceFileIfExists(msg.voiceUrl);
      await Message.deleteOne({ _id: msg._id });
      messagesDeletedCount++;
      affectedConversationIds.add(msg.conversationId.toString());

      if (io) {
        io.of('/fc').to(`conversation:${msg.conversationId}`).emit('message-deleted', {
          messageId: msg._id,
          conversationId: msg.conversationId,
          reason: 'AUTO_DELETE_TIMER',
        });
      }

      fcAuditLogService.logEvent({
        eventCategory: 'AUTO_DELETE',
        action: 'AUTO_DELETE_SCRUBBED',
        conversationId: msg.conversationId,
        targetType: 'MESSAGE',
        targetId: msg._id,
        metadata: {
          deletedMessageId: msg._id,
          type: msg.type,
          hadVoice: !!msg.voiceUrl,
        },
      });
    }

    // Update or delete affected conversations
    for (const convId of affectedConversationIds) {
      try {
        const conv = await Conversation.findById(convId);
        if (!conv) continue;

        const remainingCount = await Message.countDocuments({ conversationId: conv._id });
        const conversationService = require('../modules/frequentConnect/conversation/conversation.service');
        const effective = await conversationService.resolveEffectiveAutoDelete(conv);

        if (remainingCount === 0 && effective.enabled && conv.type === 'DIRECT') {
          const participantIds = (conv.participants || []).map((p) => p.toString());
          const durationMinutes = effective.minutes || DEFAULT_AUTO_DELETE_MINUTES;

          await Conversation.deleteOne({ _id: conv._id });

          if (io) {
            const payload = {
              conversationId: conv._id,
              reason: 'AUTO_DELETE_EXPIRED',
              durationMinutes,
            };
            io.of('/fc').to(`conversation:${conv._id}`).emit('conversation-deleted', payload);
            for (const pid of participantIds) {
              io.of('/fc').to(`user:${pid}`).emit('conversation-deleted', payload);
            }
          }

          fcAuditLogService.logEvent({
            eventCategory: 'AUTO_DELETE',
            action: 'CONVERSATION_AUTO_DELETED',
            conversationId: conv._id,
            targetType: 'CONVERSATION',
            targetId: conv._id,
            metadata: { durationMinutes },
          });
        } else {
          const latestRemaining = await Message.findOne({ conversationId: conv._id }).sort({ createdAt: -1 });
          if (latestRemaining) {
            conv.lastMessage = {
              messageId: latestRemaining._id,
              content: latestRemaining.type === 'TEXT' ? latestRemaining.content : `[${latestRemaining.type}]`,
              senderId: latestRemaining.senderId,
              type: latestRemaining.type,
              sentAt: latestRemaining.createdAt,
            };
          } else {
            conv.lastMessage = {
              messageId: null,
              content: '',
              senderId: null,
              type: 'TEXT',
              sentAt: null,
            };
          }
          await conv.save();
        }
      } catch (convErr) {
        console.warn('[Auto-Delete]: Error updating/cleaning conversation:', convErr.message);
      }
    }

    if (messagesDeletedCount > 0) {
      console.log(
        `[Message Auto-Delete]: Permanently deleted ${messagesDeletedCount} messages across ${affectedConversationIds.size} conversation(s).`
      );
    }
  } catch (error) {
    console.error('[Message Auto-Delete Cron Error]:', error.message);
  }
};

/**
 * Start recurring auto-delete timer (runs every 30 seconds)
 */
const startAutoDeleteCron = (intervalMs = 30000) => {
  if (cronInterval) {
    clearInterval(cronInterval);
  }

  // Initial trigger after 5 seconds of server boot
  setTimeout(runAutoDeleteCycle, 5000);

  cronInterval = setInterval(runAutoDeleteCycle, intervalMs);
  console.log('⏰ Frequent Connect: Custom Auto-Delete scheduler active (runs every 30s)');
  return cronInterval;
};

const stopAutoDeleteCron = () => {
  if (cronInterval) {
    clearInterval(cronInterval);
    cronInterval = null;
  }
};

module.exports = {
  runAutoDeleteCycle,
  startAutoDeleteCron,
  stopAutoDeleteCron,
};
