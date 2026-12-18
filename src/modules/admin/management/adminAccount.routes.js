const express = require('express');
const mongoose = require('mongoose');
const { protectAdmin } = require('../../../middlewares/auth.middleware');
const ApiError = require('../../../utils/apiError');
const controller = require('./adminAccount.controller');
const {
  validateCreateAdminAccount,
  validateAdminAccountListQuery,
  validateAdminAccountId,
  validateUpdateAdminAccount,
} = require('./adminAccount.validation');

const router = express.Router();

const requireAdminUserSession = (req, res, next) => {
  const adminId = req.user?.id || req.user?._id;
  if (req.user?.isServiceAdmin || !mongoose.Types.ObjectId.isValid(adminId)) {
    return next(new ApiError(403, 'A signed-in admin user is required to manage admin accounts'));
  }
  next();
};

router.use(protectAdmin, requireAdminUserSession);
router.get('/', validateAdminAccountListQuery, controller.list);
router.post('/', validateCreateAdminAccount, controller.create);
router.patch('/:id', validateAdminAccountId, validateUpdateAdminAccount, controller.update);
router.delete('/:id', validateAdminAccountId, controller.remove);

module.exports = router;
