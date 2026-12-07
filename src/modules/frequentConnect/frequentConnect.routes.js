const express = require('express');
const router = express.Router();
const { protect } = require('../../middlewares/auth.middleware');

const clusterRoutes = require('./cluster/cluster.routes');
const memberRoutes = require('./member/member.routes');
const inviteRoutes = require('./invite/invite.routes');
const inviteController = require('./invite/invite.controller');
const conversationRoutes = require('./conversation/conversation.routes');
const messageRoutes = require('./message/message.routes');
const messageController = require('./message/message.controller');
const widgetRoutes = require('./widget/widget.routes');
const searchRoutes = require('./search/search.routes');
const contactRoutes = require('./contact/contact.routes');

// Cluster management
router.use('/clusters', clusterRoutes);

// Member management (nested under clusters)
router.use('/clusters/:id/members', memberRoutes);

// Invite management
router.use('/invites', inviteRoutes);
// Canonical invitation reads/acceptance. Legacy /invites creation/respond aliases remain temporarily.
router.get('/invitations', protect, inviteController.getSentInvites);
router.get('/invitations/incoming', protect, inviteController.getIncomingInvites);
router.post('/invitations/:memberId/respond', protect, inviteController.respondToInvite);
router.post('/invitations/:code/accept', protect, inviteController.acceptInvite);

// Conversations and message handling
router.use('/conversations', conversationRoutes);
router.use('/messages', messageRoutes);

// Active cluster features (for group creation checkboxes/toggles)
const clusterController = require('./cluster/cluster.controller');
router.get('/features', protect, clusterController.getAvailableFeatures);

// Quick-Action Home Screen Widget Data APIs
router.use('/widget', widgetRoutes);

// Combined home payload replaces separate widget cluster/recent calls.
const widgetController = require('./widget/widget.controller');
router.get('/home', protect, widgetController.getHomeSummary);

// Message & Conversation Search
router.use('/search', searchRoutes);

// Per-user saved contacts & phonebook sync
router.use('/contacts', contactRoutes);

// Health check for Frequent Connect subsystem
router.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    feature: 'Frequent Connect',
    timestamp: new Date(),
  });
});

module.exports = router;
