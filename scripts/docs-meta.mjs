import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsDir = path.join(__dirname, '..', 'Docs');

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

const frontmatterValue = (text, key) => {
  const m = text.match(new RegExp(`^${key}:\\s*"(.+)"`, 'm'));
  return m ? m[1] : null;
};

let problems = 0;

for (const lang of ['ar', 'en']) {
  const files = walkDir(path.join(docsDir, lang));
  const titles = new Map();
  const slugs = new Map();

  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    const rel = path.relative(docsDir, f).replace(/\\/g, '/');

    for (const key of ['sidebarTitle', 'slug']) {
      const val = frontmatterValue(text, key);
      if (!val) continue;
      const store = key === 'slug' ? slugs : titles;
      if (store.has(val)) {
        console.log(`DUP ${key} [${lang}] "${val}"  ->  ${store.get(val)}  &  ${rel}`);
        problems++;
      } else {
        store.set(val, rel);
      }
    }

    // slug must match file path
    const slug = frontmatterValue(text, 'slug');
    if (slug) {
      const expected = rel.replace(/\.mdx?$/, '');
      if (slug !== expected) {
        console.log(`SLUG MISMATCH  ${rel}  slug="${slug}"  expected="${expected}"`);
        problems++;
      }
    }
  }
}

// heading sanity: exactly one H1 per file (ignoring fenced blocks)
for (const lang of ['ar', 'en']) {
  for (const f of walkDir(path.join(docsDir, lang))) {
    const raw = fs.readFileSync(f, 'utf8');
    const rel = path.relative(docsDir, f).replace(/\\/g, '/');
    const text = raw.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    const h1 = (text.match(/^# /gm) || []).length;
    if (h1 !== 1) {
      console.log(`H1 COUNT ${rel}  ->  ${h1}`);
      problems++;
    }
  }
}

console.log(`\nproblems=${problems}`);
process.exit(problems === 0 ? 0 : 1);
