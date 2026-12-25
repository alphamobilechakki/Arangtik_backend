const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const helpers = require('../src/modules/admin/pose/adminPoseSelection.helpers');
const semanticData = require('../src/modules/admin/pose/poseSemanticProfiles.json');
const geometryData = require('../src/modules/admin/pose/poseGeometryFamilies.json');

const snapshotPath = path.join(__dirname, '..', 'tmp', 'phase12_pose_inputs.json');
const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
const snapshotPoses = Array.isArray(snapshot) ? snapshot : (snapshot.poses || []);
const makePose = (id, style, family, extra = {}) => ({
  _id: id,
  prompt: 'standing full length',
  imageFilename: `${id}.png`,
  semanticStyleVerified: true,
  semanticStyleId: style,
  semanticProfileConfidence: 'high',
  geometryFamilyId: family,
  geometryStatus: 'measured',
  selectionMode: 'auto',
  ...extra,
});

test('53 profiles match the saved pose snapshot and validate image plus prompt freshness', () => {
  assert.equal(Object.keys(semanticData.profiles).length, 53);
  assert.equal(snapshotPoses.length, 53);
  for (const source of snapshotPoses) {
    const id = String(source._id || source.id || source.poseId);
    const profile = semanticData.profiles[id];
    assert.ok(profile, `profile exists for ${id}`);
    assert.equal(profile.imageFilename, source.imageFilename);
    assert.equal(profile.promptSha256, helpers.hashPosePrompt(source.prompt));
    assert.match(profile.imageSha256, /^[a-f0-9]{64}$/);
    const current = helpers.attachPoseSemantics({ _id: id, imageFilename: source.imageFilename, prompt: source.prompt }, profile, profile.imageSha256);
    assert.equal(current.semanticProfileStatus, 'current');
    const staleImage = helpers.attachPoseSemantics({ _id: id, imageFilename: source.imageFilename, prompt: source.prompt }, profile, '0'.repeat(64));
    assert.equal(staleImage.semanticStyleVerified, false);
    const stalePrompt = helpers.attachPoseSemantics({ _id: id, imageFilename: source.imageFilename, prompt: `${source.prompt} changed` }, profile, profile.imageSha256);
    assert.equal(stalePrompt.semanticStyleVerified, false);
    const staleName = helpers.attachPoseSemantics({ _id: id, imageFilename: `renamed-${source.imageFilename}`, prompt: source.prompt }, profile, profile.imageSha256);
    assert.equal(staleName.semanticStyleVerified, false);
  }
});

test('unknown and low-confidence/prompt-only primary styles do not count as verified diversity', () => {
  const profile = {
    profileVersion: 1, poseId: 'x', imageFilename: 'x.png', imageSha256: 'a',
    promptSha256: helpers.hashPosePrompt('p'),
    primarySemanticStyle: { value: 'hands_clasped', evidenceSource: 'prompt_only', confidence: 'high' },
  };
  const pose = helpers.attachPoseSemantics({ _id: 'x', imageFilename: 'x.png', prompt: 'p' }, profile, 'a');
  assert.equal(pose.semanticStyleVerified, false);
  assert.equal(pose.semanticStyleId, null);
});

test('five-request shirt and pajama simulation improves semantic variety without breaking geometry rotation', () => {
  const candidates = [
    makePose('a', 'hand_at_hip', 'g1'),
    makePose('b', 'hands_in_pockets', 'g2'),
    makePose('c', 'arms_down', 'g3'),
    makePose('d', 'hand_at_hip', 'g4'),
    makePose('e', 'hands_clasped', 'g5'),
    makePose('f', 'hands_in_pockets', 'g6'),
    makePose('g', 'arms_crossed', 'g7'),
  ];
  const run = (semanticEnabled) => {
    const history = [];
    const styleHistory = [];
    const picks = [];
    for (let i = 0; i < 5; i++) {
      const result = helpers.selectDeterministicHybridPose({
        primaryCandidates: candidates,
        combinedCandidates: candidates,
        recentUserPoseIds: history,
        recentUserSemanticStyles: semanticEnabled ? styleHistory.slice(0, 5) : [],
      });
      picks.push(result.pose);
      history.unshift(result.pose._id);
      if (result.pose.semanticStyleVerified) styleHistory.unshift(result.pose.semanticStyleId);
    }
    return picks;
  };
  const oldPicks = run(false);
  const newPicks = run(true);
  const countStyles = (picks) => new Set(picks.map((p) => p.semanticStyleId)).size;
  assert.ok(countStyles(newPicks) >= countStyles(oldPicks));
  assert.ok(newPicks.every((p, i) => i === 0 || p.geometryFamilyId !== newPicks[i - 1].geometryFamilyId));
  assert.ok(newPicks.every((p, i) => i === 0 || p.semanticStyleId !== newPicks[i - 1].semanticStyleId));
});

