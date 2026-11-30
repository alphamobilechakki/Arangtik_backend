/**
 * FCM HTTP v1 Payload Sanitizer
 * 1. Converts all `data` values to strings (FCM HTTP v1 strictly rejects non-string values).
 * 2. Enforces the 4096-byte (4KB) FCM data payload limit to prevent HTTP 400 errors.
 */

const MAX_DATA_PAYLOAD_BYTES = 3800; // Leave safe margin under FCM's 4096-byte hard limit

/**
 * Convert an arbitrary object into an FCM-compliant string-only dictionary.
 */
function stringifyDataMap(data = {}) {
  const sanitized = {};
  if (!data || typeof data !== 'object') {
    return sanitized;
  }

  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value === 'object') {
      sanitized[key] = JSON.stringify(value);
    } else {
      sanitized[key] = String(value);
    }
  }

  return sanitized;
}

/**
 * Ensure total serialized byte size of data payload stays under FCM limits.
 */
function enforcePayloadSizeLimit(stringMap = {}) {
  const byteSize = Buffer.byteLength(JSON.stringify(stringMap), 'utf8');
  if (byteSize <= MAX_DATA_PAYLOAD_BYTES) {
    return stringMap;
  }

  console.warn(
    `[PayloadSanitizer]: FCM data payload (${byteSize} bytes) exceeds ${MAX_DATA_PAYLOAD_BYTES} bytes. Trimming large fields.`
  );

  const trimmed = { ...stringMap };
  // Preserve critical routing keys; truncate largest non-essential fields first
  const protectedKeys = new Set([
    'notificationId',
    'eventKey',
    'category',
    'deepLink',
    'clickAction',
    'type',
  ]);

  const entriesBySize = Object.entries(trimmed)
    .filter(([k]) => !protectedKeys.has(k))
    .sort((a, b) => Buffer.byteLength(b[1], 'utf8') - Buffer.byteLength(a[1], 'utf8'));

  for (const [key, val] of entriesBySize) {
    if (Buffer.byteLength(JSON.stringify(trimmed), 'utf8') <= MAX_DATA_PAYLOAD_BYTES) {
      break;
    }
    if (val.length > 120) {
      trimmed[key] = `${val.slice(0, 117)}...`;
    } else {
      delete trimmed[key];
    }
  }

  return trimmed;
}

/**
 * Build and sanitize final FCM data payload.
 */
function sanitizeFcmDataPayload(data = {}) {
  const stringMap = stringifyDataMap(data);
  return enforcePayloadSizeLimit(stringMap);
}

module.exports = {
  stringifyDataMap,
  enforcePayloadSizeLimit,
  sanitizeFcmDataPayload,
  MAX_DATA_PAYLOAD_BYTES,
};
