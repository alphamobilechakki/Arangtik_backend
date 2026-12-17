const indiaAlternativeBillingService = require('../modules/subscription/purchase/indiaAlternativeBilling.service');

const POLL_INTERVAL_MS = 60 * 1000;
let schedulerInterval = null;
let cycleRunning = false;

const runIndiaAlternativeBillingCycle = async () => {
  if (cycleRunning) return;
  cycleRunning = true;
  try {
    await indiaAlternativeBillingService.retryPendingReports();
  } catch (error) {
    console.error('[IndiaAlternativeBilling] Reporting retry cycle failed');
  } finally {
    cycleRunning = false;
  }
};

const startIndiaAlternativeBillingCron = () => {
  if (schedulerInterval) return;
  runIndiaAlternativeBillingCycle();
  schedulerInterval = setInterval(runIndiaAlternativeBillingCycle, POLL_INTERVAL_MS);
};

const stopIndiaAlternativeBillingCron = () => {
  if (!schedulerInterval) return;
  clearInterval(schedulerInterval);
  schedulerInterval = null;
};

module.exports = { startIndiaAlternativeBillingCron, stopIndiaAlternativeBillingCron };
