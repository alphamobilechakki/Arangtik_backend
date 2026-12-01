const express = require('express');
const router = express.Router();
const aiSuggestionController = require('./aiSuggestion.controller');
const {
  validateCreateSuggestion,
  validateSelectionFields,
  validateSuggestionIdParam,
} = require('./aiSuggestion.validation');
const { protect } = require('../../middlewares/auth.middleware');
const { checkQuota } = require('../../middlewares/quota.middleware');

router.use(protect);

// Step 1: Suggest combinations from wardrobe + jewellery metadata
router.post(
  '/',
  checkQuota('aiOutfitSuggestions', { isMonthlyCredit: true }),
  validateCreateSuggestion,
  aiSuggestionController.createSuggestion
);
router.post(
  '/:id/refresh',
  validateSuggestionIdParam,
  checkQuota('aiOutfitSuggestions', { isMonthlyCredit: true }),
  aiSuggestionController.refreshSuggestion
);

// Step 2: Preview alternatives, swap items, and generate virtual try-on image
router.get('/:id/alternatives', validateSuggestionIdParam, aiSuggestionController.getAlternatives);
router.patch(
  '/:id',
  validateSuggestionIdParam,
  validateSelectionFields,
  aiSuggestionController.updateSelection
);
router.post(
  '/:id/generate',
  validateSuggestionIdParam,
  checkQuota('virtualTryOn', { isMonthlyCredit: true }),
  validateSelectionFields,
  aiSuggestionController.generateLook
);

// Step 3: Engagement & history
router.post('/:id/wear', validateSuggestionIdParam, aiSuggestionController.markAsWorn);
router.patch('/:id/favorite', validateSuggestionIdParam, aiSuggestionController.toggleFavorite);
router.get('/', aiSuggestionController.getSuggestions);
router.get('/:id', validateSuggestionIdParam, aiSuggestionController.getSuggestionById);
router.delete('/:id', validateSuggestionIdParam, aiSuggestionController.deleteSuggestion);

module.exports = router;
