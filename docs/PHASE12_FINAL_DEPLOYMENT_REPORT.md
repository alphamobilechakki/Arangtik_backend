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

## Post-deployment read-only checks

- `GET https://api.arangtik.com/api/health`: **PASS**, HTTP 200, production environment, database connected (`arangtik`).
- Production `ailooks` and `aisuggestions` indexes: **PASS**, exact unique partial index present in both; respectively 43 and 7 records still have a missing key; zero duplicate non-empty valid-key groups. Checked via read-only `listIndexes` and aggregation.
- `GET https://bg.arangtik.com/health`: **PASS**, HTTP 200. Flux is configured; the optional Qwen GPU worker reports offline. No generation request was sent.
- `GET https://arangtik.com/admin/login`: **route PASS**, HTTP 200. **Phase 12 admin UI deployment FAIL/mismatch:** the served lazy admin bundle does not contain the geometry metrics present in the local built bundle (`near-duplicate groups`, `verified geometry families`, `Low geometry diversity`). Redeploy the updated admin frontend before considering this item complete.
- Production Redis lock behavior and real BullMQ processing remain **PENDING**. The public health endpoint does not expose Redis readiness, and no generation request was issued because it could charge credits or invoke paid providers.

## Manual mobile try-on preparation (read-only)

The active male account containing both named garments has a saved avatar. Test garment IDs are Black Button-Up Shirt `6b1d420b575b37b9a7f1d099` and Light Blue Pajama `6b2386930b1b90452ff2500b`. The pair uses Shirt + Trousers categories. With the current production pose records and local Phase 12 selector, the compatible pool is 7 poses with 7 mapped geometry families and no unknown-geometry members:

| Pose ID | Geometry family |
|---|---|
| `6b24c63f1dc87adb55288ec5` | `gf-1467b9d11354` |
| `6b24f92b3b9636c0a7300254` | `gf-278b102e36af` |
| `6b24f8129a57c513ff498868` | `gf-6c5650000bdb` |
| `6b24f8129a57c513ff498869` | `gf-47fd61d01046` |
| `6b24f8129a57c513ff498870` | `gf-36ff12a262f5` |
| `6b24faf202ccd9c6468cabb2` | `gf-bb3a6daa979e` |
| `6b24faf202ccd9c6468cabb3` | `gf-91cf4b17ecc1` |

Recent pose history has six entries: `6b24c63f1dc87adb55288ec5` three times, then `6b24f92b3b9636c0a7300254`, `6b24c2a512b9ddd8451f61d3`, and `6b24f8129a57c513ff49886d`. A pure local simulation against that history predicts the next three as `6b24f8129a57c513ff498868` (Western Outfit Unisex Full-Length Mannequin Pose), `6b24f8129a57c513ff498869` (Normal Outfit Unisex Full-Length Mannequin Pose), then `6b24faf202ccd9c6468cabb2` (Normal Fallback Mannequin Pose - Hand at Hip). All three are different IDs and families. This is a prediction from local selection logic, not a production request.

The active production `tryOnImage` price is 100 app credits. Three successful manual generations are expected to deduct 300 total app credits, one per request. Saved pose selection itself adds zero OpenAI calls; exact total OpenAI analysis calls remain dependent on image-hash cache hits. The matching account currently has 8 persistent analysis cache records (1 avatar analysis, 3 garment analyses, 4 eligibility checks); the global cache has 8 active records and zero expired records. These counts do not prove that every exact image in the next request will hit cache. Cache TTL indexes are present on `expires_at` and `lease_expires_at`, both with `expireAfterSeconds: 0`. Provider-side Flux credits are not exposed by the health API.

**Manual testing gate: HOLD** until production Redis/BullMQ availability is confirmed. The local workspace environment has no `REDIS_URL` and resolves to loopback `127.0.0.1:6379`; a read-only PING was refused. This does not establish the deployed host's Redis configuration, which is not exposed by the public health API.

## Complete Remaining Production Setup — latest verification

- The current local admin frontend `npm run build` passed. Its local `dist` is configured for the production API and contains all three Phase 12 geometry metric labels. Admin chunk: `AdminRoutes-CWIRnMNd.js` (about 1.05 MB; Vite emits its large-chunk warning). The live site still serves `AdminRoutes-aRzQRk1f.js` without those labels. Publication is not confirmed.
- No control-plane connector or repository deployment manifest for the running Node/Python hosts is available in this session. Node health and Mongo state are verified, but neither Node build SHA, deployed Redis environment, BullMQ worker state, nor platform backup status can be inspected here. Python health reports version 4.1.0 but no build SHA. These deployment/revision/backup checks remain **PENDING**.
- The fresh read-only pose dry-run proposes exactly these fields: `targetGender`, `clothCategoryIds`, `framingType`, `postureType`, and `requiredProp`. It proposes MALE for 16 poses and FEMALE for 18; 19 already have explicit gender. It adds `clothCategoryIds` to 53 records only where currently empty, populates framing/posture for 53 missing fields each, and infers a required prop for 13 missing fields. No ID, image, prompt, primary category, or currently set admin metadata is in the write set. Geometry confidence remains 35 mapped / 18 unknown, 33 measured families, 2 near-duplicate groups.
- Prepared files are local and marked not applied: `tmp/phase12_deployment_review/pose_backfill_dry_run.json` and `tmp/phase12_deployment_review/pose_backfill_rollback_prepared.json`. The rollback file contains the expected applied values, previous values/unsets, and per-field preconditions. Before any approved application, rerun the dry-run and generate a fresh snapshot so it reflects any intervening admin edits.
- Verified production pose pool simulation still yields 7 compatible poses / 7 distinct measured families for the test outfit; predicted sequence remains in the Manual mobile try-on preparation section. This is a local selector simulation using read-only production records, not confirmation of runtime behavior from the deployed Node revision.
- Existing mobile clients remain compatible with omitted `Idempotency-Key`: all 50 current AiLook/AiSuggestion records are keyless and both deployed partial indexes exclude missing keys. No generation request was used to test this.

