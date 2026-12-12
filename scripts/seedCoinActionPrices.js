const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const connectDB = require('../src/config/db.config');
const CoinActionPrice = require('../src/modules/subscription/coins/coinActionPrice.model');
const { DEFAULT_ACTION_PRICES } = require('../src/modules/subscription/coins/coinActionPrice.constants');

async function seed() {
  try {
    await connectDB();
    for (const [action, coins] of Object.entries(DEFAULT_ACTION_PRICES)) {
      await CoinActionPrice.findOneAndUpdate(
        { action },
        { $setOnInsert: { action, coins, isActive: true } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      console.log(`[READY] ${action}: ${coins} coin(s)`);
    }
    process.exit(0);
  } catch (error) {
    console.error('Error seeding AI coin prices:', error);
    process.exit(1);
  }
}

seed();
