const mongoose = require('mongoose');
const ClothCategory = require('./clothCategory.model');
const WardrobeItem = require('../../wardrobe/wardrobeItem.model');
const ApiError = require('../../../utils/apiError');

const normalizeTerm = (value) => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const makeSlug = (value) => normalizeTerm(value).replace(/\s+/g, '-');
const normalizeAliases = (values = []) => [...new Set(values.map(normalizeTerm).filter(Boolean))];

const list = async ({ includeInactive = 'false' } = {}) => {
  const filter = includeInactive === 'true' ? {} : { isActive: true };
  const [items, total] = await Promise.all([
    ClothCategory.find(filter).sort({ sortOrder: 1, name: 1 }),
    ClothCategory.countDocuments(filter),
  ]);
  return { items, total };
};

const create = async (payload) => {
  const name = String(payload.name || '').trim();
  if (!name) throw new ApiError(400, 'Cloth category name is required');
  const tryOnRole = String(payload.tryOnRole || '').trim().toUpperCase();
  if (!ClothCategory.TRY_ON_ROLES.includes(tryOnRole)) throw new ApiError(400, 'A valid try-on role is required');
  const slug = makeSlug(payload.slug || name);
  if (!slug) throw new ApiError(400, 'Cloth category slug is invalid');
  const aliases = normalizeAliases([name, ...(Array.isArray(payload.aliases) ? payload.aliases : [])]);
  const aliasConflict = await ClothCategory.findOne({ isActive: true, $or: [{ slug }, { aliases: { $in: aliases } }] }).select('name');
  if (aliasConflict) throw new ApiError(409, `Category name, slug, or alias is already used by "${aliasConflict.name}"`);
  try {
    return await ClothCategory.create({ name, slug, aliases, tryOnRole, description: payload.description || '', sortOrder: Number(payload.sortOrder) || 0 });
  } catch (error) {
    if (error.code === 11000) throw new ApiError(409, 'A cloth category with this slug already exists');
    throw error;
  }
};

const update = async (id, payload) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid cloth category ID');
  const existing = await ClothCategory.findById(id);
  if (!existing) throw new ApiError(404, 'Cloth category not found');
  const patch = {};
  if (payload.name !== undefined) patch.name = String(payload.name).trim();
  if (payload.slug !== undefined || payload.name !== undefined) patch.slug = makeSlug(payload.slug ?? payload.name);
  if (payload.tryOnRole !== undefined) patch.tryOnRole = String(payload.tryOnRole).trim().toUpperCase();
  if (payload.aliases !== undefined) patch.aliases = normalizeAliases([payload.name || existing.name, ...(Array.isArray(payload.aliases) ? payload.aliases : [])]);
  else if (payload.name !== undefined) patch.aliases = normalizeAliases([payload.name, existing.name, ...(existing.aliases || [])]);
  if (payload.description !== undefined) patch.description = String(payload.description).trim();
  if (payload.sortOrder !== undefined) patch.sortOrder = Number(payload.sortOrder) || 0;
  if (payload.isActive !== undefined) patch.isActive = Boolean(payload.isActive);
  if (patch.tryOnRole && !ClothCategory.TRY_ON_ROLES.includes(patch.tryOnRole)) throw new ApiError(400, 'Invalid try-on role');
  if (patch.name !== undefined && !patch.name) throw new ApiError(400, 'Cloth category name is required');
  if (patch.aliases) {
    const conflict = await ClothCategory.findOne({ _id: { $ne: id }, isActive: true,
      $or: [{ slug: patch.slug || existing.slug }, { aliases: { $in: patch.aliases } }] }).select('name');
    if (conflict) throw new ApiError(409, `Category name, slug, or alias is already used by "${conflict.name}"`);
  }
  try {
    const category = await ClothCategory.findByIdAndUpdate(id, { $set: patch }, { new: true, runValidators: true });
    if (!category) throw new ApiError(404, 'Cloth category not found');
    return category;
  } catch (error) {
    if (error.code === 11000) throw new ApiError(409, 'A cloth category with this slug already exists');
    throw error;
  }
};

const deactivate = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid cloth category ID');
  const category = await ClothCategory.findByIdAndUpdate(id, { $set: { isActive: false } }, { new: true });
  if (!category) throw new ApiError(404, 'Cloth category not found');
  return category;
};

const matchForGarment = async ({ name, subCategory, category, tags } = {}) => {
  const terms = normalizeAliases([subCategory, name, category, ...(Array.isArray(tags) ? tags : [])]);
  if (!terms.length) return null;
  const categories = await ClothCategory.find({ isActive: true }).sort({ name: 1 }).lean();
  let best = null;
  let bestLength = 0;
  for (const entry of categories) {
    const aliases = normalizeAliases([entry.name, ...(entry.aliases || [])]);
    for (const alias of aliases) {
      if (terms.some((term) => term === alias || (term.length >= alias.length + 3 && ` ${term} `.includes(` ${alias} `)))) {
        if (alias.length > bestLength) { best = entry; bestLength = alias.length; }
      }
    }
  }
  return best;
};

const listUnmatchedItems = async ({ page = 1, limit = 25 } = {}) => {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
  const filter = {
    processingStatus: 'COMPLETED',
    'attributes.clothCategoryMatchStatus': 'UNMATCHED',
    $or: [{ clothCategoryId: null }, { clothCategoryId: { $exists: false } }],
  };
  const [items, total] = await Promise.all([
    WardrobeItem.find(filter).select('name category subCategory tags images attributes createdAt').sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit).limit(safeLimit),
    WardrobeItem.countDocuments(filter),
  ]);
  return { items, pagination: { page: safePage, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) } };
};

const assignItem = async (itemId, categoryId) => {
  if (!mongoose.isValidObjectId(itemId) || !mongoose.isValidObjectId(categoryId)) throw new ApiError(400, 'Invalid item or category ID');
  const category = await ClothCategory.findOne({ _id: categoryId, isActive: true });
  if (!category) throw new ApiError(404, 'Active cloth category not found');
  const item = await WardrobeItem.findOneAndUpdate(
    { _id: itemId, processingStatus: 'COMPLETED' },
    { $set: { clothCategoryId: category._id, category: category.tryOnRole,
      'attributes.clothCategoryMatchStatus': 'MANUALLY_ASSIGNED',
      'attributes.clothCategoryMatchValue': category.name } },
    { new: true },
  ).populate('clothCategoryId', 'name slug tryOnRole');
  if (!item) throw new ApiError(404, 'Completed wardrobe item not found');
  return item;
};

module.exports = { normalizeTerm, makeSlug, list, create, update, deactivate, matchForGarment, listUnmatchedItems, assignItem };
