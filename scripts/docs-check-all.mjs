#!/usr/bin/env node
/**
 * docs-check-all.mjs — one command that runs every documentation gate.
 *
 *   node scripts/docs-check-all.mjs
 *
 * Each check exits non-zero on problems, so this is safe to wire into CI.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CHECKS = [
  ['Structure & references', 'docs-lint.mjs'],
  ['JSX balance', 'docs-jsx.mjs'],
  ['Navigation coverage', 'docs-validate.mjs'],
  ['Frontmatter metadata', 'docs-meta.mjs'],
  ['AR/EN parity', 'docs-parity.mjs'],
  ['Version consistency', 'docs-versioncheck.mjs'],
  ['Screenshot integrity', 'docs-images.mjs'],
  ['Screenshot pixel sanity', 'docs-pixels.mjs'],
  ['Onboarding screenshots', 'docs-onboarding-static.mjs'],
  ['Unused screenshots', 'docs-orphans.mjs'],
  ['Page weight', 'docs-weight.mjs'],
];

let failed = 0;
for (const [label, script] of CHECKS) {
  process.stdout.write(`\n── ${label} ──\n`);
  const res = spawnSync(process.execPath, [path.join(__dirname, script)], {
    stdio: 'inherit',
    cwd: path.join(__dirname, '..'),
  });
  if (res.status !== 0) {
    failed++;
    console.log(`✗ ${label} failed (exit ${res.status})`);
  }
}

console.log(
  failed === 0
    ? '\n✅ all documentation checks passed'
    : `\n❌ ${failed} check(s) failed`
);
process.exit(failed === 0 ? 0 : 1);
