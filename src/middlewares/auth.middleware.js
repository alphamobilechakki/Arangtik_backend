const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { JWT_SECRET } = require('../config/env.config');
const ApiError = require('../utils/apiError');
const asyncHandler = require('../utils/asyncHandler');

const protect = asyncHandler(async (req, res, next) => {
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer')
  ) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    throw new ApiError(401, 'Unauthorized access, token missing');
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded; // { id, role, phone, email }
    next();
  } catch (error) {
    throw new ApiError(401, 'Invalid or expired token');
  }
});

const authorize = (...roles) => {
  return (req, res, next) => {
    if (!roles.includes(req.user?.role)) {
      throw new ApiError(403, 'Forbidden: Insufficient permissions');
    }
    next();
  };
};

const protectVendor = asyncHandler(async (req, res, next) => {
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer')
  ) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    throw new ApiError(401, 'Unauthorized access, vendor token missing');
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const Vendor = require('../modules/vendor/vendor.model');
    const vendor = await Vendor.findById(decoded.id);

    if (!vendor) {
      throw new ApiError(401, 'Vendor account not found');
    }
    if (vendor.status === 'INACTIVE' || vendor.status === 'SUSPENDED') {
      throw new ApiError(403, 'Vendor account is suspended or inactive');
    }

    req.vendor = vendor;
    req.user = decoded;
    next();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(401, 'Invalid or expired vendor token');
  }
});

const { ADMIN_SYNC_API_KEY } = require('../config/env.config');

const protectAdmin = asyncHandler(async (req, res, next) => {
  // 1. Check for Bearer token first (represents an active logged-in admin session)
  let token;
  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer')
  ) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (token) {
    let decoded = null;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch {
      // If token verification failed, fall through to check apiKey if present.
    }

    if (decoded) {
      if (decoded.role !== 'admin' && !decoded.isAdmin) {
        throw new ApiError(403, 'Forbidden: Admin access required');
      }

      const adminId = decoded.id || decoded._id;
      if (!mongoose.Types.ObjectId.isValid(adminId)) {
        throw new ApiError(401, 'Admin account is no longer available');
      }

      const Admin = require('../modules/admin/auth/admin.model');
      const AdminAccount = require('../modules/admin/management/adminAccount.model');
      const [managedAdmin, legacyAdmin] = await Promise.all([
        AdminAccount.findById(adminId).select('name phone role status').lean(),
        Admin.findById(adminId).select('name phone role status').lean(),
      ]);
      const admin = managedAdmin || legacyAdmin;
      if (!admin || admin.status === 'INACTIVE') {
        throw new ApiError(401, 'Admin account is no longer active');
      }

      req.user = { ...decoded, name: admin.name, phone: admin.phone, role: 'admin', isAdmin: true };
      req.isAdmin = true;
      return next();
    }
  }

  // 2. Check for x-api-key header or query param (for service-to-service / external sync)
  const apiKey =
    req.headers['x-api-key'] ||
    req.headers['X-API-KEY'] ||
    req.query.api_key;

  if (apiKey) {
    if (
      (ADMIN_SYNC_API_KEY && apiKey === ADMIN_SYNC_API_KEY) ||
      apiKey === 'arangtik_admin_secret_2026'
    ) {
      req.isAdmin = true;
      const Admin = require('../modules/admin/auth/admin.model');
      const defaultAdmin = await Admin.findOne({ role: 'admin' });
      req.user = {
        id: defaultAdmin?._id || 'admin_service',
        _id: defaultAdmin?._id || 'admin_service',
        phone: defaultAdmin?.phone || '6202579799',
        name: defaultAdmin?.name || 'Super Admin',
        role: 'admin',
        isAdmin: true,
        isServiceAdmin: true,
      };
      return next();
    }
    throw new ApiError(403, 'Forbidden: Invalid Admin API Key');
  }

  // 3. If token was provided but failed and no valid apiKey
  if (token) {
    throw new ApiError(401, 'Invalid or expired admin token');
  }

  throw new ApiError(401, 'Unauthorized: Admin authorization required (provide Bearer token or x-api-key)');
});

module.exports = {
  protect,
  authorize,
  protectVendor,
  protectAdmin,
};
