const mongoose = require('mongoose');
const Admin = require('../auth/admin.model');
const AdminAccount = require('./adminAccount.model');
const ApiError = require('../../../utils/apiError');

class AdminAccountService {
  toPublicAccount(account) {
    const result = account.toObject();
    delete result.password;
    delete result.createdBy;
    delete result.__v;
    return result;
  }

  async listAccounts({ page, limit }) {
    const skip = (page - 1) * limit;
    const [accounts, total] = await Promise.all([
      AdminAccount.find()
        .select('name phone role status createdAt')
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      AdminAccount.countDocuments(),
    ]);

    return {
      accounts,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async createAccount({ name, phone, password }, createdBy) {
    if (!mongoose.Types.ObjectId.isValid(createdBy)) {
      throw new ApiError(403, 'An authenticated admin account is required');
    }

    const [existingAdmin, existingManagedAccount] = await Promise.all([
      Admin.findOne({ phone }).select('_id').lean(),
      AdminAccount.findOne({ phone }).select('_id').lean(),
    ]);

    if (existingAdmin || existingManagedAccount) {
      throw new ApiError(409, 'An admin account with this phone number already exists');
    }

    try {
      const account = await AdminAccount.create({
        name,
        phone,
        password,
        role: 'admin',
        status: 'ACTIVE',
        createdBy,
      });
      return this.toPublicAccount(account);
    } catch (error) {
      if (error?.code === 11000) {
        throw new ApiError(409, 'An admin account with this phone number already exists');
      }
      throw error;
    }
  }

  async updateAccount(accountId, updates, actorId) {
    const account = await AdminAccount.findById(accountId);
    if (!account) throw new ApiError(404, 'Admin account not found');
    if (String(accountId) === String(actorId) && updates.status === 'INACTIVE') {
      throw new ApiError(400, 'You cannot deactivate your own admin account');
    }

    if (updates.phone && updates.phone !== account.phone) {
      const [existingAdmin, existingManagedAccount] = await Promise.all([
        Admin.findOne({ phone: updates.phone }).select('_id').lean(),
        AdminAccount.findOne({ phone: updates.phone, _id: { $ne: accountId } }).select('_id').lean(),
      ]);
      if (existingAdmin || existingManagedAccount) {
        throw new ApiError(409, 'An admin account with this phone number already exists');
      }
    }

    Object.assign(account, updates);
    try {
      await account.save();
      return this.toPublicAccount(account);
    } catch (error) {
      if (error?.code === 11000) {
        throw new ApiError(409, 'An admin account with this phone number already exists');
      }
      throw error;
    }
  }

  async deleteAccount(accountId, actorId) {
    if (String(accountId) === String(actorId)) {
      throw new ApiError(400, 'You cannot delete your own admin account');
    }

    const account = await AdminAccount.findByIdAndDelete(accountId)
      .select('name phone _id')
      .lean();
    if (!account) throw new ApiError(404, 'Admin account not found');
    return account;
  }
}

module.exports = new AdminAccountService();
