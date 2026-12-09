const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateScores, chooseDefault, serializePreference } = require('../src/modules/auth/landingPreference.service');

test('landing preference scores feature opens and meaningful actions using server weights', () => {
  const scores = calculateScores({}, new Date(), [
    { feature: 'wardrobe', eventType: 'feature_open' },
    { feature: 'jewellery', eventType: 'meaningful_action', count: 2 },
  ], new Date());

  assert.equal(scores.wardrobe, 1);
  assert.equal(scores.jewellery, 6);
});

test('landing preference applies a seven-day half-life to stored scores', () => {
  const now = new Date('2026-12-09T00:00:00.000Z');
  const scores = calculateScores({ wardrobe: 10 }, new Date('2026-12-02T00:00:00.000Z'), [], now);

  assert.equal(scores.wardrobe, 5);
});

test('landing preference uses fallback until enough usage, then selects a clear leader', () => {
  assert.equal(chooseDefault({ wardrobe: 2, tiniTini: 1, jewellery: 0 }), 'wardrobe');
  assert.equal(chooseDefault({ wardrobe: 5, tiniTini: 6, jewellery: 0 }), 'tiniTini');
});

test('landing preference retains the current default when the lead is within hysteresis margin', () => {
  assert.equal(chooseDefault({ wardrobe: 10, tiniTini: 11, jewellery: 0 }, 'wardrobe'), 'wardrobe');
  assert.equal(chooseDefault({ wardrobe: 10, tiniTini: 12, jewellery: 0 }, 'wardrobe'), 'tiniTini');
});

test('serialized preference gives a manual selection precedence over automatic choice', () => {
  const result = serializePreference({
    scores: { wardrobe: 4 },
    defaultFeature: 'wardrobe',
    manualOverride: 'jewellery',
  });
  assert.equal(result.effectiveFeature, 'jewellery');
  assert.equal(result.manualOverride, 'jewellery');
  assert.equal(result.scores.tiniTini, 0);
});
