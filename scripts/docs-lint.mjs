import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsDir = path.join(__dirname, '..', 'Docs');
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const VERSION = pkg.version;

const LANGS = ['ar', 'en'];
let errors = 0;
let checked = 0;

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

/** Remove fenced code blocks and inline code so linters don't flag intended examples. */
function stripCode(text) {
  return text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]*`/g, '')
    .replace(/\{%[\s\S]*?%\}/g, '');
}

for (const lang of LANGS) {
  const root = path.join(docsDir, lang);
  if (!fs.existsSync(root)) continue;
  const files = walkDir(root);

  for (const file of files) {
    const rel = path.relative(docsDir, file).replace(/\\/g, '/');
    const raw = fs.readFileSync(file, 'utf8');
    const text = stripCode(raw);

    // ── 1. images ──
    const imgRe = /!\[[^\]]*\]\(([^)\s]+)\)/g;
    let m;
    while ((m = imgRe.exec(text))) {
      const target = m[1];
      if (/^https?:/.test(target)) continue;
      checked++;
      const abs = path.resolve(path.dirname(file), target);
      if (!fs.existsSync(abs)) {
        console.log(`IMG MISSING  ${rel}  ->  ${target}`);
        errors++;
      }
    }

    // ── 2. internal links ──
    const linkRe = /\]\((\/(?:ar|en)\/[^)#\s]*)\)/g;
    while ((m = linkRe.exec(text))) {
      const target = m[1].replace(/^\//, '');
      checked++;
      const base = path.join(docsDir, target);
      if (!fs.existsSync(base + '.md') && !fs.existsSync(base + '.mdx') && !fs.existsSync(base)) {
        console.log(`LINK MISSING ${rel}  ->  ${m[1]}`);
        errors++;
      }
    }

    // ── 3. stray HTML outside code ──
    const badHtml = text.match(/<\/?(div|span|br|p|table|tr|td|ul|li)\b[^>]*>/g);
    if (badHtml) {
      console.log(`RAW HTML     ${rel}  ->  ${[...new Set(badHtml)].join(', ')}`);
      errors++;
    }

    // ── 4. version stamp ──
    if (!new RegExp(`version:\\s*"${VERSION.replace(/\./g, '\\.')}"`).test(raw)) {
      console.log(`VERSION      ${rel}  (expected ${VERSION})`);
      errors++;
    }
  }

  console.log(`[${lang}] files=${files.length}`);
}

console.log(`\nchecks=${checked}  problems=${errors}`);

// Exit non-zero so docs-check-all (and CI) can actually fail on this.
// Without it the gate printed its problems and always reported success.
process.exit(errors === 0 ? 0 : 1);
