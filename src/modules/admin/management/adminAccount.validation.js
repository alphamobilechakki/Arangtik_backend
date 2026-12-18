const ApiError = require('../../../utils/apiError');
const mongoose = require('mongoose');
const { formatPhoneNumber } = require('../../../utils/whatsapp.service');

const validateCreateAdminAccount = (req, res, next) => {
  const { name, phone, password } = req.body || {};

  if (typeof name !== 'string' || !name.trim()) {
    return next(new ApiError(400, 'Admin name is required'));
  }
  if (name.trim().length > 80) {
    return next(new ApiError(400, 'Admin name cannot exceed 80 characters'));
  }
  if (typeof phone !== 'string' || !phone.trim()) {
    return next(new ApiError(400, 'Admin phone number is required'));
  }

  const normalizedPhone = formatPhoneNumber(phone);
  if (!/^\d{10,15}$/.test(normalizedPhone)) {
    return next(new ApiError(400, 'Enter a valid phone number with 10 to 15 digits'));
  }

  if (typeof password !== 'string' || password.length !== 6 || !password.trim()) {
    return next(new ApiError(400, 'Admin password must be exactly 6 characters'));
  }

  req.validatedAdminAccount = {
    name: name.trim(),
    phone: normalizedPhone,
    password,
  };
  next();
};

const validateAdminAccountListQuery = (req, res, next) => {
  const page = req.query.page === undefined ? 1 : Number(req.query.page);
  const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);

  if (!Number.isInteger(page) || page < 1) {
    return next(new ApiError(400, 'Page must be a positive integer'));
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return next(new ApiError(400, 'Limit must be between 1 and 100'));
  }

  req.validatedAdminAccountQuery = { page, limit };
  next();
};

const validateAdminAccountId = (req, res, next) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return next(new ApiError(400, 'Invalid admin account ID'));
  }
  next();
};

const validateUpdateAdminAccount = (req, res, next) => {
  const updates = {};
  const { name, phone, password, status } = req.body || {};

  if (name !== undefined) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      return next(new ApiError(400, 'Admin name must be between 1 and 80 characters'));
    }
    updates.name = name.trim();
  }

  if (phone !== undefined) {
    if (typeof phone !== 'string' || !phone.trim()) {
      return next(new ApiError(400, 'Admin phone number is required'));
    }
    const normalizedPhone = formatPhoneNumber(phone);
    if (!/^\d{10,15}$/.test(normalizedPhone)) {
      return next(new ApiError(400, 'Enter a valid phone number with 10 to 15 digits'));
    }
    updates.phone = normalizedPhone;
  }

  if (password !== undefined) {
    if (typeof password !== 'string' || password.length !== 6 || !password.trim()) {
      return next(new ApiError(400, 'Admin password must be exactly 6 characters'));
    }
    updates.password = password;
  }

  if (status !== undefined) {
    if (!['ACTIVE', 'INACTIVE'].includes(status)) {
      return next(new ApiError(400, 'Status must be ACTIVE or INACTIVE'));
    }
    updates.status = status;
  }

  if (Object.keys(updates).length === 0) {
    return next(new ApiError(400, 'Provide at least one admin field to update'));
  }

  req.validatedAdminAccountUpdates = updates;
  next();
};

module.exports = {
  validateCreateAdminAccount,
  validateAdminAccountListQuery,
  validateAdminAccountId,
  validateUpdateAdminAccount,
};
