# Python Jewelry API — Response Fix Guide (For Python Team)

## Problem
The Python service generates the jewellery studio image on the server, but the Node.js backend (`callPythonJewelryService` in `jewelleryAnalysis.service.js`) does not receive a usable image from the response and falls back to the **original uploaded photo** (`isFallback: true`).

**Goal:** Fix the Python `POST /api/generate-jewelry` response so **no changes are needed in the Node.js backend or mobile app**.

---

## What Node.js Sends to Python
`POST {PYTHON_SERVICE_URL}/api/generate-jewelry` (`multipart/form-data`, `Accept: application/json`)

| Field | Value sent by Node.js |
| :--- | :--- |
| `file` / `files` | Uploaded image(s) |
| `upload_mode` | `"source_angles"` (or `"same_product_views"`) |
| `generation_mode` | `"seedream"` (or `"cutout"`) |
| `jewelry_type` | `"auto"` |
| `response_format` | `"json"` |
| `include_base64` | `"false"` *(default)* |

---

## Exact JSON Contract Node.js Expects

Node.js looks for items in **`garments`**, **`items`**, **`images`**, or **`results`** (or the root JSON object if single item).  
Inside each item, Node.js **only** reads:
- **URL fields:** `output_png_url` | `url` | `imageUrl` | `output_url`
- **Base64 fields:** `output_png_base64` | `image` | `imageBase64`

### Required Response Format (`200 OK`, `Content-Type: application/json`)
```json
{
  "status": "success",
  "success": true,
  "garments": [
    {
      "garment_id": "item_0",
      "title": "Gold Kundan Necklace",
      "category": "necklace",
      "output_png_url": "https://bg.arangtik.com/outputs/jewellery_123.png",
      "resolution": "2048x2048"
    }
  ]
}
```
*(Or use `items` instead of `garments`, and/or include `output_png_base64` as `"data:image/png;base64,..."`.)*

---

## Common Reasons the Image Fails to Return (Check These on Python Side)

1. **Wrong JSON Key Names:**
   - Keys like `data`, `jewelry`, `generated_image`, `result_url`, `output_path`, or `file_path` are **ignored** by Node.js.
   - **Fix:** Return items under `garments` (or `items`) and put the image in `output_png_url` (or `output_png_base64`).

2. **Returning a Local File Path Instead of an HTTP URL:**
   - Since Node.js sends `include_base64=false`, it tries to `GET` the URL in `output_png_url`.
   - If Python returns `/workspace/outputs/abc.png` or `C:\...\abc.png` without serving that route over HTTP, `fetch()` gets `404` and the app never gets the generated image.
   - **Fix:** Either serve the output directory over HTTP (so `https://bg.arangtik.com/<path>` returns `200 OK` image bytes) **OR** always include `output_png_base64` in the JSON response.

3. **`localhost` / `127.0.0.1` URLs Behind Reverse Proxy:**
   - Node.js rewrites `http://127.0.0.1:<port>/...` or `http://localhost:<port>/...` to `https://bg.arangtik.com/...` (without the port).
   - **Fix:** Make sure `https://bg.arangtik.com/<your-output-path>` is routed in Nginx/proxy to the Python static file handler, or return a public HTTPS URL / `output_png_base64`.

4. **Response Status / Content-Type:**
   - Must return HTTP `200` with `Content-Type: application/json` (or `image/png` if returning raw image bytes directly).
