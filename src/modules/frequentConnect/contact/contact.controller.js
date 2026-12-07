const contactService = require('./contact.service');
const asyncHandler = require('../../../utils/asyncHandler');
const ApiResponse = require('../../../utils/apiResponse');

/**
 * POST /api/fc/contacts/sync – Sync phonebook contacts for current user
 */
const syncContacts = asyncHandler(async (req, res) => {
  const result = await contactService.syncContacts(req.user.id, req.body?.contacts);
  return ApiResponse.success(res, result, 'Contacts synced successfully');
});

/**
 * GET /api/fc/contacts – List saved contacts for current user
 */
const getContacts = asyncHandler(async (req, res) => {
  const contacts = await contactService.getContacts(req.user.id, req.query);
  return ApiResponse.success(res, contacts, 'Contacts retrieved successfully');
});

/**
 * PUT /api/fc/contacts – Save or update a contact name for current user
 */
const upsertContact = asyncHandler(async (req, res) => {
  const contact = await contactService.upsertContact(req.user.id, req.body || {});
  return ApiResponse.success(res, contact, 'Contact saved successfully');
});

/**
 * DELETE /api/fc/contacts/:phone – Remove a saved contact for current user
 */
const deleteContact = asyncHandler(async (req, res) => {
  const result = await contactService.deleteContact(req.user.id, req.params.phone);
  return ApiResponse.success(res, result, 'Contact deleted successfully');
});

module.exports = {
  syncContacts,
  getContacts,
  upsertContact,
  deleteContact,
};
