import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsDir = path.join(__dirname, '..', 'Docs');
const d = JSON.parse(fs.readFileSync(path.join(docsDir, 'docs.json'), 'utf8'));

const pages = [];
function walk(o) {
  if (o == null) return;
  if (Array.isArray(o)) return o.forEach(walk);
  if (typeof o === 'string') {
    pages.push(o);
    return;
  }
  if (typeof o === 'object') Object.values(o).forEach(walk);
}
walk(d.navigation);

// Only real doc paths: start with ar/ or en/ and have no extension / no protocol
const isPath = (p) => /^(ar|en)\//.test(p) && !p.includes('://') && !p.endsWith('.png');
const uniq = [...new Set(pages.filter(isPath))];
const missing = uniq.filter((p) => {
  const base = path.join(docsDir, p);
  return !fs.existsSync(base + '.md') && !fs.existsSync(base + '.mdx');
});

console.log('doc paths in nav:', uniq.length);
console.log('missing files:', missing.length);
missing.forEach((m) => console.log('  -', m));
process.exit(missing.length === 0 ? 0 : 1);
