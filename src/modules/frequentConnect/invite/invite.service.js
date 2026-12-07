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
    member.respondedAt = new Date();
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

  async getIncomingInvites(userId) {
    const user = await User.findById(userId).select('phone').lean();
    if (!user) throw new ApiError(404, 'User not found');
    const phone = formatPhoneNumber(user.phone);
    const clusters = await Cluster.find({
      $or: [
        { members: { $elemMatch: { userId, status: 'INVITED' } } },
        { members: { $elemMatch: { phone, status: 'INVITED' } } },
      ],
    })
      .populate('creatorId', 'name profileImage')
      .lean();

    return clusters.flatMap((cluster) =>
      (cluster.members || [])
        .filter((member) =>
          member.status === 'INVITED' &&
          (member.userId?.toString() === userId.toString() || member.phone === phone)
        )
        .map((member) => ({
          invitationId: member._id,
          clusterId: cluster._id,
          clusterName: cluster.name,
          clusterIcon: cluster.icon,
          invitedBy: cluster.creatorId,
          invitedAt: member.invitedAt,
          expiresAt: member.inviteExpiresAt,
        }))
    );
  }

  async respondToInvite(memberId, userId, action) {
    const normalizedAction = String(action || '').toUpperCase();
    if (!['ACCEPT', 'DECLINE'].includes(normalizedAction)) {
      throw new ApiError(400, 'action must be ACCEPT or DECLINE');
    }

    const user = await User.findById(userId).select('phone name').lean();
    if (!user) throw new ApiError(404, 'User not found');
    const cluster = await Cluster.findOne({ 'members._id': memberId });
    if (!cluster) throw new ApiError(404, 'Invitation not found');
    const member = cluster.members.id(memberId);
    if (!member || member.status !== 'INVITED') {
      throw new ApiError(409, 'Invitation is no longer pending');
    }
    if (
      member.phone !== formatPhoneNumber(user.phone) ||
      (member.userId && member.userId.toString() !== userId.toString())
    ) {
      throw new ApiError(403, 'This invitation is not for your account');
    }
    if (member.inviteExpiresAt && new Date() > member.inviteExpiresAt) {
      member.status = 'EXPIRED';
      member.inviteCode = null;
      member.inviteExpiresAt = null;
      await cluster.save();
      throw new ApiError(400, 'This invitation has expired');
    }

    member.respondedAt = new Date();
    member.inviteCode = null;
    member.inviteExpiresAt = null;
    if (normalizedAction === 'ACCEPT') {
      member.userId = userId;
      member.status = 'ACTIVE';
      member.joinedAt = member.respondedAt;
      member.displayName = user.name || '';
    } else {
      member.status = 'DECLINED';
    }
    cluster.memberCount = cluster.members.filter((item) => item.status === 'ACTIVE').length;
    try {
      await cluster.save();
    } catch (error) {
      if (error.name === 'VersionError') {
        throw new ApiError(409, 'Invitation changed during this request. Please retry.');
      }
      throw error;
    }

    if (normalizedAction === 'ACCEPT') {
      await this._syncClusterParticipants(cluster._id);
    }

    return {
      invitationId: member._id,
      clusterId: cluster._id,
      status: member.status,
    };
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
