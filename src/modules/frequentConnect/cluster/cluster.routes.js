const express = require('express');
const router = express.Router();
const { protect } = require('../../../middlewares/auth.middleware');
const clusterController = require('./cluster.controller');
const memberController = require('../member/member.controller');

// All cluster routes require authentication
router.use(protect);

router.get('/features', clusterController.getAvailableFeatures);
router.post('/', clusterController.createCluster);
router.get('/', clusterController.getClusters);
router.patch('/reorder', clusterController.reorderClusters);
router.post('/:id/leave', memberController.leaveCluster);
router.get('/:id', clusterController.getClusterById);
router.get('/:id/wardrobes', clusterController.getClusterWardrobes);
router.put('/:id', clusterController.updateCluster);
router.patch('/:id/features', clusterController.updateClusterFeatures);
router.delete('/:id', clusterController.deleteCluster);

module.exports = router;
