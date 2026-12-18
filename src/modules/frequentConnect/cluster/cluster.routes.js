const express = require('express');
const router = express.Router();
const { protect } = require('../../../middlewares/auth.middleware');
const clusterController = require('./cluster.controller');
const memberController = require('../member/member.controller');
const upload = require('../../../middlewares/upload.middleware');

const clusterImageUpload = upload.fields([
  { name: 'profileImage', maxCount: 1 },
  { name: 'image', maxCount: 1 },
]);

// All cluster routes require authentication
router.use(protect);

router.get('/features', clusterController.getAvailableFeatures);
router.post('/', clusterImageUpload, clusterController.createCluster);
router.get('/', clusterController.getClusters);
router.patch('/reorder', clusterController.reorderClusters);
router.post('/:id/leave', memberController.leaveCluster);
router.get('/:id', clusterController.getClusterById);
router.get('/:id/wardrobes', clusterController.getClusterWardrobes);
router.put('/:id', clusterImageUpload, clusterController.updateCluster);
router.patch('/:id/features', clusterController.updateClusterFeatures);
router.delete('/:id', clusterController.deleteCluster);

module.exports = router;
