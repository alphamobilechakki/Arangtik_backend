const fs = require('fs/promises');
const mongoose = require('mongoose');
const axios = require('axios');
const Pose = require('./pose.model');
const ClothCategory = require('../clothCategory/clothCategory.model');
const ApiError = require('../../../utils/apiError');
const { formatUploadUrl } = require('../../../utils/url.util');
const { PYTHON_TRYON_URL, POSE_MANAGEMENT_API_KEY } = require('../../../config/env.config');
const upload = require('../../../middlewares/upload.middleware');

const analyzePoseImage = async (file, category) => {
  const key = POSE_MANAGEMENT_API_KEY.trim();
  if (!key) throw new ApiError(503, 'POSE_MANAGEMENT_API_KEY is not configured');
  const form = new FormData();
  form.append('image', new Blob([await fs.readFile(file.path)], { type: file.mimetype }), file.originalname);
  form.append('category', category.toLowerCase());
  try {
    const response = await axios.post(`${PYTHON_TRYON_URL.replace(/\/+$/, '')}/api/admin/poses/analyze`, form, {
      headers: { 'x-pose-management-key': key }, timeout: 90_000,
    });
    if (!response.data?.prompt) throw new Error('Empty prompt');
    return response.data;
  } catch (error) {
    const status = error.response?.status === 401 ? 503 : 502;
    throw new ApiError(status, error.response?.data?.detail || 'Python pose analysis failed');
  }
};

const create = async (file, { name, clothCategoryId }) => {
  if (!file) throw new ApiError(400, 'Please upload a JPG, PNG, or WEBP pose image');
  if (!mongoose.isValidObjectId(clothCategoryId)) throw new ApiError(400, 'Select a valid cloth category');
  const category = await ClothCategory.findOne({ _id: clothCategoryId, isActive: true });
  if (!category) throw new ApiError(404, 'Active cloth category not found');
  if (!String(name || '').trim()) throw new ApiError(400, 'Pose name is required');
  let analysis;
  try {
    analysis = await analyzePoseImage(file, category.name);
    const pose = await Pose.create({
      name: String(name).trim(), clothCategoryId: category._id,
      imageUrl: formatUploadUrl(`/uploads/${file.filename}`), imageFilename: file.filename,
      prompt: analysis.prompt, promptModel: analysis.model || '',
    });
    return pose.populate('clothCategoryId', 'name slug tryOnRole');
  } catch (error) {
    await upload.deleteUploadedImage(file.filename);
    throw error;
  }
};

const list = async ({ clothCategoryId, category, page = 1, limit = 24, includeInactive = 'false' } = {}) => {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 24));
  const filter = {};
  if (clothCategoryId && clothCategoryId !== 'ALL') filter.clothCategoryId = clothCategoryId;
  else if (category && category !== 'ALL') filter.category = String(category).toUpperCase();
  if (includeInactive !== 'true') filter.isActive = true;
  const [items, total] = await Promise.all([
    Pose.find(filter).populate('clothCategoryId', 'name slug tryOnRole').sort({ createdAt: -1 }).skip((safePage - 1) * safeLimit).limit(safeLimit),
    Pose.countDocuments(filter),
  ]);
  return { items, pagination: { page: safePage, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) } };
};

const update = async (id, patch) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid pose ID');
  const allowed = {};
  for (const field of ['name', 'prompt', 'isActive']) {
    if (patch[field] !== undefined) allowed[field] = patch[field];
  }
  if (patch.clothCategoryId !== undefined) {
    if (!mongoose.isValidObjectId(patch.clothCategoryId)) throw new ApiError(400, 'Invalid cloth category ID');
    const category = await ClothCategory.findOne({ _id: patch.clothCategoryId, isActive: true });
    if (!category) throw new ApiError(404, 'Active cloth category not found');
    allowed.clothCategoryId = category._id;
  }
  if (typeof allowed.name === 'string') allowed.name = allowed.name.trim();
  if (typeof allowed.prompt === 'string') allowed.prompt = allowed.prompt.trim();
  if (allowed.name !== undefined && !allowed.name) throw new ApiError(400, 'Pose name is required');
  if (allowed.prompt !== undefined && !allowed.prompt) throw new ApiError(400, 'Pose prompt is required');
  const update = { $set: allowed };
  if (patch.clothCategoryId !== undefined) update.$unset = { category: 1 };
  const pose = await Pose.findByIdAndUpdate(id, update, { new: true, runValidators: true })
    .populate('clothCategoryId', 'name slug tryOnRole');
  if (!pose) throw new ApiError(404, 'Pose not found');
  return pose;
};

const remove = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid pose ID');
  const pose = await Pose.findByIdAndUpdate(id, { $set: { isActive: false } }, { new: true });
  if (!pose) throw new ApiError(404, 'Pose not found');
  return pose;
};

const chooseRandomPose = async (filter) => {
  const [candidate] = await Pose.aggregate([
    { $match: filter },
    { $sample: { size: 1 } },
    { $project: { _id: 1 } },
  ]);
  if (!candidate) return null;
  return Pose.findByIdAndUpdate(candidate._id, { $set: { lastUsedAt: new Date() } }, { new: true });
};

const chooseForCategory = async (category) => {
  const legacyPose = await chooseRandomPose({ category, isActive: true });
  if (legacyPose) return legacyPose;
  const matchingCategories = await ClothCategory.find({ tryOnRole: category, isActive: true }).select('_id');
  if (!matchingCategories.length) return null;
  return chooseRandomPose({
    clothCategoryId: { $in: matchingCategories.map((item) => item._id) },
    isActive: true,
  });
};

const chooseForClothCategory = async (clothCategoryId, legacyCategory) => {
  return chooseForClothCategories(clothCategoryId ? [clothCategoryId] : [], legacyCategory);
};

const chooseForClothCategories = async (clothCategoryIds = [], legacyCategory) => {
  const categoryIds = [...new Set(clothCategoryIds.filter(Boolean).map(String))];
  if (categoryIds.length) {
    const categories = await ClothCategory.find({ _id: { $in: categoryIds }, isActive: true }).select('_id');
    if (!categories.length) return null;
    const pose = await chooseRandomPose({
      clothCategoryId: { $in: categories.map((category) => category._id) },
      isActive: true,
    });
    // Do not use another garment category's pose when this look has canonical categories.
    return pose || null;
  }
  return legacyCategory ? chooseForCategory(legacyCategory) : null;
};

module.exports = { create, list, update, remove, chooseForCategory, chooseForClothCategory, chooseForClothCategories };
