# AI Try-On Backend Contract and App Compatibility

This document describes the backend's AI try-on flow and the compatibility requirements for the already shipped app. The end-user mobile app must not be changed for this work. Only the backend and admin dashboard are in the current workspace; the shipped mobile client source was not available to verify its exact API contract.

> **Deployment status:** fallback pose records and image assets are saved in production. The pose-selector fallback change is local and not deployed; other backend fixes may also be local, so confirm deployment status before relying on them.

> **Compatibility gate:** `POST /api/ai-stylist/generate` is asynchronous and returns HTTP 202 with a `lookId`; it does not return the final image. Before routing the existing app through this endpoint, verify that this matches the deployed app's current behavior. If the shipped app expects an immediate image or a different field/status, add a backend adapter that preserves that existing contract. Do not ask for a mobile app release or silently replace its API flow.

## Result flow

```text
Select wardrobe items
       |
       v
POST /api/ai-stylist/generate
       |
       v
202 + lookId (PENDING) -- save lookId; show "Generating" state
       |
       v
Listen for Socket.IO status (optional) + poll GET /looks/:lookId
       |
       v
COMPLETED -> read generatedImageUrl -> display with contain/full-image scaling
FAILED -> read errorMessage/failureStage/failureDetail -> show retry action
```

This is the current asynchronous backend route contract. It does not by itself prove that the shipped app already uses this flow. Preserve the response shape expected by that app at its existing integration boundary.

## 1. Start one try-on

**Request**

`POST /api/ai-stylist/generate`

Headers: `Authorization: Bearer <user-token>`, `Content-Type: application/json`

```json
{
  "topWearId": "<wardrobe-item-id>",
  "bottomWearId": "<wardrobe-item-id>",
  "jewelleryIds": [],
  "eventId": "<optional-event-id>",
  "maxCombinations": 1,
  "photographyStyle": "auto",
  "posePreference": "auto",
  "quality": "auto",
  "customPrompt": "<optional prompt, at most 1000 characters>",
  "seed": 123
}
```

Send at least one of `topWearId` or `bottomWearId`. Omit unused optional fields. The backend currently generates one look per request; use `maxCombinations: 1`.

**Accepted response: HTTP 202**

```json
{
  "success": true,
  "statusCode": 202,
  "message": "AI look generation started",
  "data": {
    "lookId": "<look-id>",
    "status": "PENDING"
  }
}
```

For clients that already use this async route, the result is not in the start response. The backend must not switch an existing app integration to this route unless the deployed client's contract has been verified or a compatibility adapter preserves it.

## 2. Get the saved result and status

**Request**

`GET /api/ai-stylist/looks/<lookId>`

Headers: `Authorization: Bearer <same-user-token>`

The response is wrapped in the standard API envelope. The important fields in `data` are:

```json
{
  "success": true,
  "statusCode": 200,
  "message": "AI look fetched successfully",
  "data": {
    "_id": "<look-id>",
    "status": "COMPLETED",
    "generatedImageUrl": "https://<api-host>/uploads/ai-stylist/look_<id>_<time>.png",
    "errorMessage": "",
    "failureStage": "",
    "failureDetail": "",
    "styleNotes": "",
    "topWearId": { "_id": "<id>", "name": "White shirt", "category": "UPPER_WEAR" },
    "bottomWearId": null,
    "poseId": {
      "_id": "<pose-id>",
      "name": "Standing pose",
      "imageUrl": "https://<api-host>/uploads/poses/<image>.png",
      "targetGender": "MALE",
      "clothCategoryId": { "_id": "<category-id>", "name": "Shirt", "slug": "shirt" }
    }
  }
}
```

The backend also returns timestamps and other saved-look fields. `poseId` can still be `null` if neither a category pose nor a compatible Normal Outfit fallback is available. Older looks created before pose IDs were recorded may have no pose reference; their historical pose cannot be inferred reliably.

### Async backend completion behavior

1. A client already using the async route can call GET after receiving `202` and poll while status is `PENDING` or `PROCESSING`.
2. On reconnect, reconcile the existing look ID or history; do not generate a duplicate.
3. The backend owns status persistence and must make the final result retrievable even when a socket event is missed.

The history endpoint is `GET /api/ai-stylist/looks?page=1&limit=20`. Use it to recover look IDs if the app was closed before saving one locally.

## 3. Optional live updates with Socket.IO

Connect to the backend Socket.IO server (same API host, Socket.IO default path `/socket.io`) with the user's access token:

```js
const socket = io(API_HOST, { auth: { token: userAccessToken } });
socket.on('ai-stylist:status', (event) => {
  // event.lookId identifies the try-on to update
});
```

Events include:

```json
{ "lookId": "<look-id>", "status": "PROCESSING" }
{ "lookId": "<look-id>", "status": "COMPLETED", "generatedImageUrl": "https://..." }
{ "lookId": "<look-id>", "status": "FAILED", "errorMessage": "..." }
```

Socket events are a fast update path, not durable storage. Always GET the look after reconnecting and after a `FAILED` event; the GET response contains the persisted failure stage and detail.

## 4. Backend image requirements

Keep the existing image URL field and response shape the shipped app already consumes. Return the complete URL from the existing app-facing endpoint; do not require the app to construct a URL from the look ID or add another request solely to discover the image.

