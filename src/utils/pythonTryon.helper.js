const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
const { formatUploadUrl } = require('./url.util');
const env = require('../config/env.config');
const { POSE_MANAGEMENT_API_KEY } = env;

/**
 * Build trusted server-to-server authentication and owner isolation headers for Python AI endpoints.
 * Reads TRYON_INTERNAL_API_KEY from env/process and never trusts unverified client owner headers.
 */
const buildPythonInternalHeaders = (extraHeaders = {}, { ownerId = '' } = {}) => {
  const headers = { ...(extraHeaders || {}) };
  const internalKey = (
    process.env.TRYON_INTERNAL_API_KEY !== undefined
      ? process.env.TRYON_INTERNAL_API_KEY
      : (env.TRYON_INTERNAL_API_KEY || '')
  ).trim();
  if (internalKey) {
    headers['X-Internal-Api-Key'] = internalKey;
  }
  const cleanOwner = String(ownerId || '').trim();
  if (cleanOwner && cleanOwner.toLowerCase() !== 'public') {
    headers['X-Owner-Id'] = cleanOwner.slice(0, 128);
  }
  return headers;
};

const PYTHON_TRYON_TIMEOUT_MS = parseInt(process.env.PYTHON_TRYON_TIMEOUT_MS, 10) || 300_000;

const getPythonTryonUrl = () => {
  const url = (process.env.PYTHON_TRYON_URL || '').replace(/\/+$/, '');
  if (!url) {
    throw new Error('PYTHON_TRYON_URL is not configured');
  }
  return url;
};

/**
 * Resolve an upload URL to local disk path if available, otherwise fetch via HTTP
 */
const appendImageToForm = async (form, fieldName, imageUrl, fallbackName) => {
  const uploadsMarker = '/uploads/';
  const idx = imageUrl.indexOf(uploadsMarker);

  let fetchUrl = imageUrl;
  if (idx !== -1) {
    const relativeUploadPath = imageUrl.slice(idx + 1); // "uploads/..."
    const localPath = path.resolve(process.cwd(), relativeUploadPath);
    if (fs.existsSync(localPath)) {
      form.append(fieldName, fs.createReadStream(localPath), {
        filename: path.basename(localPath),
      });
      return;
    }
    if (fetchUrl.startsWith('http://localhost:') || fetchUrl.startsWith('http://127.0.0.1:')) {
      const deployedBase = (env.BASE_URL || 'https://api.arangtik.com').replace(/\/+$/, '');
      fetchUrl = `${deployedBase}/${relativeUploadPath}`;
    }
  }

  const response = await axios.get(fetchUrl, {
    responseType: 'arraybuffer',
    timeout: 30_000,
  });

  form.append(fieldName, Buffer.from(response.data), {
    filename: fallbackName,
    contentType: response.headers['content-type'] || 'image/jpeg',
  });
};

/**
 * Call Python /api/virtual-tryon with avatar + garments and persist the generated image locally
 */
