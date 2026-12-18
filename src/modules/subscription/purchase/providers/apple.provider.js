const fs = require('fs');
const path = require('path');
const {
  AppStoreServerAPIClient,
  Environment,
  SignedDataVerifier,
} = require('@apple/app-store-server-library');
const {
  APPLE_APP_ID,
  APPLE_BUNDLE_ID,
  APPLE_IAP_KEY_ID,
  APPLE_IAP_ISSUER_ID,
  APPLE_IAP_PRIVATE_KEY,
} = require('../../../../config/env.config');
const ApiError = require('../../../../utils/apiError');

const rootDirectory = path.join(__dirname, '..', 'certificates');
const appleRootCertificates = [
  fs.readFileSync(path.join(rootDirectory, 'AppleIncRootCertificate.cer')),
  fs.readFileSync(path.join(rootDirectory, 'AppleRootCA-G2.cer')),
  fs.readFileSync(path.join(rootDirectory, 'AppleRootCA-G3.cer')),
];

const readUnverifiedEnvironment = (signedData) => {
  if (typeof signedData !== 'string') throw new ApiError(400, 'Apple signed data is required');
  const segments = signedData.split('.');
  if (segments.length !== 3) throw new ApiError(400, 'Invalid Apple signed data format');
  try {
    const payload = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
    const externalPurchaseId = payload.externalPurchaseToken?.externalPurchaseId;
    const environment = payload.environment || payload.data?.environment || payload.summary?.environment ||
      (externalPurchaseId ? (externalPurchaseId.startsWith('SANDBOX') ? Environment.SANDBOX : Environment.PRODUCTION) : null);
    if (environment === Environment.SANDBOX) return Environment.SANDBOX;
    if (environment === Environment.PRODUCTION) return Environment.PRODUCTION;
  } catch (error) {
    throw new ApiError(400, 'Invalid Apple signed data payload');
  }
  throw new ApiError(400, 'Unsupported Apple transaction environment');
};

const getVerifier = (environment) => {
  if (!APPLE_BUNDLE_ID) throw new ApiError(503, 'Apple purchase verification is not configured');
  if (environment === Environment.PRODUCTION && !APPLE_APP_ID) {
    throw new ApiError(503, 'Apple production app ID is not configured');
  }
  return new SignedDataVerifier(
    appleRootCertificates,
    true,
    environment,
    APPLE_BUNDLE_ID,
    environment === Environment.PRODUCTION ? APPLE_APP_ID : undefined
  );
};

const getApiClient = (environment) => {
  if (!APPLE_IAP_KEY_ID || !APPLE_IAP_ISSUER_ID || !APPLE_IAP_PRIVATE_KEY || !APPLE_BUNDLE_ID) {
    return null;
  }
  return new AppStoreServerAPIClient(
    APPLE_IAP_PRIVATE_KEY,
    APPLE_IAP_KEY_ID,
    APPLE_IAP_ISSUER_ID,
    APPLE_BUNDLE_ID,
    environment
  );
};

const requiresServerApiConfirmation = (environment) => environment === Environment.PRODUCTION;

const verifyTransaction = async (signedTransactionInfo) => {
  const environment = readUnverifiedEnvironment(signedTransactionInfo);
  const verifier = getVerifier(environment);
  // Sandbox signed transactions are independently verified against Apple's root certificates.
  // Avoid making sandbox fulfillment depend on the separate App Store Server API lookup.
  const client = requiresServerApiConfirmation(environment) ? getApiClient(environment) : null;

  if (requiresServerApiConfirmation(environment) && !client) {
    throw new ApiError(503, 'Apple production Server API credentials are not configured');
  }

  let transaction;
  try {
    transaction = await verifier.verifyAndDecodeTransaction(signedTransactionInfo);
  } catch (error) {
    throw new ApiError(400, 'Apple transaction signature verification failed');
  }
  if (client && transaction.transactionId) {
    let serverTransaction;
    try {
      serverTransaction = await client.getTransactionInfo(transaction.transactionId);
    } catch (error) {
      throw new ApiError(502, 'Unable to confirm the transaction with Apple');
    }
    if (!serverTransaction?.signedTransactionInfo) {
      throw new ApiError(502, 'Apple did not return verified transaction details');
    }
    try {
      const verifiedServerTransaction = await verifier.verifyAndDecodeTransaction(serverTransaction.signedTransactionInfo);
      if (
        String(verifiedServerTransaction.transactionId) !== String(transaction.transactionId) ||
        verifiedServerTransaction.productId !== transaction.productId
      ) {
        throw new Error('Apple transaction identity mismatch');
      }
      transaction = verifiedServerTransaction;
    } catch (error) {
      throw new ApiError(502, 'Apple returned transaction data that could not be verified');
    }
  }

  return { transaction, environment, verifier };
};

const verifyNotification = async (signedPayload) => {
  const environment = readUnverifiedEnvironment(signedPayload);
  const verifier = getVerifier(environment);
  let notification;
  try {
    notification = await verifier.verifyAndDecodeNotification(signedPayload);
  } catch (error) {
    throw new ApiError(400, 'Apple notification signature verification failed');
  }
  return { notification, environment, verifier };
};

module.exports = {
  Environment,
  getApiClient,
  getVerifier,
  requiresServerApiConfirmation,
  readUnverifiedEnvironment,
  verifyNotification,
  verifyTransaction,
};
