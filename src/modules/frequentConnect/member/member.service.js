const crypto = require('crypto');
const Cluster = require('../cluster/cluster.model');
const User = require('../../auth/user.model');
const contactService = require('../contact/contact.service');
const ApiError = require('../../../utils/apiError');
const { formatPhoneNumber } = require('../../../utils/sms.service');

class MemberService {
  /**
   * Add members to a cluster by phone number directly within cluster.members
   * - If the phone belongs to an existing Arangtik user -> add as ACTIVE member
   * - If the phone is not registered -> add as INVITED member with inviteCode
   */
  async addMembers(clusterId, userId, members) {
    const cluster = await Cluster.findById(clusterId);
    if (!cluster) {
      throw new ApiError(404, 'Cluster not found');
    }

    // Verify admin access
    const clusterService = require('../cluster/cluster.service');
    await clusterService._requireAdminAccess(clusterId, userId, cluster);

    if (!Array.isArray(cluster.members)) {
      cluster.members = [];
    }

    // Check member limit (max 50 per cluster)
    const currentActiveMembers = cluster.members.filter((m) =>
      ['ACTIVE', 'INVITED'].includes(m.status)
    );

    const normalizedMembers = [];
    const seenPhones = new Set();
    for (const memberData of members) {
      const phone = formatPhoneNumber(memberData.phone);
      if (!phone || phone.length < 10 || seenPhones.has(phone)) continue;
      seenPhones.add(phone);
      normalizedMembers.push({
        ...memberData,
        phone,
        displayName: String(memberData.displayName || memberData.name || '').trim(),
      });
    }

    const newMembersCount = normalizedMembers.filter(({ phone }) =>
      !currentActiveMembers.some((m) => m.phone === phone)
    ).length;
    if (currentActiveMembers.length + newMembersCount > 50) {
      throw new ApiError(400, `Cannot exceed 50 members per cluster. Current: ${currentActiveMembers.length}, adding: ${newMembersCount}`);
    }

    const results = {
      added: [],
      invited: [],
      alreadyExists: [],
      errors: [],
    };
    const addedUsers = [];

    for (const memberData of normalizedMembers) {
      try {
        const { phone, displayName } = memberData;

        // Save custom contact name privately for the adder (never shared on cluster)
        if (displayName && phone && phone.length >= 10) {
          try {
            await contactService.upsertContact(userId, { phone, savedName: displayName });
          } catch (contactErr) {
            console.warn('[FC Save Contact Alias Error]:', contactErr.message);
          }
        }

        // Check if already a member in embedded array
        const existingMember = cluster.members.find(
          (m) => m.phone === phone && ['ACTIVE', 'INVITED'].includes(m.status)
        );

        if (existingMember) {
          results.alreadyExists.push({ phone, displayName });
          continue;
        }

        // Check if this phone belongs to a registered Arangtik user
        const existingUser = await User.findOne({ phone }).select('_id phone name').lean();

        if (existingUser) {
          // Add as active member directly (store only profile name on shared cluster)
          const newMemberObj = {
            userId: existingUser._id,
            phone,
            displayName: existingUser.name || '',
            role: 'MEMBER',
            status: 'ACTIVE',
            joinedAt: new Date(),
          };

          cluster.members.push(newMemberObj);
          const savedMember = cluster.members[cluster.members.length - 1];

          results.added.push({
            memberId: savedMember._id,
            userId: existingUser._id,
            phone,
            displayName: displayName || existingUser.name || '',
            status: 'ACTIVE',
          });

          addedUsers.push(existingUser._id);
        } else {
          // Phone not registered – add as INVITED with inviteCode
          const inviteCode = crypto.randomBytes(6).toString('hex');
          const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

          const newMemberObj = {
            userId: null,
            phone,
            displayName: '',
            role: 'MEMBER',
            status: 'INVITED',
            inviteCode,
            inviteExpiresAt: expiresAt,
            invitedAt: new Date(),
          };

          cluster.members.push(newMemberObj);
          const savedMember = cluster.members[cluster.members.length - 1];

          results.invited.push({
            memberId: savedMember._id,
            phone,
            displayName,
            status: 'INVITED',
            inviteCode,
            expiresAt,
          });
        }
      } catch (err) {
        if (err instanceof ApiError) throw err;
        results.errors.push({
          phone: memberData.phone,
          error: err.message,
        });
      }
    }

    // Update denormalized member count (only ACTIVE registered members)
    cluster.memberCount = cluster.members.filter((m) => m.status === 'ACTIVE').length;

    try {
      await cluster.save();
    } catch (err) {
      if (err.name === 'VersionError') {
        throw new ApiError(409, 'Cluster membership changed during this request. Please retry.');
      }
      throw err;
    }

    if (addedUsers.length) {
      try {
        const notificationService = require('../../notification/notification.service');
        const inviter = await User.findById(userId).select('name').lean();
        for (const addedUserId of addedUsers) {
          try {
            await notificationService.sendToUser(addedUserId, {
              title: 'Added to Cluster',
              body: `${inviter?.name || 'Someone'} added you to "${cluster.name}" cluster`,
              type: 'FC_MEMBER_ADDED',
              data: { clusterId: clusterId.toString(), clusterName: cluster.name },
            });
          } catch (notifErr) {
            console.warn('[FC Member Add Notification Error]:', notifErr.message);
          }
        }
      } catch (notifErr) {
        console.warn('[FC Member Add Notification Error]:', notifErr.message);
      }
    }

    // Sync conversation participants
    try {
      const conversationService = require('../conversation/conversation.service');
      await conversationService.syncClusterParticipants(clusterId);
    } catch (syncErr) {
      console.warn('[Sync Cluster Participants Error]:', syncErr.message);
    }

    return results;
  }

