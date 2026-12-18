const asyncHandler = require('../../../utils/asyncHandler');
const ApiResponse = require('../../../utils/apiResponse');
const adminAccountService = require('./adminAccount.service');

class AdminAccountController {
  list = asyncHandler(async (req, res) => {
    const result = await adminAccountService.listAccounts(req.validatedAdminAccountQuery);
    return ApiResponse.success(res, result, 'Admin accounts fetched successfully');
  });

  create = asyncHandler(async (req, res) => {
    const result = await adminAccountService.createAccount(
      req.validatedAdminAccount,
      req.user?.id || req.user?._id
    );
    return ApiResponse.created(res, result, 'Admin account created successfully');
  });

  update = asyncHandler(async (req, res) => {
    const result = await adminAccountService.updateAccount(
      req.params.id,
      req.validatedAdminAccountUpdates,
      req.user?.id || req.user?._id
    );
    return ApiResponse.success(res, result, 'Admin account updated successfully');
  });

  remove = asyncHandler(async (req, res) => {
    const result = await adminAccountService.deleteAccount(
      req.params.id,
      req.user?.id || req.user?._id
    );
    return ApiResponse.success(res, result, 'Admin account deleted successfully');
  });
}

module.exports = new AdminAccountController();
