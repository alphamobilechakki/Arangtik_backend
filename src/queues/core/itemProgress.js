const { getIO } = require('../../config/socket.config');

const emitItemProgress = ({ userId, itemId, type, event, status, progress, errorMessage }) => {
  const payload = {
    itemId: String(itemId),
    type,
    status,
    progress: Math.max(0, Math.min(100, Math.round(progress))),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  };
  try {
    getIO().to(String(userId)).emit(event, payload);
  } catch {
    // Socket.IO may not be initialized in tests or standalone worker mode.
  }
  return payload;
};

/** Keep the BullMQ job, item document, and owner socket event in sync. */
const reportItemProgress = async ({
  job,
  model,
  itemId,
  userId,
  type,
  event,
  status = 'PROCESSING',
  progress,
  errorMessage,
}) => {
  const boundedProgress = Math.max(0, Math.min(100, Math.round(progress)));
  await job.updateProgress(boundedProgress);

  const update = { processingStatus: status, processingProgress: boundedProgress };
  if (status === 'PROCESSING') {
    if (type === 'cloth') update.failureReason = '';
    if (type === 'jewellery') update.processingFailureReason = '';
  }
  if (type === 'cloth' && errorMessage !== undefined) update.failureReason = errorMessage;
  if (type === 'jewellery' && errorMessage !== undefined) update.processingFailureReason = errorMessage;
  await model.findByIdAndUpdate(itemId, update).catch((err) => {
    console.warn(`[${type} progress] Could not persist progress for ${itemId}:`, err.message);
  });

  return emitItemProgress({ userId, itemId, type, event, status, progress: boundedProgress, errorMessage });
};

module.exports = { reportItemProgress, emitItemProgress };