  /**
   * List all members of a cluster
   */
  async getClusterMembers(clusterId, userId, includeInvitations = false) {
    const cluster = await Cluster.findById(clusterId)
      .populate('members.userId', 'name phone profileImage status')
      .lean();

    if (!cluster) {
      throw new ApiError(404, 'Cluster not found');
    }

    // Verify access
    const isMember =
      cluster.creatorId.toString() === userId.toString() ||
      (cluster.members || []).some(
        (m) => m.userId && (m.userId._id || m.userId).toString() === userId.toString() && m.status === 'ACTIVE'
      );

    if (!isMember) {
      throw new ApiError(403, 'You do not have access to this cluster');
    }

    const canManage = cluster.creatorId.toString() === userId.toString() ||
      (cluster.members || []).some((m) => m.userId && (m.userId._id || m.userId).toString() === userId.toString() && m.status === 'ACTIVE' && m.role === 'ADMIN');

    // Keep the default response compatible; admins can opt in to pending invitations.
    const members = (cluster.members || []).filter((m) =>
      m.status === 'ACTIVE' || (includeInvitations && canManage && m.status === 'INVITED')
    );

    members.sort((a, b) => {
      if (a.role === 'ADMIN' && b.role !== 'ADMIN') return -1;
      if (a.role !== 'ADMIN' && b.role === 'ADMIN') return 1;
      return new Date(a.joinedAt || a.createdAt || 0) - new Date(b.joinedAt || b.createdAt || 0);
    });

    // Resolve per-viewer display names: viewer's saved contact > user's profile name > phone
    const phones = members.map((m) => m.userId?.phone || m.phone).filter(Boolean);
    const savedNameMap = await contactService.getSavedNameMap(userId, phones);

    return members.map((m) => {
      const phone = m.userId?.phone || m.phone || '';
      const profileName = m.userId?.name || '';
      const resolved = contactService.resolveName({ phone, profileName }, savedNameMap);
      return {
        ...m,
        displayName: resolved.displayName,
        profileName: resolved.profileName,
        isSavedContact: resolved.isSavedContact,
        savedName: resolved.savedName,
      };
    });
  }

  /**
   * Remove a member from a cluster
   */
  async removeMember(clusterId, memberId, userId) {
    const cluster = await Cluster.findById(clusterId);
    if (!cluster) {
      throw new ApiError(404, 'Cluster not found');
    }

    const member = (cluster.members || []).find(
      (m) => m._id.toString() === memberId.toString() && ['ACTIVE', 'INVITED'].includes(m.status)
    );

    if (!member) {
      throw new ApiError(404, 'Member not found in this cluster');
    }

    const isSelfRemoval =
      member.userId && member.userId.toString() === userId.toString();

    if (!isSelfRemoval) {
      const clusterService = require('../cluster/cluster.service');
      await clusterService._requireAdminAccess(clusterId, userId, cluster);
    }

    // Cannot remove the cluster creator
    if (
      member.userId &&
      member.userId.toString() === cluster.creatorId.toString()
    ) {
      throw new ApiError(400, 'Cannot remove the cluster creator. Delete the cluster instead.');
    }

    member.status = 'REMOVED';
    member.inviteCode = null;
    member.inviteExpiresAt = null;
    cluster.memberCount = cluster.members.filter((m) => m.status === 'ACTIVE').length;

    await cluster.save();

    try {
      const conversationService = require('../conversation/conversation.service');
      await conversationService.syncClusterParticipants(clusterId);
    } catch (syncErr) {
      console.warn('[Sync Cluster Participants Error]:', syncErr.message);
    }

    return { removed: true, memberId };
  }

  /**
   * Leave a cluster (self-removal)
   */
  async leaveCluster(clusterId, userId) {
    const cluster = await Cluster.findById(clusterId);
    if (!cluster) {
      throw new ApiError(404, 'Cluster not found');
    }

    if (cluster.creatorId.toString() === userId.toString()) {
      throw new ApiError(400, 'Cluster creator cannot leave. Transfer ownership or delete the cluster.');
    }

    const member = (cluster.members || []).find(
      (m) => m.userId && m.userId.toString() === userId.toString() && m.status === 'ACTIVE'
    );

    if (!member) {
      throw new ApiError(404, 'You are not an active member of this cluster');
    }

    member.status = 'LEFT';
    cluster.memberCount = cluster.members.filter((m) => m.status === 'ACTIVE').length;

    await cluster.save();

    try {
      const conversationService = require('../conversation/conversation.service');
      await conversationService.syncClusterParticipants(clusterId);
    } catch (syncErr) {
      console.warn('[Sync Cluster Participants Error]:', syncErr.message);
    }

    return { left: true, clusterId };
  }
}

module.exports = new MemberService();
