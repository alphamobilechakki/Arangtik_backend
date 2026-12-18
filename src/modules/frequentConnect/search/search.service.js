const Message = require('../message/message.model');
const Conversation = require('../conversation/conversation.model');
const Cluster = require('../cluster/cluster.model');
const Contact = require('../contact/contact.model');
const contactService = require('../contact/contact.service');
const User = require('../../auth/user.model');
const ApiError = require('../../../utils/apiError');

class SearchService {
  /**
   * Search messages by text query across all conversations user belongs to
   * Also searches user's saved/bookmarked messages even if auto-deleted from conversation
   */
  async searchMessages(userId, query = {}) {
    const { q, limit = 20, page = 1, conversationId } = query;

    if (!q || typeof q !== 'string' || !q.trim()) {
      throw new ApiError(400, 'Search query (q) is required');
    }

    const searchTerm = q.trim();
    const parsedLimit = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const skip = (parsedPage - 1) * parsedLimit;

    // 1. Get all conversation IDs the user participates in
    let targetConvIds = [];
    if (conversationId) {
      // Verify user has access to this conversation
      const conv = await Conversation.findOne({
        _id: conversationId,
        participants: userId,
      }).select('_id');
      if (!conv) {
        throw new ApiError(403, 'You do not have access to search this conversation');
      }
      targetConvIds = [conv._id];
    } else {
      const userConvs = await Conversation.find({ participants: userId })
        .select('_id')
        .lean();
      targetConvIds = userConvs.map((c) => c._id);
    }

    if (targetConvIds.length === 0) {
      return {
        results: [],
        pagination: { total: 0, page: parsedPage, limit: parsedLimit, pages: 0 },
      };
    }

    // 2. Query active/non-deleted messages matching regex or text
    const messageFilter = {
      conversationId: { $in: targetConvIds },
      deletedForEveryone: { $ne: true },
      content: { $regex: searchTerm, $options: 'i' },
      // Include messages where user is sender or recipient
      $or: [
        { senderId: userId },
        {
          recipientStatuses: {
            $elemMatch: {
              userId: userId,
            },
          },
        },
      ],
  };

  const[messages, total] = await Promise.all([
    Message.find(messageFilter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parsedLimit)
      .populate('senderId', 'name phone profileImage')
      .populate({
        path: 'conversationId',
        select: 'type clusterId participants',
        populate: { path: 'clusterId', select: 'name icon color' },
      })
      .lean(),
    Message.countDocuments(messageFilter),
  ]);

const formattedResults = messages.map((m) => {
  const isSender = (m.senderId?._id || m.senderId).toString() === userId.toString();
  const conv = m.conversationId;
  let conversationTitle = 'Direct Conversation';

  if (conv?.type === 'CLUSTER' && conv.clusterId) {
    conversationTitle = conv.clusterId.name;
  }

  return {
    messageId: m._id,
    conversationId: conv?._id,
    conversationType: conv?.type,
    conversationTitle,
    content: m.content,
    type: m.type,
    sender: m.senderId,
    isSender,
    createdAt: m.createdAt,
  };
});

return {
  results: formattedResults,
  pagination: {
    total,
    page: parsedPage,
    limit: parsedLimit,
    pages: Math.ceil(total / parsedLimit) || 1,
  },
};
  }

  /**
   * Search conversations & contacts (both on Arangtik and not on Arangtik) by name or phone
   */
  async searchConversations(userId, query = {}) {
    const { q, limit = 20 } = query;

    if (!q || typeof q !== 'string' || !q.trim()) {
      throw new ApiError(400, 'Search query (q) is required');
    }

    const searchTerm = q.trim();
    const parsedLimit = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
    const escapedTerm = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escapedTerm, 'i');
    const phoneDigits = searchTerm.replace(/\D/g, '');

    // 1. Find existing conversations user is part of
    const conversations = await Conversation.find({ participants: userId })
      .populate('participants', 'name phone profileImage')
      .populate('clusterId', 'name icon profileImage color type memberCount')
      .populate('lastMessage.senderId', 'name')
      .sort({ updatedAt: -1 })
      .lean();

    // Build savedName map for all direct conversation partners
    const partnerPhones = [];
    const directConvByPartnerId = new Map();
    for (const c of conversations) {
      if (c.type !== 'CLUSTER') {
        const partner = c.participants?.find(
          (p) => (p._id || p).toString() !== userId.toString()
        );
        if (partner) {
          directConvByPartnerId.set((partner._id || partner).toString(), c._id);
          if (partner.phone) partnerPhones.push(partner.phone);
        }
      }
    }
    const savedNameMap = await contactService.getSavedNameMap(userId, partnerPhones);

