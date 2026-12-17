const crypto = require('crypto');
const { GoogleAuth, OAuth2Client } = require('google-auth-library');
const {
  GOOGLE_PLAY_PACKAGE_NAME,
  GOOGLE_PLAY_SERVICE_ACCOUNT_BASE64,
  GOOGLE_PLAY_RTDN_AUDIENCE,
  GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL,
} = require('../../../../config/env.config');
const ApiError = require('../../../../utils/apiError');

const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const ANDROID_PUBLISHER_BASE_URL = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
let googleAuthPromise;

const getPackageName = () => {
  if (!GOOGLE_PLAY_PACKAGE_NAME) throw new ApiError(503, 'Google Play package name is not configured');
  return GOOGLE_PLAY_PACKAGE_NAME;
};

const getGoogleAuth = () => {
  if (!GOOGLE_PLAY_SERVICE_ACCOUNT_BASE64) {
    throw new ApiError(503, 'Google Play service account is not configured');
  }
  if (!googleAuthPromise) {
    try {
      const credentials = JSON.parse(Buffer.from(GOOGLE_PLAY_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8'));
      googleAuthPromise = Promise.resolve(new GoogleAuth({ credentials, scopes: [ANDROID_PUBLISHER_SCOPE] }));
    } catch (error) {
      googleAuthPromise = null;
      throw new ApiError(503, 'Google Play service account configuration is invalid');
    }
  }
  return googleAuthPromise;
};

const publisherRequest = async (resourcePath, method = 'GET', data = undefined) => {
  const auth = await getGoogleAuth();
  const client = await auth.getClient();
  try {
    const response = await client.request({
      url: `${ANDROID_PUBLISHER_BASE_URL}${resourcePath}`,
      method,
      ...(data === undefined ? {} : { data }),
    });
    return response.data;
  } catch (error) {
    const status = error.response?.status;
    if (status === 404 || status === 400) throw new ApiError(400, 'Google Play could not verify this purchase');
    if (status === 401 || status === 403) throw new ApiError(503, 'Google Play API access is not authorized');
    throw new ApiError(502, 'Google Play purchase verification is temporarily unavailable');
  }
};

const getSubscription = (purchaseToken) => publisherRequest(
  `/applications/${encodeURIComponent(getPackageName())}/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`
);

const getProduct = (productId, purchaseToken) => publisherRequest(
  `/applications/${encodeURIComponent(getPackageName())}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`
);

const acknowledgeSubscription = (subscriptionId, purchaseToken) => publisherRequest(
  `/applications/${encodeURIComponent(getPackageName())}/purchases/subscriptions/${encodeURIComponent(subscriptionId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`,
  'POST',
  {}
);

const consumeProduct = (productId, purchaseToken) => publisherRequest(
  `/applications/${encodeURIComponent(getPackageName())}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:consume`,
  'POST',
  {}
);

const externalTransactionRequest = async (resourcePath, method = 'GET', data = undefined) => {
  const auth = await getGoogleAuth();
  const client = await auth.getClient();
  try {
    const response = await client.request({
      url: `${ANDROID_PUBLISHER_BASE_URL}${resourcePath}`,
      method,
      ...(data === undefined ? {} : { data }),
    });
    return response.data;
  } catch (error) {
    const status = error.response?.status;
    if (status === 401 || status === 403) throw new ApiError(503, 'Google Play external transaction API access is not authorized');
    const apiError = new ApiError(status === 409 ? 409 : 502, 'Google Play external transaction reporting failed');
    apiError.googleStatus = status;
    throw apiError;
  }
};

const createExternalTransaction = (externalTransactionId, body) => externalTransactionRequest(
  `/applications/${encodeURIComponent(getPackageName())}/externalTransactions?externalTransactionId=${encodeURIComponent(externalTransactionId)}`,
  'POST',
  body
);

const getExternalTransaction = (externalTransactionId) => externalTransactionRequest(
  `/applications/${encodeURIComponent(getPackageName())}/externalTransactions/${encodeURIComponent(externalTransactionId)}`
);

const hashPurchaseToken = (purchaseToken) => crypto.createHash('sha256').update(purchaseToken).digest('hex');

const verifyRtdnPushAuthorization = async (authorizationHeader) => {
  if (!GOOGLE_PLAY_RTDN_AUDIENCE || !GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL) {
    throw new ApiError(503, 'Google Play RTDN authentication is not configured');
  }
  const match = /^Bearer\s+(.+)$/i.exec(String(authorizationHeader || ''));
  if (!match) throw new ApiError(401, 'Google Pub/Sub authorization token is required');
  try {
    const verifier = new OAuth2Client();
    const ticket = await verifier.verifyIdToken({ idToken: match[1], audience: GOOGLE_PLAY_RTDN_AUDIENCE });
    const payload = ticket.getPayload();
    if (
      payload?.email !== GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL ||
      payload?.email_verified !== true
    ) {
      throw new ApiError(401, 'Google Pub/Sub service account is not authorized');
    }
    return payload;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(401, 'Google Pub/Sub authorization token is invalid');
  }
};

const decodeRtdnMessage = (body) => {
  const encoded = body?.message?.data;
  if (typeof encoded !== 'string' || !encoded) throw new ApiError(400, 'Google RTDN message data is missing');
  try {
    return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch (error) {
    throw new ApiError(400, 'Google RTDN message data is invalid');
  }
};

module.exports = {
  acknowledgeSubscription,
  consumeProduct,
  createExternalTransaction,
  decodeRtdnMessage,
  getPackageName,
  getProduct,
  getExternalTransaction,
  getSubscription,
  hashPurchaseToken,
  verifyRtdnPushAuthorization,
};
