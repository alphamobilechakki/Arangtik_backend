const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { io: createClient } = require('socket.io-client');
const { initSocketServer } = require('../src/config/socket.config');
const WardrobeItem = require('../src/modules/wardrobe/wardrobeItem.model');
const Jewellery = require('../src/modules/jewellery/item/jewellery.model');

const waitForEvent = (socket, event, predicate = () => true) => new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), 3000);
  const listener = (payload) => {
    if (!predicate(payload)) return;
    socket.off(event, listener);
    clearTimeout(timeout);
    resolve(payload);
  };
  socket.on(event, listener);
});

const connectUserSocket = async (userId) => {
  const server = http.createServer();
  const ioServer = initSocketServer(server);
  ioServer.on('connection', (socket) => {
    socket.join(userId);
    socket.on('test:ready', (callback) => callback());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = createClient(`http://127.0.0.1:${server.address().port}`, { transports: ['websocket'] });
  await new Promise((resolve, reject) => {
    client.once('connect', resolve);
    client.once('connect_error', reject);
  });
  await new Promise((resolve) => client.emit('test:ready', resolve));
  return { client, ioServer };
};

const fakeJob = (itemId, userId) => {
  const progress = [];
  return {
    data: { itemId, userId, file: {}, options: {} },
    opts: { attempts: 3 },
    attemptsMade: 0,
    progress,
    async updateProgress(value) { progress.push(value); },
  };
};

test('clothing and jewellery workers persist and emit processing progress', async (t) => {
  const originalClothUpdate = WardrobeItem.findByIdAndUpdate;
  const originalClothFind = WardrobeItem.findById;
  const originalJewelleryUpdate = Jewellery.findByIdAndUpdate;
  const originalJewelleryFind = Jewellery.findById;
  const clothService = require('../src/modules/clothAnalysis/clothAnalysis.service');
  const jewelleryService = require('../src/modules/jewellery/analysis/jewelleryAnalysis.service');
  const originalClothPipeline = clothService.runBackgroundClothingPipeline;
  const originalJewelleryPipeline = jewelleryService.runBackgroundJewelleryPipeline;
  const { closeAllQueues } = require('../src/queues/core/base.queue');

  const updates = { cloth: [], jewellery: [] };
  WardrobeItem.findByIdAndUpdate = async (_id, update) => updates.cloth.push(update);
  Jewellery.findByIdAndUpdate = async (_id, update) => updates.jewellery.push(update);
  WardrobeItem.findById = () => ({ select: () => ({ lean: async () => ({ processingStatus: 'COMPLETED' }) }) });
  Jewellery.findById = () => ({ select: () => ({ lean: async () => ({ processingStatus: 'COMPLETED' }) }) });
  clothService.runBackgroundClothingPipeline = async () => {};
  jewelleryService.runBackgroundJewelleryPipeline = async () => {};

  const userId = 'test-progress-user';
  const { client, ioServer } = await connectUserSocket(userId);
  t.after(async () => {
    client.close();
    await new Promise((resolve) => ioServer.close(resolve));
    WardrobeItem.findByIdAndUpdate = originalClothUpdate;
    WardrobeItem.findById = originalClothFind;
    Jewellery.findByIdAndUpdate = originalJewelleryUpdate;
    Jewellery.findById = originalJewelleryFind;
    clothService.runBackgroundClothingPipeline = originalClothPipeline;
    jewelleryService.runBackgroundJewelleryPipeline = originalJewelleryPipeline;
    await closeAllQueues();
  });

  const { processGarmentJob } = require('../src/queues/garmentAi/garmentAi.worker');
  const clothJob = fakeJob('cloth-item-1', userId);
  const clothCompleted = waitForEvent(client, 'cloth:status', (payload) => payload.status === 'COMPLETED');
  await processGarmentJob(clothJob);
  const clothPayload = await clothCompleted;
  assert.equal(clothPayload.itemId, 'cloth-item-1');
  assert.equal(clothPayload.status, 'COMPLETED');
  assert.equal(clothPayload.progress, 100);
  assert.deepEqual(clothJob.progress, [10, 25, 35, 90, 100]);
  assert.ok(updates.cloth.some((update) => update.processingProgress === 100));

  const { processJewelleryJob } = require('../src/queues/jewelleryAi/jewelleryAi.worker');
  const jewelleryJob = fakeJob('jewellery-item-1', userId);
  const jewelleryCompleted = waitForEvent(client, 'jewellery:status', (payload) => payload.status === 'COMPLETED');
  await processJewelleryJob(jewelleryJob);
  const jewelleryPayload = await jewelleryCompleted;
  assert.equal(jewelleryPayload.itemId, 'jewellery-item-1');
  assert.equal(jewelleryPayload.status, 'COMPLETED');
  assert.equal(jewelleryPayload.progress, 100);
  assert.deepEqual(jewelleryJob.progress, [10, 25, 35, 90, 100]);
  assert.ok(updates.jewellery.some((update) => update.processingProgress === 100));
});