    const matched = conversations.filter((c) => {
      if (c.type === 'CLUSTER' && c.clusterId) {
        return regex.test(c.clusterId.name);
      }
      const partner = c.participants?.find(
        (p) => (p._id || p).toString() !== userId.toString()
      );
      if (!partner) return false;
      const resolved = contactService.resolveName(
        { phone: partner.phone, profileName: partner.name },
        savedNameMap
      );
      return (
        regex.test(resolved.displayName || '') ||
        regex.test(partner.name || '') ||
        regex.test(partner.phone || '')
      );
    });

    const matchedPartnerIds = new Set();
    const results = matched.slice(0, parsedLimit).map((c) => {
      const isCluster = c.type === 'CLUSTER';
      let title = '';
      let icon = '';
      let avatar = '';
      let partnerId = null;

      if (isCluster && c.clusterId) {
        title = c.clusterId.name;
        icon = c.clusterId.icon;
        avatar = c.clusterId.profileImage || '';
      } else {
        const partner = c.participants.find(
          (p) => (p._id || p).toString() !== userId.toString()
        );
        if (partner) {
          partnerId = partner._id;
          matchedPartnerIds.add(partner._id.toString());
        }
        const resolved = contactService.resolveName(
          { phone: partner?.phone, profileName: partner?.name },
          savedNameMap
        );
        title = resolved.displayName || 'Contact';
        avatar = partner?.profileImage || '';
      }

      return {
        id: c._id,
        type: c.type,
        title,
        icon,
        avatar,
        partnerId,
        isOnArangtik: true,
        action: 'VOICE_NOTE',
        lastMessage: c.lastMessage?.content || (c.lastMessage?.type ? `[${c.lastMessage.type}]` : ''),
        lastMessageTime: c.lastMessage?.sentAt || c.updatedAt,
      };
    });

    // 2. Search user's saved contacts (both on Arangtik and not on Arangtik)
    const contactConditions = [{ savedName: { $regex: escapedTerm, $options: 'i' } }];
    if (phoneDigits) {
      contactConditions.push({ phone: { $regex: phoneDigits } });
    }

    const matchingContacts = await Contact.find({
      ownerId: userId,
      $or: contactConditions,
    })
      .sort({ savedName: 1, _id: 1 })
      .limit(parsedLimit * 2)
      .lean();

    const contactPhones = matchingContacts.map((c) => c.phone);
    const registeredUsers = contactPhones.length
      ? await User.find({ phone: { $in: contactPhones } })
          .select('_id phone name profileImage')
          .lean()
      : [];
    const userByPhone = new Map(registeredUsers.map((u) => [u.phone, u]));

    const contactsOnArangtik = [];
    const contactsNotOnArangtik = [];

    for (const contact of matchingContacts) {
      const contactUser = userByPhone.get(contact.phone) || null;
      if (contactUser) {
        const contactUserIdStr = contactUser._id.toString();
        if (contactUserIdStr === userId.toString() || matchedPartnerIds.has(contactUserIdStr)) {
          continue;
        }
        if (contactsOnArangtik.length < parsedLimit) {
          contactsOnArangtik.push({
            userId: contactUser._id,
            phone: contact.phone,
            savedName: contact.savedName,
            profileName: contactUser.name || '',
            profileImage: contactUser.profileImage || '',
            isOnArangtik: true,
            action: 'VOICE_NOTE',
            conversationId: directConvByPartnerId.get(contactUserIdStr) || null,
          });
        }
      } else if (contactsNotOnArangtik.length < parsedLimit) {
        const waDigits = String(contact.phone || '').replace(/\D/g, '');
        const inviteText = `Hey ${contact.savedName || 'there'}, join me on Arangtik to send quick voice notes on Tiny Tiny Talks!`;
        contactsNotOnArangtik.push({
          phone: contact.phone,
          savedName: contact.savedName,
          isOnArangtik: false,
          action: 'WHATSAPP_INVITE',
          whatsappInviteUrl: `https://wa.me/${waDigits}?text=${encodeURIComponent(inviteText)}`,
        });
      }
    }

    return {
      results,
      count: results.length,
      contactsOnArangtik,
      contactsNotOnArangtik,
    };
  }
}

module.exports = new SearchService();
