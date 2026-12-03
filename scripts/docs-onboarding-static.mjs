/**
 * docs-onboarding-static.mjs — Server-free guard against the regression the
 * user reported: all five onboarding screenshots silently showing the
 * dashboard instead of the wizard.
 *
 * The live, authoritative check is `docs-onboarding-verify.mjs`, which drives a
 * real browser and asserts the wizard chrome is on screen. This static gate
 * exists because that one needs a running dev server, while CI does not — and
 * the original bug (every step = dashboard) is detectable from the files alone:
 *
 *   - Each onboarding PNG must be 3200x2000 (2x, like every other screenshot).
 *   - No two onboarding steps may be byte-identical (steps differ by content).
 *   - No onboarding PNG may be byte-identical to reports/dashboard.png or to
 *     each other within a language.
 *   - Each must be reasonably sized (> 40 KB); a uniform tiny file means the
 *     capture hit a blank or an error screen.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const STEPS = [
  'onboarding-01-welcome.png',
  'onboarding-02-database.png',
  'onboarding-03-company.png',
  'onboarding-04-seed.png',
  'onboarding-05-complete.png',
];

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const dims = (buf) => ({ w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) });

let problems = 0;
const report = [];

for (const lang of ['ar', 'en']) {
  const dir = path.join(ROOT, 'Docs', lang, 'assets');
  const dashPath = path.join(dir, 'reports', 'dashboard.png');

  if (!fs.existsSync(dashPath)) {
    console.log(`✗ ${lang}: reports/dashboard.png missing`);
    problems++;
    continue;
  }
  const dashHash = sha(fs.readFileSync(dashPath));

  const seen = new Map();
  const rows = [];

  for (const name of STEPS) {
    const file = path.join(dir, 'getting-started', name);
    if (!fs.existsSync(file)) {
      console.log(`✗ ${lang}: ${name} missing`);
      problems++;
      continue;
    }
    const buf = fs.readFileSync(file);
    const { w, h } = dims(buf);
    const hash = sha(buf);
    const kb = Math.round(buf.length / 1024);

    const issues = [];
    if (w !== 3200 || h !== 2000) issues.push(`size ${w}x${h}, expected 3200x2000`);
    if (kb < 40) issues.push(`only ${kb} KB (blank or error screen?)`);
    if (hash === dashHash) issues.push('byte-identical to dashboard.png');
    if (seen.has(hash)) issues.push(`byte-identical to ${seen.get(hash)}`);
    seen.set(hash, name);

    if (issues.length) {
      problems += issues.length;
      console.log(`✗ ${lang}/${name} — ${issues.join('; ')}`);
    }
    rows.push(`${w}x${h} ${String(kb).padStart(4)}KB ${hash.slice(0, 8)}`);
  }

  report.push(`${lang}: ${rows.length} steps, ${new Set(seen.keys()).size} distinct hashes`);
  console.log(`=== ${lang} ===`);
  rows.forEach((r, i) => console.log(`  ${STEPS[i]}: ${r}`));
}

console.log(`\n${report.join(' · ')}`);
console.log(
  problems === 0
    ? '✓ onboarding screenshots are distinct, 2x, and not the dashboard'
    : `✗ ${problems} problem(s)`
);
process.exit(problems === 0 ? 0 : 1);
