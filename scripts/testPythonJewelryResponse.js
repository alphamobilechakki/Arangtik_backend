const fs = require('fs');
const path = require('path');
const {
  PYTHON_SERVICE_URL,
  PYTHON_JEWELRY_API_URL,
  PYTHON_JEWELRY_TIMEOUT_MS,
} = require('../src/config/env.config');

const imagePath = process.argv[2];

if (!imagePath) {
  console.error('Usage: node scripts/testPythonJewelryResponse.js <image-path>');
  process.exit(1);
}

if (!fs.existsSync(imagePath)) {
  console.error(`Image file not found: ${imagePath}`);
  process.exit(1);
}

const rawBase = (PYTHON_SERVICE_URL || 'https://bg.arangtik.com')
  .replace(/\/+$/, '')
  .replace(/\/api\/(background-removal|generate-cloth|generate-jewelry)$/i, '');
const endpoint = (PYTHON_JEWELRY_API_URL || `${rawBase}/api/generate-jewelry`).replace(/\/+$/, '');
const configuredTimeout = Number.parseInt(PYTHON_JEWELRY_TIMEOUT_MS, 10);
const timeoutMs = Number.isInteger(configuredTimeout) && configuredTimeout >= 60000
  ? configuredTimeout
  : 900000;

const mimeTypeByExtension = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

const run = async () => {
  const resolvedPath = path.resolve(imagePath);
  const filename = path.basename(resolvedPath);
  const extension = path.extname(filename).toLowerCase();
  const mimeType = mimeTypeByExtension[extension] || 'application/octet-stream';
  const formData = new FormData();

  formData.append('file', new Blob([fs.readFileSync(resolvedPath)], { type: mimeType }), filename);
  formData.append('upload_mode', 'source_angles');
  formData.append('generation_mode', 'seedream');
  formData.append('jewelry_type', 'auto');
  formData.append('response_format', 'json');
  formData.append('include_base64', 'false');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: formData,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }

  const responseText = await response.text();
  let body;
  try {
    body = JSON.parse(responseText);
  } catch (_) {
    console.error(JSON.stringify({
      endpoint,
      httpStatus: response.status,
      contentType: response.headers.get('content-type'),
      response: responseText.slice(0, 2000),
    }, null, 2));
    process.exitCode = 1;
    return;
  }

  const outputs = body.garments || body.items || body.images || body.results || [];
  const items = Array.isArray(outputs) ? outputs : [];
  const summary = {
    endpoint,
    inputFile: filename,
    httpStatus: response.status,
    contentType: response.headers.get('content-type'),
    success: body.success,
    status: body.status,
    jobId: body.job_id || body.jobId || null,
    totalGarments: body.total_garments ?? body.totalGarments ?? items.length,
    garmentsArrayLength: items.length,
    outputs: items.map((item, index) => ({
      index,
      category: item.category || null,
      recognizedLabel: item.recognized_label || null,
      url: item.output_png_url || item.url || null,
      hasBase64: Boolean(item.output_png_base64 || item.base64),
    })),
    error: body.detail || body.message || null,
  };

  console.log(JSON.stringify(summary, null, 2));
  if (!response.ok || body.success === false || !items.length) process.exitCode = 1;
};

run().catch((error) => {
  const isTimeout = error.name === 'AbortError';
  console.error(JSON.stringify({
    endpoint,
    error: isTimeout ? `Request timed out after ${timeoutMs / 1000} seconds.` : error.message,
  }, null, 2));
  process.exitCode = 1;
});
