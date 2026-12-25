const express = require('express');
const router = express.Router();
const { protectAdmin } = require('../../../middlewares/auth.middleware');
const upload = require('../../../middlewares/upload.middleware');
const controller = require('./adminPose.controller');
const ApiError = require('../../../utils/apiError');
const imageUpload = upload.createMulterInstance({
  fileSize: 10 * 1024 * 1024,
  fileFilter: (req, file, callback) => {
    if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) return callback(null, true);
    return callback(new ApiError(400, 'Pose image must be JPG, PNG, or WEBP'));
  },
}).single('image');

router.use(protectAdmin);
router.get('/', controller.list);
router.get('/coverage', controller.coverage);
router.get('/backfill-preview', controller.backfillPreview);
router.post('/', imageUpload, controller.create);
router.patch('/:id', controller.update);
router.delete('/:id', controller.remove);
module.exports = router;
