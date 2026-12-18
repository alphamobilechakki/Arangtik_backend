#!/usr/bin/env node

/**
 * Upload individual pose references from samples/pose/{man pose,womanpose}.
 * Preview with `node scripts/uploadPoseSamples.js`; add --execute to upload.
 * The admin API analyzes each image once and stores its reusable prompt.
 */
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const sampleDir = path.resolve(
  process.env.POSE_SAMPLE_DIR || path.resolve(__dirname, '..', '..', '..', 'python project', 'samples', 'pose'),
);
const baseUrl = (process.env.POSE_UPLOAD_API_BASE_URL || process.env.BASE_URL || '').replace(/\/+$/, '');
const apiKey = process.env.ADMIN_SYNC_API_KEY;
const bearerToken = process.env.ADMIN_BEARER_TOKEN;
const execute = process.argv.includes('--execute');

const normalize = (value) => String(value || '').normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Outfit style visible in the supplied sample image determines its catalog category.
// Numbered women samples 11–15 are sarees; the rest of the mappings are explicit.
const WOMEN_NUMBERED_CATEGORY = new Map([
  ['1.png', 'Formal Outfit'],
  ['2.png', 'Shirt'], ['3.png', 'Shirt'], ['4.png', 'Shirt'],
  ['5.png', 'Shirt'], ['6.png', 'Shirt'], ['7.png', 'Shirt'],
  ['8.png', 'Dress'], ['9.png', 'Saree'], ['10.png', 'Blazer'],
  ['11.png', 'Saree'], ['12.png', 'Saree'], ['13.png', 'Saree'],
  ['14.png', 'Saree'], ['15.png', 'Saree'],
]);

const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const isContactSheet = (filename) => /^(man pose|woman pos)\.(png|jpe?g|webp)$/i.test(filename);

const walk = (directory) => fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const fullPath = path.join(directory, entry.name);
  return entry.isDirectory() ? walk(fullPath) : [fullPath];
});

const categoryFor = (filePath) => {
  const relativePath = path.relative(sampleDir, filePath);
  const [folder, ...rest] = relativePath.split(path.sep);
  const filename = path.basename(filePath);
  const normalizedFolder = normalize(folder);
  const normalizedName = normalize(rest.join(' '));

  if (normalizedFolder === 'womanpose' && WOMEN_NUMBERED_CATEGORY.has(filename)) {
    return WOMEN_NUMBERED_CATEGORY.get(filename);
  }
  if (normalizedFolder === 'womanpose') {
    if (/saree(?!.*gown)/.test(normalizedName)) return 'Saree';
    if (/blazer|business suit|formal suit/.test(normalizedName)) return 'Blazer';
    if (/gown|dress/.test(normalizedName)) return 'Dress';
    if (/shirt|trouser|pants/.test(normalizedName)) return 'Shirt';
  }
  if (normalizedFolder === 'man pose') {
    if (/briefcase|business|blazer|suit/.test(normalizedName)) return 'Blazer';
    if (/armchair|wooden stool|polo|casual|relaxed|thoughtful|watch|beige outfit|cream outfit/.test(normalizedName)) return 'T-shirt';
  }
  return null;
};

const request = async (url, options = {}) => {
  const headers = { ...(apiKey ? { 'x-api-key': apiKey } : {}),
    ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}), ...options.headers };
  const response = await fetch(url, { ...options, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${response.status} ${body.message || body.error || response.statusText}`);
  return body?.data ?? body;
};

const listAllPoses = async () => {
  const all = [];
  for (let page = 1; ; page += 1) {
    const result = await request(`${baseUrl}/api/admin/poses?includeInactive=true&limit=100&page=${page}`);
    all.push(...(result.items || []));
    if (page >= (result.pagination?.totalPages || 1)) return all;
  }
};

const main = async () => {
  if (!baseUrl || (!apiKey && !bearerToken)) {
    throw new Error('Set BASE_URL (or POSE_UPLOAD_API_BASE_URL) and ADMIN_SYNC_API_KEY or ADMIN_BEARER_TOKEN in backend .env');
  }
  if (!fs.existsSync(sampleDir)) throw new Error(`Pose sample directory not found: ${sampleDir}`);

  const [categoryResult, poses] = await Promise.all([
    request(`${baseUrl}/api/admin/cloth-categories?includeInactive=true`), listAllPoses(),
  ]);
  const activeCategories = (categoryResult.items || []).filter((category) => category.isActive !== false);
  const categories = new Map(activeCategories.map((category) => [normalize(category.name), category]));
  const existing = new Set(poses.map((pose) => {
    const categoryId = pose.clothCategoryId?._id || pose.clothCategoryId || '';
    return `${normalize(pose.name)}|${String(categoryId)}`;
  }));
  const files = walk(sampleDir).filter((file) => imageExtensions.has(path.extname(file).toLowerCase()));
  const skipped = files.filter((file) => isContactSheet(path.basename(file)));
  const unresolved = [];
  const jobs = files.filter((file) => !isContactSheet(path.basename(file))).map((file) => {
    const categoryName = categoryFor(file);
    const category = categories.get(normalize(categoryName));
    if (!category) {
      unresolved.push({ file: path.relative(sampleDir, file), category: categoryName || 'unmapped' });
      return null;
    }
    const relativePath = path.relative(sampleDir, file);
    const gender = normalize(relativePath.split(path.sep)[0]) === 'man pose' ? 'Men' : 'Women';
    const name = `${gender} ${path.basename(file, path.extname(file))} pose`;
    const duplicate = existing.has(`${normalize(name)}|${String(category._id)}`);
    return { file, name, category, targetGender: gender === 'Men' ? 'MALE' : 'FEMALE', duplicate };
  }).filter(Boolean);
  const pending = jobs.filter((job) => !job.duplicate);

  console.log(JSON.stringify({
    mode: execute ? 'UPLOAD' : 'DRY RUN',
    sampleDir,
    planned: pending.map(({ file, name, category }) => ({
      file: path.relative(sampleDir, file), name, category: category.name,
    })),
    alreadyPresent: jobs.length - pending.length,
    skippedContactSheets: skipped.map((file) => path.relative(sampleDir, file)),
    unresolved,
  }, null, 2));
  if (!execute) return;
  if (unresolved.length) throw new Error('Resolve the unmapped images/categories above before uploading.');

  let uploaded = 0;
  const failures = [];
  for (const job of pending) {
    const form = new FormData();
    form.append('name', job.name);
    form.append('clothCategoryId', job.category._id);
    form.append('targetGender', job.targetGender);
    form.append('image', new Blob([fs.readFileSync(job.file)], {
      type: job.file.toLowerCase().endsWith('.webp') ? 'image/webp'
        : job.file.toLowerCase().endsWith('.jpg') || job.file.toLowerCase().endsWith('.jpeg') ? 'image/jpeg' : 'image/png',
    }), path.basename(job.file));
    try {
      const result = await request(`${baseUrl}/api/admin/poses`, { method: 'POST', body: form });
      console.log(`Uploaded ${path.relative(sampleDir, job.file)} -> ${job.category.name} (${result?._id || 'saved'})`);
      uploaded += 1;
    } catch (error) {
      failures.push({ file: path.relative(sampleDir, job.file), error: error.message });
      console.error(`Failed ${path.relative(sampleDir, job.file)}: ${error.message}`);
    }
  }
  console.log(JSON.stringify({ uploaded, failed: failures.length, failures }, null, 2));
  if (failures.length) process.exitCode = 1;
};

main().catch((error) => {
  console.error(`Pose upload stopped: ${error.message}`);
  process.exitCode = 1;
});
