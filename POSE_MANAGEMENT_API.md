# Admin Cloth Categories and Pose Management

This design preserves the existing wardrobe `category` field as the broad role used by try-on. Admin-defined garment types live in the separate MongoDB `cloth_categories` collection and are referenced by wardrobe items through `clothCategoryId`. Pose records reference the same category. Python still handles image processing; Node matches the recognized garment name/subcategory against Admin-maintained aliases.

The wardrobe image remains in the backend's existing `uploads/` storage. MongoDB stores its URL and garment metadata. No new mobile upload field is required.

## Admin cloth-category API

Base path: `/api/admin/cloth-categories`. All routes require the existing admin Bearer token or configured admin service key.

| Method | Path | Request | Behavior |
| --- | --- | --- | --- |
| `GET` | `/api/admin/cloth-categories` | Optional `includeInactive=true` | Lists Admin categories. |
| `POST` | `/api/admin/cloth-categories` | JSON: `name`, optional `slug`, `aliases[]`, required `tryOnRole`, optional `description`, `sortOrder` | Creates a canonical category. Slug and alias conflicts return `409`. |
| `PATCH` | `/api/admin/cloth-categories/:id` | Any editable fields above, or `isActive` | Updates category metadata without changing the collection contract. |
| `DELETE` | `/api/admin/cloth-categories/:id` | None | Soft-deactivates the category. Existing garment references remain. |
| `GET` | `/api/admin/cloth-categories/unmatched-items` | Optional `page`, `limit` | Shows newly analyzed garments whose AI labels did not match an active Admin category. |
| `PATCH` | `/api/admin/cloth-categories/items/:itemId/category` | JSON: `{ "clothCategoryId": "…" }` | Admin manually assigns an unmatched garment. |

`tryOnRole` must be one of the existing broad roles: `UPPER_WEAR`, `LOWER_WEAR`, `ONE_PIECE`, `OUTERWEAR`, `FULL_BODY`. The value is saved to the existing wardrobe `category` field so existing wardrobe and try-on checks continue using their established contract. The Admin category reference is stored separately in `clothCategoryId` and populated as `{ _id, name, slug, tryOnRole }` in wardrobe item list/detail responses.

Category aliases are normalized case-insensitively. Matching compares AI labels, subcategory, and garment name to the active category name and aliases; the most specific matching alias wins. An unmatched garment is saved with its existing broad role and an `attributes.clothCategoryMatchStatus` of `UNMATCHED`, then appears in the Admin review list. Assignment stores the category reference and its configured try-on role.

## Pose management API

Base path: `/api/admin/poses`; admin authentication is required.

| Method | Path | Request | Behavior |
| --- | --- | --- | --- |
| `GET` | `/api/admin/poses?clothCategoryId=…` | Optional category ID filter | Lists active poses; `ALL` returns all categories. |
| `POST` | `/api/admin/poses` | `multipart/form-data`: `image` (JPG/PNG/WEBP, max 10 MB), `name`, `clothCategoryId`, `targetGender` (`MALE`, `FEMALE`, `UNISEX`) | Calls Python once to analyze this new image, then stores its URL, prompt, category, and intended wearer. |
| `PATCH` | `/api/admin/poses/:id` | JSON: `name`, `clothCategoryId`, `targetGender`, `prompt`, or `isActive` | Updates saved pose metadata without repeating prompt analysis. |
| `DELETE` | `/api/admin/poses/:id` | None | Soft-deactivates the pose. |

Old pose documents using the legacy static `category` field remain readable as a fallback. New poses use `clothCategoryId`. The wearer field is `MALE`, `FEMALE`, or `UNISEX`; for old pose records without that field, a `Men…`/`Women…` name prefix is honored before treating an unmarked pose as unisex.

## App generation flow

The mobile app keeps calling the existing authenticated `POST /api/ai-stylist/generate` with `topWearId` and/or `bottomWearId`; no new request field is needed. The backend reads the selected wardrobe items' existing broad `category` for current role validation, and their `clothCategoryId` for pose lookup. It also filters poses against the account's `gender` (`MALE`/`FEMALE`), allowing only matching or `UNISEX` poses. Legacy pose names beginning with `Men` or `Women` are used to infer their intended wearer. If a look contains multiple selected garment categories, it chooses an active pose linked to one of those categories. If any selected item has an explicitly unmatched category, it does not fall back to a broad legacy pose. Broad legacy pose selection remains available when no canonical category could be resolved, preserving support for older wardrobe records.

The item APIs now include the populated `clothCategoryId` object additively. Existing `category` values and response fields remain. A mobile UI update is only needed if it should display/filter by Admin-defined cloth-category names.

The backend saves the selected pose reference ID on the `AiLook` record and returns its populated name, image, and wearer type on the saved-look APIs. It sends the selected pose image using Python's existing `pose` multipart field and sends the saved prompt using the optional `pose_prompt` field. Python requires `X-Pose-Management-Key` for this internal saved-pose path and skips repeated pose prompt analysis. Other try-on AI analysis and output quality checks remain unchanged.

## Python service endpoint

`POST /api/admin/poses/analyze` accepts multipart `image` and a dynamic Admin category `category`, and returns `{ success, prompt, model }`. It is called when a new pose is added and requires `X-Pose-Management-Key` to match `POSE_MANAGEMENT_API_KEY`. This is the one-time pose-image prompt analysis call.

## Deployment configuration

Set the same long random `POSE_MANAGEMENT_API_KEY` in the Node backend and Python service environments. Keep it server-side; do not put it in frontend configuration. Python also needs its existing `OPENAI_API_KEY` to analyze newly uploaded poses, and Node needs `PYTHON_TRYON_URL` to point at the Python service. Restart both services after configuring.
