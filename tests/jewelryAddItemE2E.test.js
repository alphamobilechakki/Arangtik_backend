require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const sharp = require('sharp');

test('Express Jewellery API E2E — POST /api/jewellery/add-item & GET /api/jewellery (multi-product)', async (t) => {
  const tmpDir = path.join(__dirname, '../uploads/test_jewelry_e2e_tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  const samplePngBuf = await sharp({
    create: { width: 128, height: 128, channels: 4, background: { r: 212, g: 175, b: 55, alpha: 1 } },
  })
    .png()
    .toBuffer();

  const imgPath = path.join(tmpDir, 'necklace_and_earrings.png');
  fs.writeFileSync(imgPath, samplePngBuf);

  const mockServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/api/outputs/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(samplePngBuf);
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/generate-jewelry') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'success',
            success: true,
            job_id: 'e2e_job_01',
            total_garments: 2,
            garments: [
              {
                garment_id: 'jewelry_001',
                category: 'necklace',
                title: 'Gold Temple Necklace',
                output_png_url: '/api/outputs/e2e_001_necklace.png',
                resolution: '2048x2048',
                stand_type: 'necklace_bust',
                gpu_job_id: 'gpu_1',
                detected_item_count: 1,
                source_upload_index: 0,
              },
              {
                garment_id: 'jewelry_002',
                category: 'earrings',
                title: 'Matching Jhumka Earrings',
                output_png_url: '/api/outputs/e2e_002_earrings.png',
                resolution: '2048x2048',
                stand_type: 'earring_t_bar',
                gpu_job_id: 'gpu_2',
                detected_item_count: 2,
                source_upload_index: 0,
              },
            ],
          })
        );
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = mockServer.address().port;
  const mockBase = `http://127.0.0.1:${port}`;

  process.env.PYTHON_SERVICE_URL = mockBase;
  process.env.PYTHON_JEWELRY_API_URL = `${mockBase}/api/generate-jewelry`;

  const connectDB = require('../src/config/db.config');
  await connectDB();

  const app = require('../src/app');
  const User = require('../src/modules/auth/user.model');
  const Jewellery = require('../src/modules/jewellery/item/jewellery.model');
  const JewelleryBox = require('../src/modules/jewellery/box/jewelleryBox.model');
  const { closeQueuesAndWorkers } = require('../src/queues');
  const { JWT_SECRET } = require('../src/config/env.config');

  const phone = `919008${String(Date.now()).slice(-6)}`;
  const user = await User.create({ phone, name: 'Jewelry E2E User', role: 'user' });
  const token = jwt.sign({ id: user._id, phone: user.phone, role: user.role }, JWT_SECRET, { expiresIn: '1h' });

  let hasFailure = false;

  t.after(async () => {
    try {
      await Jewellery.deleteMany({ userId: user._id });
      await JewelleryBox.deleteMany({ userId: user._id });
      await User.deleteMany({ _id: user._id });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
    mockServer.close();
    await closeQueuesAndWorkers();
    await mongoose.disconnect();
    setTimeout(() => process.exit(hasFailure ? 1 : 0), 300);
  });

  try {
    // 1. Upload 1 photo containing 2 jewelry products
    const addRes = await request(app)
      .post('/api/jewellery/add-item')
      .set('Authorization', `Bearer ${token}`)
      .field('uploadMode', 'source_angles')
      .field('generationMode', 'seedream')
      .field('jewelryType', 'auto')
      .attach('photo', imgPath);

    assert.equal(addRes.status, 201);
    assert.equal(addRes.body.success, true);
    assert.equal(addRes.body.data.totalCreated, 1);

    // 2. Poll GET /api/jewellery until background pipeline finishes and creates both items
    let items = [];
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const listRes = await request(app)
        .get('/api/jewellery')
        .set('Authorization', `Bearer ${token}`);

      assert.equal(listRes.status, 200);
      items = listRes.body.data?.items || listRes.body.data || [];
      const allDone = items.length >= 2 && items.every((it) => it.processingStatus === 'COMPLETED');
      if (allDone) break;
      await new Promise((r) => setTimeout(r, 400));
    }

    assert.equal(items.length, 2, `Expected 2 Jewellery items in DB, got ${items.length}`);
    for (const it of items) {
      assert.equal(it.processingStatus, 'COMPLETED');
      assert.ok(it.generatedImage?.url, 'Expected generatedImage.url to be populated');
    }
  } catch (err) {
    hasFailure = true;
    throw err;
  }
});
