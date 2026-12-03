import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsDir = path.join(__dirname, '..', 'Docs');
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const VERSION = pkg.version;

function walkDir(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'assets') continue;
      walkDir(p, out);
    } else if (/\.mdx?$/.test(e.name)) out.push(p);
  }
  return out;
}

// Any stale x.y.z version referenced in prose while frontmatter says VERSION.
// Historical mentions ("since v0.36.8", "added in v0.36.4") are legitimate, so
// only flag a mention that is presented as the CURRENT release.
const CURRENT_HINT = /(current|الإصدار|version is|هذا الدليل يطابق|this guide matches)\s*[`*]*\s*$/i;

let problems = 0;
const files = ['ar', 'en'].flatMap((l) => walkDir(path.join(docsDir, l)));

for (const f of files) {
  const text = fs.readFileSync(f, 'utf8');
  const rel = path.relative(docsDir, f).replace(/\\/g, '/');
  if (!new RegExp(`version:\\s*"${VERSION.replace(/\./g, '\\.')}"`).test(text)) continue;
  if (/CHANGELOG/.test(rel)) continue;

  const stale = [];
  const lines = text.split('\n');
  for (const line of lines) {
    for (const m of line.matchAll(/v0\.\d+\.\d+/g)) {
      if (m[0] === `v${VERSION}`) continue;
      const before = line.slice(0, m.index);
      // Skip lines that explicitly frame the mention as history.
      if (/(since|added in|منذ|أُضيف|أُضيفت|بدأ|اعتباراً|ابتداءً|بدءاً)/i.test(before)) continue;
      if (CURRENT_HINT.test(before)) stale.push(m[0]);
    }
  }

  if (stale.length) {
    console.log(`STALE VERSION ${rel} -> ${[...new Set(stale)].join(', ')} (current v${VERSION})`);
    problems++;
  }
}

console.log(`\nfiles=${files.length}  staleVersionFiles=${problems}`);