test('actual seven-pose shirt and pajama pool gets 5 distinct styles vs 4 with the old geometry-only selector', () => {
  const ids = [
    '6b24c63f1dc87adb55288ec5', '6b24f92b3b9636c0a7300254',
    '6b24f8129a57c513ff498868', '6b24f8129a57c513ff498869',
    '6b24f8129a57c513ff498870', '6b24faf202ccd9c6468cabb2',
    '6b24faf202ccd9c6468cabb3',
  ];
  const candidates = ids.map((id) => {
    const profile = semanticData.profiles[id];
    const geometry = geometryData[id];
    return {
      _id: id,
      selectionMode: 'auto',
      ...(geometry || {}),
      semanticStyleId: profile.primarySemanticStyle.value,
      semanticStyleVerified: ['image_confirmed', 'landmark_supported'].includes(profile.primarySemanticStyle.evidenceSource)
        && ['high', 'medium'].includes(profile.primarySemanticStyle.confidence),
      semanticProfileConfidence: profile.primarySemanticStyle.confidence,
    };
  });
  const simulate = (semanticEnabled) => {
    const recentPoseIds = [];
    const recentStyles = [];
    const result = [];
    for (let i = 0; i < 5; i++) {
      const selection = helpers.selectDeterministicHybridPose({
        combinedCandidates: candidates,
        recentUserPoseIds: recentPoseIds,
        recentUserSemanticStyles: semanticEnabled ? recentStyles.slice(0, 5) : [],
      });
      result.push(selection.pose);
      recentPoseIds.unshift(String(selection.pose._id));
      if (selection.meta.semanticStyleId) recentStyles.unshift(selection.meta.semanticStyleId);
    }
    return result;
  };
  const old = simulate(false);
  const updated = simulate(true);
  assert.equal(new Set(old.map((p) => p.semanticStyleId)).size, 4);
  assert.equal(new Set(updated.map((p) => p.semanticStyleId)).size, 5);
  assert.equal(updated.filter((p, i) => i > 0 && p.semanticStyleId === updated[i - 1].semanticStyleId).length, 0);
  assert.equal(updated.filter((p, i) => i > 0 && p.geometryFamilyId === updated[i - 1].geometryFamilyId).length, 0);
});

test('semantic selection stays inside compatible pools and falls back safely when exhausted or unknown', () => {
  const styles = [makePose('male-shirt', 'arms_down', 'm1', { targetGender: 'MALE', category: 'shirt' })];
  const single = helpers.selectDeterministicHybridPose({ primaryCandidates: styles, combinedCandidates: styles });
  assert.equal(single.pose._id, 'male-shirt');
  assert.equal(single.meta.semanticStyleId, 'arms_down');
  const sameStyleAlternative = makePose('male-shirt-2', 'arms_down', 'm2', { targetGender: 'MALE', category: 'shirt' });
  const exhaustedPool = [...styles, sameStyleAlternative];
  const exhausted = helpers.selectDeterministicHybridPose({
    primaryCandidates: exhaustedPool,
    combinedCandidates: exhaustedPool,
    recentUserPoseIds: ['male-shirt'],
    recentUserSemanticStyles: ['arms_down'],
  });
  assert.ok(exhaustedPool.some((pose) => pose._id === exhausted.pose._id));
  assert.match(exhausted.meta.fallbackReason, /All compatible verified semantic styles/);
  const unknowns = exhaustedPool.map((pose) => ({ ...pose, semanticStyleVerified: false, semanticStyleId: null }));
  const unknownResult = helpers.selectDeterministicHybridPose({ primaryCandidates: unknowns, combinedCandidates: unknowns });
  assert.equal(unknownResult.meta.compatibleSemanticStyleCount, 0);
  assert.match(unknownResult.meta.fallbackReason, /No compatible pose/);
});

