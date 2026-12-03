/**
 * docs-orphans.mjs — Every screenshot on disk must appear in at least one page.
 *
 * This is the gate the project was missing. `scripts/docs-capture.mjs` captures
 * 112 screenshots per language, but nothing checked that the pages actually
 * embedded them: 31 of 112 (28%) were captured, committed, and then never
 * referenced — the guide described reports it never showed. Silent rot, because
 * a missing image path only breaks a page when someone reads it.
 *
 * The reverse (a page linking an image that does not exist) is covered by
 * docs-lint.mjs. This covers the other direction.
 *
 * Exit code 1 when any screenshot is unreferenced, so CI catches it the moment
 * a capture run adds a shot nobody wired up.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

/** Images that are deliberately not embedded in any page. Keep this empty —
 *  an entry here means a screenshot exists "just in case", which is the exact
 *  habit this gate exists to prevent. */
const ALLOWED = new Set([]);

function walkPng(dir, base, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkPng(p, base, out);
    else if (e.name.endsWith('.png')) out.push(path.relative(base, p).replace(/\\/g, '/'));
  }
  return out;
}

function pageText(dir) {
  let text = '';
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'assets') walk(p);
      } else if (/\.mdx?$/.test(e.name)) {
        text += fs.readFileSync(p, 'utf8') + '\n';
      }
    }
  };
  walk(dir);
  return text;
}

let problems = 0;

for (const lang of ['ar', 'en']) {
  const assetsDir = path.join(ROOT, 'Docs', lang, 'assets');
  const pngs = walkPng(assetsDir, path.join(ROOT, 'Docs', lang));
  const text = pageText(path.join(ROOT, 'Docs', lang));

  const orphans = pngs.filter(
    (f) => !text.includes(f) && !ALLOWED.has(f.replace(/^assets\//, ''))
  );

  console.log(`=== ${lang}: ${pngs.length} screenshots, ${orphans.length} unreferenced`);
  for (const o of orphans) console.log(`   ORPHAN ${o}`);
  problems += orphans.length;
}

console.log(
  problems === 0
    ? '✓ every screenshot is embedded in a page'
    : `✗ ${problems} screenshot(s) captured but never used`
);
process.exit(problems === 0 ? 0 : 1);
