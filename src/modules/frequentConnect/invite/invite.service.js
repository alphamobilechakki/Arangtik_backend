const Cluster = require('../cluster/cluster.model');
const User = require('../../auth/user.model');
const ApiError = require('../../../utils/apiError');
const { formatPhoneNumber } = require('../../../utils/sms.service');
const memberService = require('../member/member.service');

class InviteService {
  /**
   * Create an invite for a non-Arangtik user
   */
  async createInvite(inviterId, inviteePhone, clusterId) {
    const phone = formatPhoneNumber(inviteePhone);
    const result = await memberService.addMembers(clusterId, inviterId, [{ phone }]);
    const invited = result.invited[0];
    if (!invited && result.alreadyExists.length) {
      const cluster = await Cluster.findById(clusterId).select('members').lean();
      const existingMember = (cluster?.members || []).find((m) => m.phone === phone && m.status === 'INVITED');
      if (existingMember) {
        return { _id: existingMember._id, inviteCode: existingMember.inviteCode, clusterId, inviteePhone: phone, status: 'PENDING' };
      }
      throw new ApiError(409, 'This person is already a cluster member');
    }
    if (!invited) throw new ApiError(400, result.errors[0]?.error || 'Could not create invitation');

    return {
      _id: invited.memberId,
      inviteCode: invited.inviteCode,
      clusterId,
      inviteePhone: phone,
      status: 'PENDING',
      expiresAt: invited.expiresAt,
    };
  }

  /**
   * Accept an invite by invite code
   */
  async acceptInviteByCode(inviteCode, userId) {
    const user = await User.findById(userId).select('phone name').lean();
    if (!user) {
      throw new ApiError(404, 'User not found');
    }

    // Find cluster containing this inviteCode
    const cluster = await Cluster.findOne({
      'members.inviteCode': inviteCode,
    });

    if (!cluster) {
      throw new ApiError(404, 'Invite not found or already used');
    }

    const member = cluster.members.find((m) => m.inviteCode === inviteCode);
    if (!member || member.status !== 'INVITED') {
      throw new ApiError(404, 'Invite not found or already used');
    }

    if (member.inviteExpiresAt && new Date() > member.inviteExpiresAt) {
      member.status = 'EXPIRED';
      member.inviteCode = null;
      member.inviteExpiresAt = null;
      await cluster.save();
      throw new ApiError(400, 'This invite has expired');
    }

    if (formatPhoneNumber(user.phone) !== formatPhoneNumber(member.phone)) {
      throw new ApiError(403, 'This invite is not for your phone number');
    }

    member.userId = userId;
    member.status = 'ACTIVE';
    member.joinedAt = new Date();
    member.displayName = user.name || member.displayName || '';
    member.inviteCode = null;
    member.inviteExpiresAt = null;

    cluster.memberCount = cluster.members.filter((m) => m.status === 'ACTIVE').length;
    try {
      await cluster.save();
    } catch (err) {
      if (err.name === 'VersionError') throw new ApiError(409, 'Invitation changed during this request. Please retry.');
      throw err;
    }

    await this._syncClusterParticipants(cluster._id);

    return {
      accepted: true,
      clusterId: cluster._id,
      inviteCode,
    };
  }

  /**
   * Auto-accept all pending invites for a user's phone number
   */
  async autoAcceptPendingInvites(userId, phone) {
    const formattedPhone = formatPhoneNumber(phone);
    const user = await User.findById(userId).select('name phone').lean();

    const clusters = await Cluster.find({
      'members.phone': formattedPhone,
      'members.status': 'INVITED',
    });

    let acceptedCount = 0;

    for (const cluster of clusters) {
      let modified = false;
      cluster.members.forEach((m) => {
        if (m.phone === formattedPhone && m.status === 'INVITED') {
          if (m.inviteExpiresAt && new Date() > m.inviteExpiresAt) {
            m.status = 'EXPIRED';
            m.inviteCode = null;
            modified = true;
            return;
          }
          m.userId = userId;
          m.status = 'ACTIVE';
          m.joinedAt = new Date();
          m.displayName = user?.name || m.displayName || '';
          m.inviteCode = null;
          m.inviteExpiresAt = null;
          modified = true;
          acceptedCount++;
        }
      });

      if (modified) {
        cluster.memberCount = cluster.members.filter((m) => m.status === 'ACTIVE').length;
        await cluster.save();
        await this._syncClusterParticipants(cluster._id);
      }
    }

    return { accepted: acceptedCount };
  }

  async _syncClusterParticipants(clusterId) {
    try {
      const conversationService = require('../conversation/conversation.service');
      await conversationService.syncClusterParticipants(clusterId);
    } catch (err) {
      console.warn('[FC Invite Participant Sync Error]:', err.message);
    }
  }

  /**
   * Get all pending invites sent by a user
   */
  async getSentInvites(userId) {
    const clusters = await Cluster.find({
      $or: [
        { creatorId: userId },
        { members: { $elemMatch: { userId, status: 'ACTIVE', role: 'ADMIN' } } },
      ],
      'members.status': 'INVITED',
    }).lean();

    const invites = [];
    clusters.forEach((c) => {
      const canManage = c.creatorId.toString() === userId.toString() ||
        (c.members || []).some((member) => member.userId && member.userId.toString() === userId.toString() && member.status === 'ACTIVE' && member.role === 'ADMIN');
      if (!canManage) return;
      (c.members || []).forEach((m) => {
        if (m.status === 'INVITED') {
          invites.push({
            _id: m._id,
            inviteePhone: m.phone,
            inviteCode: m.inviteCode,
            status: 'PENDING',
            clusterId: {
              _id: c._id,
              name: c.name,
              icon: c.icon,
            },
            createdAt: m.invitedAt || m.createdAt,
          });
        }
      });
    });

    return invites;
  }
}

module.exports = new InviteService();
