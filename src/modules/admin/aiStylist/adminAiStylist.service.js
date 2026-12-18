const AiLook = require('../../aiStylist/aiLook.model');

const getLookTraces = async (query = {}) => {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 25));
  const filter = { isDeleted: { $ne: true } };
  const status = String(query.status || '').toUpperCase();
  if (['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'].includes(status)) filter.status = status;
  const search = String(query.search || '').trim().slice(0, 100);
  if (search) {
    const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [
      { bullmqJobId: rx }, { pythonJobId: rx }, { errorMessage: rx }, { failureDetail: rx },
      { failureStage: rx },
    ];
  }
  const [looks, total] = await Promise.all([
    AiLook.find(filter).select('-avatarUrl -jewelleryIds -activeUserId')
      .sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
      .populate('topWearId', 'name category subCategory')
      .populate('bottomWearId', 'name category subCategory')
      .populate({ path: 'poseId', select: 'name imageUrl prompt targetGender clothCategoryId', populate: { path: 'clothCategoryId', select: 'name slug' } })
      .populate({ path: 'userId', select: 'gender' }).lean(),
    AiLook.countDocuments(filter),
  ]);
  return { looks, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
};

module.exports = { getLookTraces };
