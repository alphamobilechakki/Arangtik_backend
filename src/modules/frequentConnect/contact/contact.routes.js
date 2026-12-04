const express = require('express');
const router = express.Router();
const { protect } = require('../../../middlewares/auth.middleware');
const contactController = require('./contact.controller');

// All contact routes require authentication
router.use(protect);

router.post('/sync', contactController.syncContacts);
router.get('/', contactController.getContacts);
router.put('/', contactController.upsertContact);
router.delete('/:phone', contactController.deleteContact);

module.exports = router;
