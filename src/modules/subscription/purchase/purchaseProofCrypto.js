const crypto = require('crypto');
const { PURCHASE_PROOF_ENCRYPTION_KEY } = require('../../../config/env.config');
const ApiError = require('../../../utils/apiError');

const getKey = () => {
  if (!PURCHASE_PROOF_ENCRYPTION_KEY) throw new ApiError(503, 'Purchase proof encryption is not configured');
  const key = /^[a-f0-9]{64}$/i.test(PURCHASE_PROOF_ENCRYPTION_KEY)
    ? Buffer.from(PURCHASE_PROOF_ENCRYPTION_KEY, 'hex')
    : Buffer.from(PURCHASE_PROOF_ENCRYPTION_KEY, 'base64');
  if (key.length !== 32) throw new ApiError(503, 'Purchase proof encryption key must encode exactly 32 bytes');
  return key;
};

const encryptPurchaseProof = (value) => {
  if (typeof value !== 'string' || !value) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ciphertext.toString('base64')}`;
};

const decryptPurchaseProof = (payload) => {
  if (typeof payload !== 'string') throw new ApiError(409, 'Purchase proof is unavailable for reconciliation');
  const [version, ivBase64, tagBase64, ciphertextBase64] = payload.split(':');
  if (version !== 'v1' || !ivBase64 || !tagBase64 || !ciphertextBase64) {
    throw new ApiError(500, 'Stored purchase proof has an unsupported format');
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(ivBase64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagBase64, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextBase64, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(500, 'Stored purchase proof could not be decrypted');
  }
};

module.exports = { decryptPurchaseProof, encryptPurchaseProof };
