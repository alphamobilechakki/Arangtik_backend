const mongoose = require('mongoose');
const ApiError = require('../../../utils/apiError');

const PROMPT_COLLECTIONS = {
  cloth: 'cloth_prompts',
  jewellery: 'jewellery_prompts',
  tryon: 'tryon_prompts',
};

const parsePagination = ({ page = 1, limit = 20 } = {}) => {
  const parsedPage = Number(page);
  const parsedLimit = Number(limit);
  if (!Number.isInteger(parsedPage) || parsedPage < 1) {
    throw new ApiError(400, 'page must be a positive integer');
  }
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    throw new ApiError(400, 'limit must be an integer between 1 and 100');
  }
  return { page: parsedPage, limit: parsedLimit, skip: (parsedPage - 1) * parsedLimit };
};

const getCollection = (name) => mongoose.connection.collection(name);

const countBy = (field) => [
  { $group: { _id: { $ifNull: [`$${field}`, 'unknown'] }, count: { $sum: 1 } } },
  { $sort: { count: -1, _id: 1 } },
];

const getPromptRecords = async (collectionKey, query) => {
  const collectionName = PROMPT_COLLECTIONS[collectionKey];
  if (!collectionName) throw new ApiError(404, 'Prompt collection not found');
  const { page, limit, skip } = parsePagination(query);
  const collection = getCollection(collectionName);
  const [records, total] = await Promise.all([
    collection.find({}).sort({ created_at: -1, _id: -1 }).skip(skip).limit(limit).toArray(),
    collection.countDocuments({}),
  ]);

  return {
    records,
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

const getAnalytics = async () => {
  const collectionStats = await Promise.all(
    Object.entries(PROMPT_COLLECTIONS).map(async ([feature, collectionName]) => {
      const [stats] = await getCollection(collectionName).aggregate([{
        $facet: {
          total: [{ $count: 'count' }],
          byKind: countBy('kind'),
          byStage: countBy('stage'),
          byProvider: countBy('provider'),
        },
      }]).toArray();

      return {
        feature,
        collection: collectionName,
        total: stats.total[0]?.count || 0,
        byKind: stats.byKind,
        byStage: stats.byStage,
        byProvider: stats.byProvider,
      };
    })
  );

  return {
    total: collectionStats.reduce((sum, item) => sum + item.total, 0),
    collections: collectionStats,
  };
};

module.exports = { getPromptRecords, getAnalytics };
