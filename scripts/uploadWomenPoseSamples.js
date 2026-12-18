#!/usr/bin/env node

/**
 * Bulk-upload the individual women pose samples through the Admin API.
 * Run from the backend repo after the pose API is deployed and configured.
 * Requires --execute to write; without it this prints the planned uploads.
 *
 * Required env: POSE_SAMPLE_DIR, POSE_UPLOAD_API_BASE_URL, and either
 * ADMIN_BEARER_TOKEN or ADMIN_SYNC_API_KEY.
 */
const fs = require('node:fs');
const path = require('node:path');

const manifest = [
  { file: '1.png', category: 'Formal Outfit', name: 'Women seated full-body pose' },
  { file: '2.png', category: 'Normal Outfit', name: 'Women relaxed leaning pose' },
  { file: '3.png', category: 'Kurta', name: 'Women composed standing pose' },
  { file: '4.png', category: 'Western Outfit', name: 'Women walking pose' },
  { file: '5.png', category: 'Lehenga', name: 'Women hand-on-waist pose' },
  { file: '6.png', category: 'Top', name: 'Women neutral front pose' },
  { file: '7.png', category: 'Blouse', name: 'Women folded-arm pose' },
  { file: '8.png', category: 'Dress', name: 'Women full-length gown pose' },
  { file: '9.png', category: 'Saree', name: 'Women draped saree pose' },
  { file: '10.png', category: 'Formal Outfit', name: 'Women blazer outfit pose' },
  { file: '11.png', category: 'Saree', name: 'Women saree pose 11' },
  { file: '12.png', category: 'Saree', name: 'Women saree pose 12' },
  { file: '13.png', category: 'Saree', name: 'Women saree pose 13' },
  { file: '14.png', category: 'Saree', name: 'Women saree pose 14' },
  { file: '15.png', category: 'Saree', name: 'Women saree pose 15' },
];

const baseUrl = (process.env.POSE_UPLOAD_API_BASE_URL || '').replace(/\/+$/, '');
const sampleDir = process.env.POSE_SAMPLE_DIR;
const token = process.env.ADMIN_BEARER_TOKEN;
const serviceKey = process.env.ADMIN_SYNC_API_KEY;
const execute = process.argv.includes('--execute');

if (!baseUrl || !sampleDir || (!token && !serviceKey)) {
  console.error('Set POSE_UPLOAD_API_BASE_URL, POSE_SAMPLE_DIR, and ADMIN_BEARER_TOKEN or ADMIN_SYNC_API_KEY.');
  process.exit(2);
}

const headers = token ? { Authorization: `Bearer ${token}` } : { 'x-api-key': serviceKey };
const request = async (url, options = {}) => {
  const response = await fetch(url, { ...options, headers: { ...headers, ...options.headers } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${response.status} ${body.message || body.error || response.statusText}`);
  return body?.data ?? body;
};

(async () => {
  const [categoryResult, poseResult] = await Promise.all([
    request(`${baseUrl}/admin/cloth-categories`),
    request(`${baseUrl}/admin/poses?includeInactive=true&limit=100`),
  ]);
  const categories = categoryResult.items || [];
  const poses = poseResult.items || [];
  const byCategory = new Map(categories.map((category) => [category.name.toLowerCase(), category]));
  const existing = new Set(poses.map((pose) => `${pose.name.toLowerCase()}|${String(pose.clothCategoryId?._id || pose.clothCategoryId || '')}`));
  const jobs = manifest.map((entry) => {
    const filePath = path.join(sampleDir, entry.file);
    const category = byCategory.get(entry.category.toLowerCase());
    if (!fs.existsSync(filePath)) throw new Error(`Missing sample image: ${filePath}`);
    if (!category) throw new Error(`Admin category not found: ${entry.category}`);
    return { ...entry, filePath, category, duplicate: existing.has(`${entry.name.toLowerCase()}|${String(category._id)}`) };
  }).filter((job) => !job.duplicate);

  console.log(JSON.stringify({ mode: execute ? 'UPLOAD' : 'DRY RUN', planned: jobs.map(({ file, name, category }) => ({ file, name, category: category.name })) }, null, 2));
  if (!execute) return;

  for (const job of jobs) {
    const bytes = fs.readFileSync(job.filePath);
    const form = new FormData();
    form.append('name', job.name);
    form.append('clothCategoryId', job.category._id);
    form.append('targetGender', 'FEMALE');
    form.append('image', new Blob([bytes], { type: 'image/png' }), job.file);
    const result = await request(`${baseUrl}/admin/poses`, { method: 'POST', body: form });
    console.log(`Uploaded ${job.file} to ${job.category.name}; pose=${result?._id || 'saved'}`);
  }
  console.log(`Completed ${jobs.length} pose uploads.`);
})().catch((error) => {
  console.error(`Pose sample upload stopped: ${error.message}`);
  process.exitCode = 1;
});
