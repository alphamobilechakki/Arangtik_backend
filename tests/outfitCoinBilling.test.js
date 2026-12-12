const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const { JWT_SECRET } = require('../src/config/env.config');
const { errorHandler } = require('../src/middlewares/error.middleware');
const User = require('../src/modules/auth/user.model');
const WardrobeItem = require('../src/modules/wardrobe/wardrobeItem.model');
const coinService = require('../src/modules/subscription/coins/coin.service');
const outfitRoutes = require('../src/modules/outfit/outfit.routes');

const app = express();
app.use(express.json());
app.use('/api/outfit', outfitRoutes);
app.use(errorHandler);

const userId = new mongoose.Types.ObjectId();
const token = jwt.sign({ id: userId.toString(), role: 'user' }, JWT_SECRET, { expiresIn: '1h' });
const top = { _id: new mongoose.Types.ObjectId(), name: 'Linen shirt', category: 'UPPER_WEAR', subCategory: 'Shirt', color: 'White', pattern: 'solid' };
const bottom = { _id: new mongoose.Types.ObjectId(), name: 'Denim jeans', category: 'LOWER_WEAR', subCategory: 'Jeans', color: 'Blue', pattern: 'solid' };

const originals = {
  userFindById: User.findById,
  itemFind: WardrobeItem.find,
  generativeModel: GoogleGenerativeAI.prototype.getGenerativeModel,
  chargeAction: coinService.chargeAction,
};

test('canonical outfit suggestion endpoint debits suggestion coins and empty wardrobes are free', async (t) => {
  let wallet = 5;
  const charges = [];
  User.findById = () => ({
    select() { return this; },
    lean: async () => ({ gender: 'MALE', name: 'Test User' }),
  });
  WardrobeItem.find = () => ({ lean: async () => [top, bottom] });
  GoogleGenerativeAI.prototype.getGenerativeModel = () => ({
    generateContent: async () => ({
      response: {
        text: () => JSON.stringify([{ itemIds: [String(top._id), String(bottom._id)], title: 'Test outfit', matchScore: 90 }]),
      },
    }),
  });
  coinService.chargeAction = async (_id, { action }) => {
    assert.equal(action, 'suggestion');
    wallet -= 1;
    charges.push(action);
    return { debitedAmount: 1, remainingBalance: wallet };
  };

  t.after(() => {
    User.findById = originals.userFindById;
    WardrobeItem.find = originals.itemFind;
    GoogleGenerativeAI.prototype.getGenerativeModel = originals.generativeModel;
    coinService.chargeAction = originals.chargeAction;
  });

  const noToken = await request(app).post('/api/outfit/suggest').send({});
  assert.equal(noToken.status, 401);

  const first = await request(app)
    .post('/api/outfit/suggest')
    .set('Authorization', `Bearer ${token}`)
    .send({ occasion: 'CASUAL' });
  assert.equal(first.status, 200);
  assert.equal(first.body.data.count, 1);
  assert.equal(wallet, 4);

  const removedAlias = await request(app)
    .post('/api/outfit/generate')
    .set('Authorization', `Bearer ${token}`)
    .send({ occasion: 'OFFICE' });
  assert.equal(removedAlias.status, 404);
  assert.equal(wallet, 4);
  assert.equal(charges.length, 1);

  WardrobeItem.find = () => ({ lean: async () => [] });
  const empty = await request(app)
    .post('/api/outfit/suggest')
    .set('Authorization', `Bearer ${token}`)
    .send({});
  assert.equal(empty.status, 200);
  assert.equal(empty.body.data.count, 0);
  assert.equal(wallet, 4, 'an empty wardrobe should not consume coins');
});
