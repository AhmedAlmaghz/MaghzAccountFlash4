/**
 * docs-weight.mjs — No single page may carry more than its share of bytes.
 *
 * This gate exists because of a real mistake. Wiring 27 orphaned report
 * screenshots into `14-reports/02-reports-hub.md` turned one index page into
 * 6.8 MB of images — 15x the site-wide median of 0.45 MB, and the heaviest page
 * in the entire guide by a factor of three. The plan had been to hide them in
 * an `<Accordion>`, which does not work: a collapsed panel still emits an
 * `<img>`, so the browser fetches all of it. Collapsing changes the layout,
 * not the transfer.
 *
 * The number is deliberately generous (default 3 MB). Ordinary pages run about
 * 0.5 MB; the heaviest legitimate chapter sits near 2.5 MB. This catches the
 * "pile it all on one page" failure without policing honest prose.
 *
 * Usage: node scripts/docs-weight.mjs [--max=3]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const arg = process.argv.find((a) => a.startsWith('--max='));
const MAX_MB = arg ? Number(arg.slice('--max='.length)) : 3;

/** Pages whose weight is a known, accepted trade-off. Keep this empty. */
const ALLOWED = new Set([]);

function pages(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'assets') pages(p, out);
    } else if (e.name.endsWith('.md')) {
      out.push(p);
    }
  }
  return out;
}

/** Sum the on-disk size of every local image a page links to. */
function weigh(file) {
  const text = fs.readFileSync(file, 'utf8');
  const refs = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  let total = 0;
  const unique = new Set();
  for (const ref of refs) {
    if (!ref.includes('assets/')) continue;
    const abs = path.resolve(path.dirname(file), ref);
    if (!fs.existsSync(abs)) continue; // missing files are docs-lint's job
    unique.add(abs);
    total += fs.statSync(abs).size;
  }
  return { bytes: total, images: unique.size };
}

let problems = 0;

for (const lang of ['ar', 'en']) {
  const dir = path.join(ROOT, 'Docs', lang);
  if (!fs.existsSync(dir)) continue;

  const rows = pages(dir)
    .map((f) => ({ rel: path.relative(dir, f).replace(/\\/g, '/'), ...weigh(f) }))
    .sort((a, b) => b.bytes - a.bytes);

  const heaviest = rows[0];
  console.log(
    `=== ${lang}: ${rows.length} pages, heaviest ${(heaviest.bytes / 1048576).toFixed(2)}MB ` +
      `(${heaviest.rel}, ${heaviest.images} images)`
  );

  for (const r of rows) {
    const mb = r.bytes / 1048576;
    if (mb <= MAX_MB) continue;
    if (ALLOWED.has(r.rel)) continue;
    problems++;
    console.log(
      `   OVER ${mb.toFixed(2)}MB  ${r.rel}  (${r.images} images, limit ${MAX_MB}MB)`
    );
    console.log(
      `        → move a figure to the page that explains it; a collapsed <Accordion> does not defer the download`
    );
  }
}

console.log(
  problems === 0
    ? `✓ no page exceeds ${MAX_MB}MB of images`
    : `✗ ${problems} page(s) too heavy`
);
process.exit(problems === 0 ? 0 : 1);
