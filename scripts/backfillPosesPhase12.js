#!/usr/bin/env node
/**
 * Safe, idempotent Phase 12 pose metadata backfill script.
 *
 * Modes:
 *   --dry-run (default): Inspects DB and prints proposed updates without writing.
 *   --apply [--snapshot <path>]: Saves pre-change rollback snapshot and applies ONLY missing fields.
 *   --rollback <path>: Restores original pose documents from a saved rollback snapshot.
 *
 * Protection guarantees:
 *   - Never overwrites existing explicit targetGender (MALE/FEMALE/UNISEX).
 *   - Never overwrites non-empty admin clothCategoryIds or clothCategoryId.
 *   - Never overwrites explicit non-'unknown' framingType / postureType or non-'none' requiredProp.
 *   - Never touches _id, imageUrl, imageFilename, prompt, promptModel, isActive, or AiLook history.
 *   - Ambiguous genders remain unset (never guessed).
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { inferUnambiguousGender, inferPoseMetadata, getPoseCategoryIds } = require('../src/modules/admin/pose/adminPoseSelection.helpers');

const computePoseBackfillPlan = (poses = []) => {
  const operations = [];
  const summary = {
    totalPoses: poses.length,
    wouldUpdate: 0,
    alreadyUpToDate: 0,
    targetGenderBackfills: { MALE: 0, FEMALE: 0, UNISEX: 0 },
    ambiguousGenderSkipped: 0,
    clothCategoryIdsSynced: 0,
    framingPopulated: 0,
    posturePopulated: 0,
    requiredPropPopulated: 0,
  };

  for (const pose of poses) {
    const $set = {};
    const previousValues = {};
    const unsetOnRollback = [];
    const preconditions = {};

    // 1. targetGender: only fill if missing/unset AND unambiguous
    const hasExplicitGender = Boolean(pose.targetGender && ['MALE', 'FEMALE', 'UNISEX'].includes(String(pose.targetGender).toUpperCase()));
    if (!hasExplicitGender) {
      const inferredGender = inferUnambiguousGender(pose);
      if (inferredGender.value && inferredGender.reason !== 'explicit') {
        $set.targetGender = inferredGender.value;
        preconditions.targetGender = pose.targetGender === undefined ? { $exists: false } : pose.targetGender;
        summary.targetGenderBackfills[inferredGender.value] += 1;
        if (pose.targetGender === undefined) unsetOnRollback.push('targetGender');
        else previousValues.targetGender = pose.targetGender;
      } else {
        summary.ambiguousGenderSkipped += 1;
      }
    }

    // 2. clothCategoryIds: only populate if empty/missing, preserving clothCategoryId
    const existingMulti = Array.isArray(pose.clothCategoryIds) ? pose.clothCategoryIds.filter(Boolean) : [];
    if (existingMulti.length === 0) {
      const derivedIds = getPoseCategoryIds(pose);
      if (derivedIds.length > 0) {
        $set.clothCategoryIds = derivedIds.map((id) =>
          mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id
        );
        preconditions.clothCategoryIds = pose.clothCategoryIds === undefined ? { $exists: false } : pose.clothCategoryIds;
        summary.clothCategoryIdsSynced += 1;
        if (pose.clothCategoryIds === undefined) unsetOnRollback.push('clothCategoryIds');
        else previousValues.clothCategoryIds = pose.clothCategoryIds;
      }
    }

    // 3. Structural metadata (framingType, postureType, requiredProp): fill only if missing/unknown/none
    const meta = inferPoseMetadata(pose);
    if ((!pose.framingType || pose.framingType === 'unknown') && meta.framingType && meta.framingType !== 'unknown') {
      $set.framingType = meta.framingType;
      preconditions.framingType = pose.framingType === undefined ? { $exists: false } : pose.framingType;
      summary.framingPopulated += 1;
      if (pose.framingType === undefined) unsetOnRollback.push('framingType');
      else previousValues.framingType = pose.framingType;
    }
    if ((!pose.postureType || pose.postureType === 'unknown') && meta.postureType && meta.postureType !== 'unknown') {
      $set.postureType = meta.postureType;
      preconditions.postureType = pose.postureType === undefined ? { $exists: false } : pose.postureType;
      summary.posturePopulated += 1;
      if (pose.postureType === undefined) unsetOnRollback.push('postureType');
      else previousValues.postureType = pose.postureType;
    }
    if ((!pose.requiredProp || pose.requiredProp === 'none') && meta.requiredProp && meta.requiredProp !== 'none') {
      $set.requiredProp = meta.requiredProp;
      preconditions.requiredProp = pose.requiredProp === undefined ? { $exists: false } : pose.requiredProp;
      summary.requiredPropPopulated += 1;
      if (pose.requiredProp === undefined) unsetOnRollback.push('requiredProp');
      else previousValues.requiredProp = pose.requiredProp;
    }

    if (Object.keys($set).length > 0) {
      summary.wouldUpdate += 1;
      operations.push({
        poseId: pose._id,
        name: pose.name,
        $set,
        preconditions,
        rollback: { previousValues, unsetOnRollback },
      });
    } else {
      summary.alreadyUpToDate += 1;
    }
  }

  return { summary, operations };
};

const applyBackfillPlan = async (collection, { dryRun = true, snapshotPath = '' } = {}) => {
  const poses = await collection.find({}).sort({ createdAt: 1 }).toArray();
  const plan = computePoseBackfillPlan(poses);

  if (dryRun) {
    return { mode: 'dry-run', ...plan, appliedCount: 0, snapshotPath: null };
  }

  const snapshot = {
    createdAt: new Date().toISOString(),
    totalPoses: poses.length,
    entries: plan.operations.map((op) => ({
      poseId: String(op.poseId),
      name: op.name,
      appliedValues: op.$set,
      rollback: op.rollback,
    })),
  };

  if (snapshotPath) {
    fs.mkdirSync(path.dirname(path.resolve(snapshotPath)), { recursive: true });
    fs.writeFileSync(path.resolve(snapshotPath), JSON.stringify(snapshot, null, 2), 'utf8');
  }

  let appliedCount = 0;
  for (const op of plan.operations) {
    const res = await collection.updateOne({ _id: op.poseId, ...op.preconditions }, { $set: op.$set });
    if (res.modifiedCount > 0) appliedCount += 1;
  }

  return {
    mode: 'apply', ...plan, appliedCount,
    skippedCount: plan.operations.length - appliedCount,
    snapshotPath: snapshotPath || null, snapshot,
  };
};

const rollbackBackfillSnapshot = async (collection, snapshot) => {
  let restoredCount = 0;
  let skippedCount = 0;
  for (const entry of snapshot.entries || []) {
    const id = mongoose.Types.ObjectId.isValid(entry.poseId)
      ? new mongoose.Types.ObjectId(entry.poseId)
      : entry.poseId;
    const hydrateValue = (field, value) => {
      if (field !== 'clothCategoryIds' || !Array.isArray(value)) return value;
      return value.map((id) => mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id);
    };
    const appliedValues = Object.fromEntries(
      Object.entries(entry.appliedValues || {}).map(([field, value]) => [field, hydrateValue(field, value)])
    );
    if (!appliedValues || typeof appliedValues !== 'object') {
      skippedCount += 1;
      continue;
    }
    let entryRestored = false;
    const previousValues = Object.fromEntries(
      Object.entries(entry.rollback?.previousValues || {}).map(([field, value]) => [field, hydrateValue(field, value)])
    );
    const unsetOnRollback = new Set(entry.rollback?.unsetOnRollback || []);
    for (const [field, appliedValue] of Object.entries(appliedValues)) {
      const update = Object.prototype.hasOwnProperty.call(previousValues, field)
        ? { $set: { [field]: previousValues[field] } }
        : unsetOnRollback.has(field) ? { $unset: { [field]: '' } } : null;
      if (!update) continue;
      const res = await collection.updateOne({ _id: id, [field]: appliedValue }, update);
      if (res.modifiedCount > 0) entryRestored = true;
    }
    if (entryRestored) restoredCount += 1;
    else skippedCount += 1;
  }
  return { mode: 'rollback', entries: (snapshot.entries || []).length, restoredCount, skippedCount };
};

if (require.main === module) {
  require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const rollbackIdx = args.indexOf('--rollback');
  const rollbackFile = rollbackIdx !== -1 ? args[rollbackIdx + 1] : '';
  const snapIdx = args.indexOf('--snapshot');
  const snapshotPath = snapIdx !== -1 ? args[snapIdx + 1] : path.resolve(__dirname, `../tmp_pose_backfill_rollback_${Date.now()}.json`);
  const useProd = args.includes('--prod');
  const uri = useProd ? process.env.MONGODB_URI_PRODUCTION : process.env.MONGODB_URI;

  (async () => {
    if (!uri) throw new Error('MongoDB URI is not configured');
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
    const collection = mongoose.connection.db.collection('poses');
    if (rollbackFile) {
      const snapshot = JSON.parse(fs.readFileSync(path.resolve(rollbackFile), 'utf8'));
      const result = await rollbackBackfillSnapshot(collection, snapshot);
      console.log(JSON.stringify(result, null, 2));
    } else {
      const result = await applyBackfillPlan(collection, { dryRun: !apply, snapshotPath: apply ? snapshotPath : '' });
      console.log(JSON.stringify({ mode: result.mode, summary: result.summary, appliedCount: result.appliedCount, snapshotPath: result.snapshotPath }, null, 2));
    }
    await mongoose.disconnect();
  })().catch((err) => {
    console.error('[Pose Backfill Error]', err.message);
    process.exit(1);
  });
}

module.exports = {
  computePoseBackfillPlan,
  applyBackfillPlan,
  rollbackBackfillSnapshot,
};