test('male, female and unisex gender gates remain intact before semantic diversity scoring', () => {
  const categoryId = 'category-shirt';
  const poses = [
    makePose('male-pose', 'arms_down', 'gm', { targetGender: 'MALE', clothCategoryId: categoryId }),
    makePose('female-pose', 'hands_clasped', 'gf', { targetGender: 'FEMALE', clothCategoryId: categoryId }),
    makePose('unisex-pose', 'hand_at_hip', 'gu', { targetGender: 'UNISEX', clothCategoryId: categoryId }),
  ];
  const selectFor = (targetGender) => {
    const pools = helpers.buildCandidatePools({
      allPoses: poses,
      primaryCategoryIds: [categoryId],
      targetGender,
      needsFullBody: true,
      minExpandedThreshold: 3,
    });
    const result = helpers.selectDeterministicHybridPose({
      primaryCandidates: pools.primaryCandidates,
      combinedCandidates: pools.combinedCandidates,
      recentUserSemanticStyles: ['hand_at_hip'],
    });
    return { pools, result };
  };
  const male = selectFor('MALE');
  const female = selectFor('FEMALE');
  assert.deepEqual(new Set(male.pools.primaryCandidates.map((p) => p.targetGender)), new Set(['MALE', 'UNISEX']));
  assert.deepEqual(new Set(female.pools.primaryCandidates.map((p) => p.targetGender)), new Set(['FEMALE', 'UNISEX']));
  assert.ok(male.pools.primaryCandidates.some((p) => p._id === male.result.pose._id));
  assert.ok(female.pools.primaryCandidates.some((p) => p._id === female.result.pose._id));
});

test('fixed admin and idempotent retry assignments remain higher priority than semantic diversity', () => {
  const candidates = [
    makePose('fixed', 'hands_clasped', 'g1', { selectionMode: 'fixed', priority: 1 }),
    makePose('other', 'arms_down', 'g2'),
  ];
  const fixed = helpers.selectDeterministicHybridPose({ combinedCandidates: candidates, recentUserSemanticStyles: ['hands_clasped'] });
  assert.equal(fixed.pose._id, 'fixed');
  assert.equal(fixed.meta.mode, 'admin_fixed');
  const retry = helpers.selectDeterministicHybridPose({ combinedCandidates: candidates, existingPoseId: 'other', recentUserSemanticStyles: ['arms_down'] });
  assert.equal(retry.pose._id, 'other');
  assert.equal(retry.meta.mode, 'idempotent_reuse');
});

test('semantic profile rows carry independent attributes, provenance and confidence fields', () => {
  const required = ['poseId', 'imageFilename', 'imageSha256', 'primarySemanticStyle', 'armGesture', 'leftHandPlacement', 'rightHandPlacement', 'bodyOrientation', 'posture', 'legPosition', 'framing', 'requiredProps', 'confidenceLevel', 'profileVersion'];
  for (const profile of Object.values(semanticData.profiles)) {
    for (const key of required) assert.ok(Object.hasOwn(profile, key), `${profile.poseId} has ${key}`);
    for (const key of ['primarySemanticStyle', 'armGesture', 'leftHandPlacement', 'rightHandPlacement', 'bodyOrientation', 'posture', 'legPosition', 'framing', 'requiredProps']) {
      assert.ok(Object.hasOwn(profile[key], 'evidenceSource'), `${profile.poseId}.${key} has evidenceSource`);
      assert.ok(Object.hasOwn(profile[key], 'confidence'), `${profile.poseId}.${key} has confidence`);
    }
    assert.ok(['high', 'medium', 'low', 'unknown'].includes(profile.confidenceLevel));
  }
  assert.equal(Object.keys(geometryData).length >= 1, true);
});
