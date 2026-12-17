const express = require('express');
const router = express.Router();
const { protectAdmin } = require('../../../middlewares/auth.middleware');
const controller = require('./adminClothCategory.controller');

router.use(protectAdmin);
router.get('/', controller.list);
router.post('/', controller.create);
router.get('/unmatched-items', controller.listUnmatched);
router.patch('/items/:itemId/category', controller.assignItem);
router.patch('/:id', controller.update);
router.delete('/:id', controller.deactivate);
module.exports = router;
