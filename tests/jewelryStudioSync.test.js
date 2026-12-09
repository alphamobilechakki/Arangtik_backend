const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

test('Jewelry Studio API Sync (/api/generate-jewelry)', async (t) => {
  const tmpDir = path.join(__dirname, '../uploads/test_jewelry_sync_tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  const samplePngBuf = await sharp({
    create: { width: 64, height: 64, channels: 4, background: { r: 212, g: 175, b: 55, alpha: 1 } },
  })
    .png()
    .toBuffer();

  const img1 = path.join(tmpDir, 'angle1.png');
  const img2 = path.join(tmpDir, 'angle2.png');
  fs.writeFileSync(img1, samplePngBuf);
  fs.writeFileSync(img2, samplePngBuf);

  const base64Png = `data:image/png;base64,${samplePngBuf.toString('base64')}`;

  let mode = 'multi_product_partial';
  let lastBody = '';

  const mockServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/api/outputs/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(samplePngBuf);
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      lastBody = Buffer.concat(chunks).toString('latin1');

      if (req.method === 'POST' && req.url === '/api/generate-jewelry') {
        if (mode === 'multi_product_partial') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'partial',
              success: true,
              job_id: 'f6e5d4c3b2',
              total_garments: 2,
              garments: [
                {
                  garment_id: 'jewelry_001',
                  category: 'necklace',
                  title: 'Gold Necklace',
                  output_png_url: '/api/outputs/f6e5d4c3b2_001_jewelry_necklace.png',
                  resolution: '2048x2048',
                  stand_type: 'necklace_bust',
                  gpu_job_id: 'flux_job_1',
                  detected_item_count: 1,
                  source_upload_index: 0,
                  source_angle: 'front',
                },
                {
                  garment_id: 'jewelry_002',
                  category: 'earrings',
                  title: 'Matching Earring Pair',
                  output_png_base64: base64Png,
                  resolution: '2048x2048',
                  stand_type: 'earring_t_bar',
                  gpu_job_id: 'flux_job_2',
                  detected_item_count: 2,
                  source_upload_index: 0,
                },
              ],
              diagnostics: {
                cutout_failures: [{ product: 'ring', source_upload_index: 0, reason: 'obscured' }],
              },
            })
          );
          return;
        }

        if (mode === 'same_product_views') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'success',
              success: true,
              job_id: 'views_001',
              total_garments: 1,
              garments: [
                {
                  garment_id: 'jewelry_001',
                  category: 'ring',
                  title: 'Diamond Solitaire Ring',
                  output_png_base64: base64Png,
                  resolution: '2048x2048',
                  detected_item_count: 1,
                  views_analyzed: 2,
                  angle_gallery: [
                    { upload_index: 0, angle: 'top', is_hero_reference: true },
                    { upload_index: 1, angle: 'side', is_hero_reference: false },
                  ],
                  suggested_angles: [],
                },
              ],
            })
          );
          return;
        }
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

  delete require.cache[require.resolve('../src/config/env.config')];
  delete require.cache[require.resolve('../src/modules/jewellery/analysis/jewelleryAnalysis.service')];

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

  await t.test('1. Multi-product photo returns all garments[], partial status, and cutout_failures', async () => {
    mode = 'multi_product_partial';
    const result = await callPythonJewelryService(img1, {
      jewelryType: 'auto',
      generationMode: 'seedream',
      uploadMode: 'source_angles',
    });

    assert.ok(lastBody.includes('name="file"'));
    assert.ok(lastBody.includes('name="upload_mode"'));
    assert.ok(lastBody.includes('source_angles'));
    assert.ok(lastBody.includes('name="generation_mode"'));
    assert.ok(lastBody.includes('seedream'));

    assert.strictEqual(result.status, 'partial');
    assert.strictEqual(result.jobId, 'f6e5d4c3b2');
    assert.strictEqual(result.items.length, 2);
    assert.strictEqual(result.cutoutFailures.length, 1);

    assert.strictEqual(result.items[0].dbCategoryCode, 'NECKLACE');
    assert.strictEqual(result.items[0].standType, 'necklace_bust');
    assert.strictEqual(result.items[0].gpuJobId, 'flux_job_1');

    assert.strictEqual(result.items[1].dbCategoryCode, 'EARRING');
    assert.strictEqual(result.items[1].standType, 'earring_t_bar');
    assert.strictEqual(result.items[1].detectedItemCount, 2);

    for (const item of result.items) {
      assert.ok(item.localPath && fs.existsSync(item.localPath));
      createdFiles.push(item.localPath);
    }
  });

  await t.test('2. Multi-photo same_product_views sends repeated files field & parses angle_gallery', async () => {
    mode = 'same_product_views';
    const result = await callPythonJewelryService([img1, img2], {
      uploadMode: 'same_product_views',
      generationMode: 'cutout',
      includeBase64: true,
    });

    assert.ok(lastBody.includes('name="files"'));
    assert.ok(lastBody.includes('same_product_views'));
    assert.ok(lastBody.includes('cutout'));

    assert.strictEqual(result.status, 'success');
    assert.strictEqual(result.items.length, 1);
    assert.strictEqual(result.dbCategoryCode, 'RING');
    assert.strictEqual(result.viewsAnalyzed, 2);
    assert.strictEqual(result.angleGallery.length, 2);
    assert.ok(result.localPath && fs.existsSync(result.localPath));
    createdFiles.push(result.localPath);
  });
});
