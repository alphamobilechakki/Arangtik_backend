# AI Stylist App Integration

This is the contract for the mobile app's asynchronous try-on flow. The API creates a look first; image generation happens in a worker afterwards.

## Start a try-on

`POST /api/ai-stylist/generate` (Bearer token, JSON):

```json
{
  "topWearId": "<wardrobe item id>",
  "bottomWearId": "<wardrobe item id>",
  "jewelleryIds": [],
  "maxCombinations": 1
}
```

The response is HTTP **202 Accepted**, not the final image:

```json
{
  "success": true,
  "statusCode": 202,
  "message": "AI look generation started",
  "data": { "lookId": "<id>", "status": "PENDING" }
}
```

The app must keep `data.lookId` and wait for completion. Do not expect `generatedImageUrl` in the POST response.

## Receive the result

Preferred recovery path: poll `GET /api/ai-stylist/looks/:lookId` using the same Bearer token every few seconds until status is `COMPLETED` or `FAILED`. The response is an `ApiLook` in `data`, with `status`, `generatedImageUrl`, `errorMessage`, and populated `poseId` (pose name, image URL, wearer type, and category when one was selected).

For live updates, connect to Socket.IO with the same access token and listen on the authenticated user's room for `ai-stylist:status`:

```json
{ "lookId": "<id>", "status": "PROCESSING" }
{ "lookId": "<id>", "status": "COMPLETED", "generatedImageUrl": "https://..." }
{ "lookId": "<id>", "status": "FAILED", "errorMessage": "Generated result failed quality review: Generated image was rejected..." }
```

Use the GET endpoint after socket reconnects, on app resume, or if no final event arrives. Do not start a second generation while the first is `PENDING` or `PROCESSING`; the API rejects concurrent generation for a user with HTTP 409.

`GET /api/ai-stylist/looks?page=1&limit=20` returns saved looks for history. Use each look's `generatedImageUrl` only when its status is `COMPLETED`.

## Common integration failure

If a client treats the HTTP 202 start response as a finished response, it will never receive/display the later image. The image URL arrives asynchronously through the socket event or the look GET endpoint. A generated image can still be withheld if full-body, pose, face, or garment review rejects it. These output rejections return HTTP 422 and are not retried, so they do not spend credits on an automatic duplicate render. HTTP 503 is reserved for service/provider failures. The backend records the failing stage and logs Python response details; image-download failures after a successful render are tracked separately.

## Admin trace view

`GET /api/admin/ai-stylist/looks?page=1&limit=25&status=FAILED` (admin Bearer token) returns each try-on's wearer gender, selected garments, selected pose record and prompt, queue/Python job IDs, output URL, and failure stage. The admin page is `/admin/try-on-traces`. Older looks created before pose IDs were persisted show no recorded pose; their exact selected pose cannot be reconstructed retroactively.
