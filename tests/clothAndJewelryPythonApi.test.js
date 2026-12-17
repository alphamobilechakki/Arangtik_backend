const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

test('Python Cloth & Jewelry API Integration (Mock Server)', async (t) => {
  // Create a temporary 128x128 PNG fixture
  const tmpDir = path.join(__dirname, '../uploads/test_tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const sampleImgPath = path.join(tmpDir, 'sample_input.png');
  const samplePngBuf = await sharp({
    create: {
      width: 128,
      height: 128,
      channels: 4,
      background: { r: 85, g: 107, b: 47, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  fs.writeFileSync(sampleImgPath, samplePngBuf);

  // Spin up a local mock Python FastAPI server
  let clothMode = 'success';
  let jewelryMode = 'success';
  let lastClothPath = null;
  let lastClothIdempotencyKey = null;
  let lastJewelryPath = null;
  let lastClothBody = '';
  let lastJewelryBody = '';

  const mockServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/api/outputs/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(samplePngBuf);
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('latin1');

      if (req.method === 'POST' && req.url === '/api/generate-cloth') {
        lastClothPath = req.url;
        lastClothIdempotencyKey = req.headers['idempotency-key'] || null;
        lastClothBody = bodyStr;
        if (clothMode === '422') {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              detail:
                'Jewelry detected. Please upload clothing/garment photos only to the Cloth API; use /api/generate-jewelry for jewelry.',
            })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'success',
            success: true,
            job_id: 'a1b2c3d4e5',
            mode: 'studio_generation',
            processing_route: 'route_c_human_worn',
            total_garments: 1,
            garments: [
              {
                garment_id: 'garment_001',
                category: 'upper_clothes',
                title: 'Olive Cotton Shirt',
                recognized_label: 'Olive Cotton Shirt',
                url: '/api/outputs/a1b2c3d4e5_garment_001.png',
                output_png_url: '/api/outputs/a1b2c3d4e5_garment_001.png',
                resolution: '1024x1024',
                presentation_mode: 'ghost_mannequin',
                detected_item_count: 1,
                output_png_base64: null,
                validation_metrics: { verified: true, quality_tier: 'gold', delta_e: 2.4 },
              },
            ],
          })
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/api/generate-jewelry') {
        lastJewelryPath = req.url;
        lastJewelryBody = bodyStr;
        if (jewelryMode === '422') {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              detail:
                'Clothing/garment detected. Please upload jewelry photos only to the Jewelry API; use /api/generate-cloth for clothing.',
            })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'success',
            success: true,
            job_id: 'f6e5d4c3b2',
            mode: 'jewelry_studio',
            total_garments: 1,
            garments: [
              {
                garment_id: 'jewelry_001',
                category: 'jewelry_set',
                title: 'Gold Necklace and Matching Earrings',
                url: '/api/outputs/f6e5d4c3b2_001_jewelry_jewelry_set.png',
                output_png_url: '/api/outputs/f6e5d4c3b2_001_jewelry_jewelry_set.png',
                resolution: '2048x2048',
                stand_type: 'matte_ivory_set_display',
                detected_item_count: 3,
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

  // Point env vars to mock server before requiring services
  process.env.PYTHON_SERVICE_URL = mockBase;
  process.env.PYTHON_CLOTH_API_URL = `${mockBase}/api/generate-cloth`;
  process.env.PYTHON_JEWELRY_API_URL = `${mockBase}/api/generate-jewelry`;

  // Clear require cache for env.config & services so they pick up mock URLs
  delete require.cache[require.resolve('../src/config/env.config')];
  delete require.cache[require.resolve('../src/modules/clothAnalysis/clothAnalysis.service')];
  delete require.cache[require.resolve('../src/modules/jewellery/analysis/jewelleryAnalysis.service')];

  const { callPythonGarmentService } = require('../src/modules/clothAnalysis/clothAnalysis.service');
  const { callPythonJewelryService } = require('../src/modules/jewellery/analysis/jewelleryAnalysis.service');

  const createdFiles = [];

  t.after(() => {
    mockServer.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      for (const f of createdFiles) {
        if (f && fs.existsSync(f)) fs.unlinkSync(f);
      }
    } catch (_) {}
  });

  await t.test('1. Cloth API (/api/generate-cloth) 200 OK downloads output_png_url and maps fields', async () => {
    clothMode = 'success';
    const result = await callPythonGarmentService(sampleImgPath, {
      targetGarment: 'upper_clothes',
      idempotencyKey: 'wardrobe-item-1234567890abcdef12345678',
    });

    assert.strictEqual(lastClothPath, '/api/generate-cloth');
    assert.ok(lastClothBody.includes('name="file"'));
    assert.ok(lastClothBody.includes('name="target_garment"'));
    assert.ok(lastClothBody.includes('upper_clothes'));
    assert.ok(lastClothBody.includes('name="response_format"'));
    assert.strictEqual(lastClothIdempotencyKey, 'wardrobe-item-1234567890abcdef12345678');

    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].category, 'UPPER_WEAR');
    assert.strictEqual(result[0].title, 'Olive Cotton Shirt');
    assert.strictEqual(result[0].presentationMode, 'ghost_mannequin');
    assert.strictEqual(result[0].processingRoute, 'route_c_human_worn');
    assert.ok(result[0].localPath && fs.existsSync(result[0].localPath), 'Downloaded studio file should exist locally');
    createdFiles.push(result[0].localPath);
  });

  await t.test('2. Cloth API (/api/generate-cloth) HTTP 422 throws non-fallback validation error', async () => {
    clothMode = '422';
    await assert.rejects(
      () => callPythonGarmentService(sampleImgPath, {}),
      (err) => {
        assert.strictEqual(err.statusCode, 422);
        assert.strictEqual(err.isValidationError, true);
        assert.ok(err.message.includes('Jewelry detected'));
        return true;
      }
    );
  });

  await t.test('3. Jewelry API (/api/generate-jewelry) 200 OK downloads output_png_url and maps category', async () => {
    jewelryMode = 'success';
    const result = await callPythonJewelryService(sampleImgPath, { jewelryType: 'auto' });

    assert.strictEqual(lastJewelryPath, '/api/generate-jewelry');
    assert.ok(lastJewelryBody.includes('name="file"'));
    assert.ok(lastJewelryBody.includes('name="jewelry_type"'));
    assert.ok(lastJewelryBody.includes('auto'));

    assert.strictEqual(result.category, 'jewelry_set');
    assert.strictEqual(result.dbCategoryCode, 'SET');
    assert.strictEqual(result.title, 'Gold Necklace and Matching Earrings');
    assert.strictEqual(result.standType, 'matte_ivory_set_display');
    assert.strictEqual(result.detectedItemCount, 3);
    assert.ok(result.localPath && fs.existsSync(result.localPath), 'Downloaded studio file should exist locally');
    createdFiles.push(result.localPath);
  });

  await t.test('4. Jewelry API (/api/generate-jewelry) HTTP 422 throws non-fallback validation error', async () => {
    jewelryMode = '422';
    await assert.rejects(
      () => callPythonJewelryService(sampleImgPath, {}),
      (err) => {
        assert.strictEqual(err.statusCode, 422);
        assert.strictEqual(err.isValidationError, true);
        assert.ok(err.message.includes('Clothing/garment detected'));
        return true;
      }
    );
  });
});
