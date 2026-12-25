# Phase 12 final deployment safety report

Status: **Local checks pass. Production deployment remains gated** on live cross-worker Redis verification and separate approval for the production index creation and metadata backfill. No paid API calls, production writes, backfill, or deployment were run in this work.

## Idempotency indexes

Both `AiLook` and `AiSuggestion` use a unique compound index with this partial filter:

```js
{ idempotencyKey: { $type: 'string', $gt: '' } }
```

The compound sparse index is unsafe for this use: `userId` is present on records without a key, so those records can still enter a compound sparse index and collide as missing-key values for the same user. The partial index excludes missing, null, and empty-string keys. Request keys are trimmed before storage, and duplicate non-empty keys for one user remain unique.

Read-only production inspection found 43 AiLook and 7 AiSuggestion records. All 50 have no `idempotencyKey`; none had explicit null, empty, or non-empty keys, so no existing keyed duplicates were found. Multiple keyless records exist for the same users (4 users in AiLook, 2 in AiSuggestion). This supports legacy keyless compatibility. The five-request same-outfit selection test also exercises requests without idempotency keys; database persistence of repeated requests still depends on the new partial index being created before rollout.

No `syncIndexes()` operation is part of this change. Preflight duplicate non-empty keys, then create each index explicitly before deploying the backend.

## Redis locks

The lock requires a ready Redis client and uses `SET NX PX`, a random ownership token, lease renewal via compare-token Lua, and compare-token Lua release. Redis absence, command timeout, or lost ownership fails closed with 503; it does not fall back to a process-only lock. AI Stylist and AI Suggestion both use the shared per-user lock, state checks, and deterministic queue job IDs. Mock tests cover same-process contention, lease renewal past a short TTL, stale-token release protection, and Redis-unavailable behavior.

**Live cross-worker behavior is unverified.** No usable local Redis service was available, and mocked tests do not establish cross-worker safety or timing under real Redis/network faults. Keep production rollout gated until tested against an isolated real Redis and multiple backend workers, including slow operations that outlive the initial lease and Redis interruption/recovery.

## Pose metadata and geometry

The production pose collection was inspected read-only. An offline dry-run of the captured 53 records proposes updates to 53 records: 16 MALE and 18 FEMALE gender inferences; category ID synchronization for 53 records only where the multi-category field is empty; framing and posture metadata for 53 records only where unset/unknown; required-prop metadata for 13 records only where unset/none. Existing explicit values and category assignments are guarded by per-field preconditions. The script never updates IDs, images, saved prompts, or AI-look history.

Rollback checks each field against the exact value written by the backfill, so a later admin edit is skipped. The snapshot JSON round-trip is covered, including rehydration of category ObjectIds. The mapping is a separate local JSON asset keyed by pose ID and image filename; it does not mutate pose documents.

Offline MediaPipe analysis of all 53 pose images measured 35 with high confidence and left 18 low/unknown. It identified 33 candidate geometry families at a 0.070 torso-unit threshold. Two measured near-duplicate pairs were grouped (distance 0.000 and 0.067); family IDs do not automatically imply diversity. Low-confidence poses are marked unknown instead of counted as unique. Still images cannot directly establish weight distribution, and face orientation was detectable in only 7 images, so neither is claimed as a verified metric.

## Local readiness evidence

- Node syntax checks passed for touched backend services, the backfill script, and tests.
- Focused Node suites passed: **19/19**. They cover idempotency index declarations, pose selection, mocked lock behavior, no-key generation, refund/error paths, and backfill/rollback safeguards.
- Saved-pose/cache Python test passed: **1/1**. Saved pose forwarding uses stored pose URL/prompt; no added OpenAI call is made on that path.
- Admin frontend production build passed. Vite reports the existing `AdminRoutes` chunk above 700 kB.
- No Android or iOS source changes were made. The idempotency header remains optional; clients that omit it retain keyless behavior. Redis outage intentionally returns 503 for generation requests rather than accepting unprotected work.
- Python try-on/cache runtime code was not changed. Existing analysis cache keys and cache behavior remain as before.

## Final real-integration gate update

- **MongoDB partial-index integration: PASS.** Started the installed MongoDB 8.2 binary on `127.0.0.1:27018` with a fresh isolated data directory and test database. Created the exact schema partial index separately for AiLook and AiSuggestion. For each collection, two same-user documents with missing keys, one null key, and one empty key all inserted successfully; a duplicate non-empty key for the same user failed with MongoDB error 11000; the same key for a different user succeeded. The test database was dropped and the local mongod process was stopped. No production URI or collection was used.
- **Redis and BullMQ real integration: PENDING.** Docker Desktop, WSL, Redis/Memurai/Valkey executables and services, and local listeners on ports 6379/6380 were absent. No independent Redis endpoint was available to verify as non-production. No real Redis process tests or BullMQ worker processing were run.

## Deployment sequence (commands are for a separately approved window)

1. Back up the production database and run the duplicate-key preflight below. Resolve any returned rows before index creation.
2. Create both partial indexes using `mongosh`; do not use `syncIndexes()`.
3. Deploy the Node backend and confirm every worker uses the same reachable Redis configuration. Run the real multi-worker lock test before enabling traffic.
4. Deploy the Python backend (no cache migration is required), then deploy the admin frontend.
5. Run the production backfill dry-run again and compare its 53-record plan with the reviewed snapshot. After explicit approval, apply with a rollback snapshot.
6. Verify mobile API flows, saved pose forwarding, cache hits, and admin geometry metrics. Keep Android/iOS binaries unchanged unless a later client change is approved.

Duplicate-key preflight:

```js
db.ailooks.aggregate([
  { $match: { idempotencyKey: { $type: 'string', $gt: '' } } },
  { $group: { _id: { userId: '$userId', idempotencyKey: '$idempotencyKey' }, count: { $sum: 1 }, ids: { $push: '$_id' } } },
  { $match: { count: { $gt: 1 } } }
])
db.aisuggestions.aggregate([
  { $match: { idempotencyKey: { $type: 'string', $gt: '' } } },
  { $group: { _id: { userId: '$userId', idempotencyKey: '$idempotencyKey' }, count: { $sum: 1 }, ids: { $push: '$_id' } } },
  { $match: { count: { $gt: 1 } } }
])
```

Index creation:

```js
db.ailooks.createIndex(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, name: 'userId_1_idempotencyKey_1_valid_unique', partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } } }
)
db.aisuggestions.createIndex(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, name: 'userId_1_idempotencyKey_1_valid_unique', partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } } }
)
```

Backfill dry-run and approved apply/rollback commands:

```powershell
node scripts/backfillPosesPhase12.js --prod
node scripts/backfillPosesPhase12.js --prod --apply --snapshot tmp/phase12_pose_backfill_rollback.json
node scripts/backfillPosesPhase12.js --prod --rollback tmp/phase12_pose_backfill_rollback.json
```

Do not run the apply or rollback command until production-write approval is given.