The generated file must retain the complete frame and a compatible portrait aspect ratio. If the current app viewer crops its image area, fix the backend output framing/padding or preserve the old image response path; do not require a mobile layout/rendering change. The mobile app source is not present here, so confirm its currently expected response field and viewer behavior from the shipped build or production traces before switching routes.

## 5. Pose selection and unknown-category fallback

Pose selection prefers an active pose attached to the selected canonical cloth category and compatible with the wearer's gender. If any selected garment is explicitly unmatched, or there is no eligible pose for the matched category, the backend selects an active pose from the canonical `Normal Outfit` category. Its fallback poses are `UNISEX`, so the existing gender filter accepts them for male and female wearers. Multiple poses rotate through the existing recent-pose avoidance logic.

This behavior changes no app request or response fields. The fallback pose records and images are already in production; the selector change must be deployed before production try-ons use them.

## 6. Failure and HTTP status handling

The start request and generation job are separate:

| Situation | Backend behavior / existing app outcome |
|---|---|
| `POST` returns `202` | Store `lookId`; show pending UI; observe that same look. |
| `POST` returns `400` | Show the validation message; let the user correct the selection. |
| `POST` returns `401` | Refresh/re-authenticate the user session. |
| `POST` returns `404` | A selected wardrobe item/event was not found; refresh the selection. |
| `POST` returns `409` | Preserve the existing conflict response; active generation is already in progress. |
| `POST` times out or the connection drops | The server may have accepted it. Fetch history and reconcile before offering another generation. |
| Look becomes `FAILED`, stage `output_quality_review` | Generated output did not pass face/garment/pose/full-body review. No image URL is published. Show the reason and let the user explicitly retry after changing inputs. |
| Look becomes `FAILED`, stage `python_generate` | The Python/Flux request failed. Show a recoverable error and keep the failed look in history. |
| Look becomes `FAILED`, stage `download_generated_image` | Python returned an image URL but the backend could not fetch/save that image. Show a recoverable error; do not assume the image is available to the app. |
| The HTTP request to GET a look fails temporarily | Keep the same look ID and retry the GET. Do not start another generation. |

For the asynchronous AI Stylist endpoint, a Python/Flux error normally appears as a persisted `FAILED` look after the initial `202`; the Python service's HTTP 503 is not the expected final response to the mobile `POST`. A direct HTTP 503 from the mobile API means the API request itself did not return normally; reconcile history before submitting again.

Quality rejections now use HTTP 422 between the backend and Python service and are not automatically re-rendered. Pose review must judge only body parts visible in both images; a floor-length gown hiding legs/feet is not itself a pose mismatch. True service/provider failures can still produce 503 and follow the queue's server-side retry policy. Keep this internal worker behavior behind the app-facing contract; do not require a new client status handler or field name.

## 7. Credits and retries

The backend charges one try-on action when it accepts and queues the job. It refunds if queue insertion itself fails. A later generation failure is saved as `FAILED`; the current worker does not automatically refund that accepted try-on. Preserve the existing credit/result contract; do not require a client-side change to avoid server-side duplicate generations. Do not promise a refund unless a refund policy/API is implemented.

### OpenAI tokens and Flux credits are separate

One try-on can incur both provider costs:

- **FLUX credits** pay for the generated image. A render that is later rejected by quality review can still consume those credits because generation already happened.
- **OpenAI tokens** pay for image/text analysis and review. Calls can include avatar/garment analysis, face matching, and garment/pose/frame review. Image inputs count toward the OpenAI request usage too.
- **Saved admin pose prompt:** when supplied, the Python service skips its repeat pose-observation and pose-planning calls. It still checks the generated result against the saved pose and performs garment/face QA.

The Python service records OpenAI input/output token usage by stage in `tryon_prompts` when its Mongo prompt logger is available; Flux rows record provider credits. New try-on usage rows are linked to the corresponding `AiLook` through an internal look key, without changing any mobile API fields. Use those rows for an exact per-look token count after deployment. Dollar cost is an estimate based on the configured model/rate table, so reconcile it against the provider billing page. A historical failed `AiLook` alone does not contain its exact OpenAI token total.

## 8. Admin diagnostics

The admin page is `/admin/try-on-traces`. Its API is `GET /api/admin/ai-stylist/looks?page=1&limit=25&status=FAILED` (admin Bearer token). It shows wearer gender, garments, selected pose, job IDs, output URL, failure stage, and failure detail. Use it to identify wrong pose assignment, cropped output, provider failures, or image-download problems. New tracking is available after these backend changes are deployed.

## Backend-only compatibility checklist

- [ ] Do not edit or require a release of the shipped mobile app.
- [ ] Capture and preserve the exact live request, response, status-code, and image URL contract before changing its backend route.
- [ ] Keep existing field names, types, casing, null behavior, status codes, and socket event payloads stable; only add optional fields.
- [ ] If backend processing becomes asynchronous, adapt it behind the existing app-facing contract or verify that the shipped app already supports the async response.
- [ ] Persist job state and make the final image available through the existing app-facing path.
- [ ] Ensure provider/quality failures do not masquerade as success or trigger client-required contract changes.
- [ ] Verify old-client compatibility before deployment; document any contract that could not be verified.
