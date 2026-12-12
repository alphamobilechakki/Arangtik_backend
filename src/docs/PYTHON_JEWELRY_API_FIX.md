# Python Jewelry API — Confirmed Root Cause & Fix Guide

## Confirmed Error (From Production Logs)
`POST https://bg.arangtik.com/api/generate-jewelry` is returning **HTTP `502`**:

```json
{
  "detail": "Seedream job gen_ysXNmCHrPKczVn8hdXjxJBqK could not be verified for the original jewelry and its assigned stand. The original visible jewelry pattern could not be verified."
}
```

### What This Means
- **Not a Node.js or Mobile App bug:** The image is generated on Flux1/Seedream, then Python's post-generation verification (`studio_pipeline.py`) rejects it (`The original visible jewelry pattern could not be verified`) and returns **HTTP `502`**.
- When Node.js receives `502` in [`callPythonJewelryService`](file:///d:/My%20Codes/Arangtik/Backend/src/modules/jewellery/analysis/jewelleryAnalysis.service.js#L387-L407), it logs `"Python service unreachable ... Fallback to original image."` and saves the **original uploaded photo** instead of a generated image.

---

## What Needs to Be Fixed on the Python Side
1. **Fix / Relax Pattern & Stand Verification (`studio_pipeline.py`):**
   - Adjust the verification threshold or prompt/check so valid Flux1/Seedream jewellery renders are not falsely rejected with `502`.
2. **Add a Graceful Fallback Instead of `502`:**
   - If Seedream verification fails, fall back to `cutout` (clean background-removed PNG) or return the best candidate image with `200 OK` instead of failing the entire request with `502`.
3. **Ensure `200 OK` Response Contains Image Data:**
   - Return `garments[]` (or `items[]`) with `output_png_url` (publicly reachable via `GET`) and/or `output_png_base64` (`"data:image/png;base64,..."`).

