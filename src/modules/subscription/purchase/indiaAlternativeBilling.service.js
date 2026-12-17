const DigitalPurchase = require('./purchase.model');
const googleProvider = require('./providers/google.provider');
const { decryptPurchaseProof } = require('./purchaseProofCrypto');

const REPORT_LOCK_MS = 2 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;

const buildGooglePayload = (purchase, externalTransactionToken) => {
  const billing = purchase.indiaAlternativeBilling;
  const preTaxMicros = BigInt(billing.preTaxAmountPaise) * 10000n;
  const taxMicros = BigInt(billing.taxAmountPaise) * 10000n;
  return {
    originalPreTaxAmount: { priceMicros: String(preTaxMicros), currency: purchase.currency },
    originalTaxAmount: { priceMicros: String(taxMicros), currency: purchase.currency },
    transactionTime: (purchase.purchasedAt || purchase.createdAt || new Date()).toISOString(),
    recurringTransaction: {
      externalTransactionToken,
      externalSubscription: { subscriptionType: 'PREPAID' },
    },
    userTaxAddress: { regionCode: 'IN', administrativeArea: billing.administrativeArea },
  };
};

class IndiaAlternativeBillingService {
  async reportPurchase(purchaseId) {
    const now = new Date();
    const staleLock = new Date(now.getTime() - REPORT_LOCK_MS);
    const purchase = await DigitalPurchase.findOneAndUpdate(
      {
        _id: purchaseId,
        status: { $in: ['verified', 'fulfilling', 'fulfilled'] },
        'indiaAlternativeBilling.program': 'user_choice',
        'indiaAlternativeBilling.reportingStatus': 'pending',
        $and: [{
          $or: [
            { 'indiaAlternativeBilling.nextReportingAttemptAt': null },
            { 'indiaAlternativeBilling.nextReportingAttemptAt': { $lte: now } },
          ],
        }],
        $or: [
          { 'indiaAlternativeBilling.reportingLockAt': null },
          { 'indiaAlternativeBilling.reportingLockAt': { $exists: false } },
          { 'indiaAlternativeBilling.reportingLockAt': { $lt: staleLock } },
        ],
      },
      { $set: { 'indiaAlternativeBilling.reportingLockAt': now } },
      { new: true }
    ).select('+indiaAlternativeBilling.externalTransactionTokenEncrypted');

    if (!purchase) {
      const current = await DigitalPurchase.findById(purchaseId);
      return {
        status: current?.indiaAlternativeBilling?.reportingStatus || 'unknown',
        alreadyReported: current?.indiaAlternativeBilling?.reportingStatus === 'reported',
        processing: Boolean(current?.indiaAlternativeBilling?.reportingLockAt),
        retryAt: current?.indiaAlternativeBilling?.nextReportingAttemptAt || null,
      };
    }

    try {
      const billing = purchase.indiaAlternativeBilling;
      const externalTransactionToken = decryptPurchaseProof(billing.externalTransactionTokenEncrypted);
      const externalTransactionId = billing.externalTransactionId || `ar_${purchase._id}`;
      try {
        await googleProvider.createExternalTransaction(
          externalTransactionId,
          buildGooglePayload(purchase, externalTransactionToken)
        );
      } catch (error) {
        if (error.googleStatus !== 409) throw error;
        const existing = await googleProvider.getExternalTransaction(externalTransactionId);
        if (existing?.transactionState !== 'TRANSACTION_REPORTED') throw error;
      }

      await DigitalPurchase.updateOne({ _id: purchase._id }, {
        $set: {
          'indiaAlternativeBilling.reportingStatus': 'reported',
          'indiaAlternativeBilling.externalTransactionId': externalTransactionId,
          'indiaAlternativeBilling.reportedAt': new Date(),
          'indiaAlternativeBilling.reportingLockAt': null,
          'indiaAlternativeBilling.nextReportingAttemptAt': null,
          'indiaAlternativeBilling.lastReportingError': null,
        },
        $inc: { 'indiaAlternativeBilling.reportingAttempts': 1 },
      });
      return { status: 'reported', alreadyReported: false, externalTransactionId };
    } catch (error) {
      const attempts = Number(purchase.indiaAlternativeBilling?.reportingAttempts || 0) + 1;
      const delay = Math.min(30_000 * (2 ** Math.min(attempts - 1, 7)), MAX_RETRY_DELAY_MS);
      await DigitalPurchase.updateOne({ _id: purchase._id }, {
        $set: {
          'indiaAlternativeBilling.reportingStatus': 'pending',
          'indiaAlternativeBilling.reportingLockAt': null,
          'indiaAlternativeBilling.nextReportingAttemptAt': new Date(Date.now() + delay),
          'indiaAlternativeBilling.lastReportingError': 'Google Play external transaction reporting failed',
        },
        $inc: { 'indiaAlternativeBilling.reportingAttempts': 1 },
      });
      return { status: 'pending', alreadyReported: false, retryScheduled: true };
    }
  }

  async retryPendingReports() {
    const now = new Date();
    const pending = await DigitalPurchase.find({
      status: { $in: ['verified', 'fulfilling', 'fulfilled'] },
      'indiaAlternativeBilling.program': 'user_choice',
      'indiaAlternativeBilling.reportingStatus': 'pending',
      $or: [
        { 'indiaAlternativeBilling.nextReportingAttemptAt': null },
        { 'indiaAlternativeBilling.nextReportingAttemptAt': { $lte: now } },
      ],
    }).sort({ createdAt: 1 }).limit(50).select('_id');

    for (const purchase of pending) {
      await this.reportPurchase(purchase._id);
    }
    return pending.length;
  }
}

module.exports = new IndiaAlternativeBillingService();