## Final setup hand-off

Public DNS for `arangtik.com`, `api.arangtik.com`, and `bg.arangtik.com` resolves to `157.173.124.137`; the origin identifies as Nginx. RDAP identifies that IP as Contabo GmbH. The MongoDB production URI host is MongoDB Atlas (`cluster0.unohdsi.mongodb.net`). This identifies the hosting products, not their private control-plane state. No deployment manifest/GitHub Actions workflow, local SSH host entry, or SSH-agent identity is available, so I did not publish or connect to the VPS.

Current source/build comparison targets:

- Backend source revision: `98b09486cc31bc5447ccdc0f5ab287d1ac4f3414`.
- `src/modules/admin/pose/adminPose.service.js` SHA-256: `AE8F7BA33441A7A1BB4AB9B382B1C9038504056DF47A0B9F428F264808BB9F49`.
- `src/modules/admin/pose/poseGeometryFamilies.json` SHA-256: `9FF82F8EBD4B4D59B67657BFFC072321D029B4003AFFD35B5241018B45E7C8CE`.
- Frontend source revision: `579e5271283fb618c2f46fc7d6e809dfc0e12953`; expected served admin chunk: `AdminRoutes-CWIRnMNd.js`, SHA-256 `63C85570FFC9510C00F1C7B1F246BB10928344AC897EEA3D31203C63696E7534`.

Manual frontend publication through the Contabo VPS:

1. Open the Contabo Customer Panel at `https://my.contabo.com`, select the VPS, and use the existing SSH login or its console. Do not put passwords or Redis values in chat.
2. On the VPS, inspect the Nginx server block for `arangtik.com` and its `root` directive with `sudo nginx -T 2>/dev/null`. Use that existing document root; do not guess it or delete old assets.
3. From the local `Arangtik-frontend` directory, copy `dist/assets/` into the document root’s `assets/` directory first, then copy `dist/index.html` last. This retains old hashed assets and requires no cache clearing. The local build targets `https://api.arangtik.com/api`.
4. Verify `/admin/login` and fetch `/assets/AdminRoutes-CWIRnMNd.js`; confirm it contains `verified geometry families`, `near-duplicate groups`, and `Low geometry diversity`. Sign in and inspect `/admin/poses` coverage.

Manual Node/Redis/BullMQ verification on that VPS:

1. In the same backend checkout and service environment, record `git rev-parse HEAD` and `sha256sum src/modules/admin/pose/adminPose.service.js src/modules/admin/pose/poseGeometryFamilies.json`; compare against the hashes above. Confirm the process manager (`pm2 list` or `systemctl`) shows the expected backend process online. Keep env output redacted.
2. Run a one-off read-only Node probe under the backend service’s actual environment. It must report only Redis endpoint hostname/port/TLS/auth-present booleans, `PING=PONG`, and BullMQ `getWorkers()` plus `getJobCounts()` for `ai-stylist-queue` and `ai-suggestion-queue`. Do not print `REDIS_URL`, password, or worker job data.
3. With that same runtime environment, run the lock probe in two separate Node processes using one random diagnostic identity only. Hold the first lock for 18 seconds and assert ownership after the wait; the second process must receive 409 while it is held. Test conditional token release only on that diagnostic key, verify it leaves a replacement token intact, then remove only the key if its value still equals the diagnostic token. Do not enqueue jobs or call generation endpoints.

MongoDB backup verification must be done in Atlas: select the organization and project, open **Database → Backup**, select the `cluster0` cluster, then **Snapshots**. Confirm a recent snapshot has completed and its timestamp is earlier than any eventual metadata backfill. I could not verify that private backup state without Atlas control-plane access. The Atlas documentation describes the snapshot listing and its read-only access requirement: https://www.mongodb.com/docs/atlas/backup/cloud-backup/snapshot-management/.

The fresh production dry-run and rollback snapshot are `tmp/phase12_deployment_review/pose_backfill_dry_run_2026-12-25T08-55-41-759Z.json` and `tmp/phase12_deployment_review/pose_backfill_rollback_2026-12-25T08-55-41-759Z.json`. Prepared apply command (not run):

```powershell
node scripts/backfillPosesPhase12.js --prod --apply --snapshot tmp/phase12_deployment_review/pose_backfill_rollback_2026-12-25T08-55-41-759Z.json
```

After an explicit approval and a verified Atlas snapshot, apply using that command; then run `node scripts/backfillPosesPhase12.js --prod` and require `wouldUpdate: 0`. Rollback, if needed, uses `node scripts/backfillPosesPhase12.js --prod --rollback tmp/phase12_deployment_review/pose_backfill_rollback_2026-12-25T08-55-41-759Z.json`.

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