const runPythonVirtualTryon = async ({
  avatarUrl,
  garmentUrls,
  occasion = 'smart_casual',
  maxCombinations = 2,
  photographyStyle = 'auto',
  posePreference = 'auto',
  quality = 'auto',
  customPrompt = '',
  poseUrl = '',
  posePrompt = '',
  idempotencyKey = '',
  ownerId = '',
  seed,
  outputSubDir = 'ai-stylist',
  outputFilenamePrefix = 'look',
  onProgress,
}) => {
  const pythonTryonUrl = getPythonTryonUrl();
  const form = new FormData();

  await appendImageToForm(form, 'avatar', avatarUrl, 'avatar.jpg');
  if (poseUrl && posePrompt) {
    await appendImageToForm(form, 'pose', poseUrl, 'saved_pose.jpg');
    form.append('pose_prompt', String(posePrompt));
  }

  for (let i = 0; i < garmentUrls.length; i += 1) {
    await appendImageToForm(form, 'garments', garmentUrls[i], `garment_${i}.jpg`);
  }

  form.append('occasion', occasion || 'smart_casual');
  form.append('max_combinations', String(maxCombinations || 2));
  form.append('photography_style', photographyStyle || 'auto');
  form.append('pose_preference', posePreference || 'auto');
  form.append('quality', quality || 'auto');
  form.append('include_base64', 'false');
  if (customPrompt) form.append('custom_prompt', String(customPrompt));
  if (seed !== undefined && seed !== null && seed !== '') form.append('seed', String(seed));

  if (typeof onProgress === 'function') {
    await onProgress(35);
  }

  let tryonResponse;
  try {
    const requestHeaders = buildPythonInternalHeaders(
      {
        ...form.getHeaders(),
        ...(idempotencyKey ? { 'Idempotency-Key': String(idempotencyKey) } : {}),
        ...(poseUrl && posePrompt && POSE_MANAGEMENT_API_KEY
          ? { 'x-pose-management-key': POSE_MANAGEMENT_API_KEY }
          : {}),
      },
      { ownerId },
    );
    tryonResponse = await axios.post(`${pythonTryonUrl}/api/virtual-tryon`, form, {
      headers: requestHeaders,
      timeout: PYTHON_TRYON_TIMEOUT_MS,
    });
  } catch (error) {
    const status = error.response?.status;
    const detail = error.response?.data?.detail || error.response?.data?.message || error.message;
    console.error('[AI Stylist] Python try-on request failed', {
      status: status || null,
      detail: String(detail || 'Unknown error').slice(0, 500),
      code: error.code || null,
    });
    const failure = new Error(status === 422
      ? `Generated result failed quality review: ${String(detail || 'Output rejected').slice(0, 300)}`
      : status === 503
        ? 'Try-on service temporarily unavailable (HTTP 503). Please retry.'
        : `Python try-on request failed${status ? ` (HTTP ${status})` : ''}. Please retry.`);
    failure.statusCode = status || null;
    failure.stage = status === 422 ? 'output_quality_review' : 'python_generate';
    failure.noRetry = status === 422;
    failure.failureDetail = String(detail || 'Unknown Python try-on error').slice(0, 1000);
    throw failure;
  }

  const data = tryonResponse.data;
  if (!data?.success || !data?.image_url) {
    throw new Error(data?.message || 'Python Virtual Try-On returned no image_url');
  }

  if (typeof onProgress === 'function') {
    await onProgress(75);
  }

  const pythonImageUrl = data.image_url.startsWith('http')
    ? data.image_url
    : `${pythonTryonUrl}${data.image_url.startsWith('/') ? '' : '/'}${data.image_url}`;

  let imgRes;
  try {
    imgRes = await axios.get(pythonImageUrl, {
      responseType: 'arraybuffer',
      timeout: 60_000,
    });
  } catch (error) {
    const status = error.response?.status;
    console.error('[AI Stylist] Generated image download failed after Python returned an image URL', {
      status: status || null,
      imagePath: data.image_url,
      detail: String(error.response?.data?.detail || error.message || 'Unknown error').slice(0, 500),
      code: error.code || null,
    });
    const failure = new Error(`Python generated the image, but the result could not be downloaded${status ? ` (HTTP ${status})` : ''}.`);
    failure.statusCode = status || null;
    failure.stage = 'download_generated_image';
    failure.failureDetail = String(error.response?.data?.detail || error.message || 'Unknown image download error').slice(0, 1000);
    throw failure;
  }

  const outDir = path.resolve(process.cwd(), 'uploads', outputSubDir);
  fs.mkdirSync(outDir, { recursive: true });

  const filename = `${outputFilenamePrefix}_${Date.now()}.png`;
  fs.writeFileSync(path.join(outDir, filename), Buffer.from(imgRes.data));

  return {
    savedUrl: formatUploadUrl(`/uploads/${outputSubDir}/${filename}`),
    pythonJobId: data.job_id || '',
    styleNotes: data.combinations?.[0]?.style_reason || '',
  };
};

module.exports = {
  PYTHON_TRYON_TIMEOUT_MS,
  appendImageToForm,
  buildPythonInternalHeaders,
  runPythonVirtualTryon,
};
