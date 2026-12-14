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

const rel = (f) => path.relative(path.join(docsDir, 'ar'), f).replace(/\\/g, '/');
const arFiles = walkDir(path.join(docsDir, 'ar'));
const enFiles = walkDir(path.join(docsDir, 'en'));

const count = (text, re) => (text.match(re) || []).length;

console.log('=== structural parity (ar vs en) ===');
console.log('ar files:', arFiles.length, ' en files:', enFiles.length);

const enSet = new Set(enFiles.map((f) => path.relative(path.join(docsDir, 'en'), f).replace(/\\/g, '/')));
const arSet = new Set(arFiles.map(rel));

const onlyAr = [...arSet].filter((f) => !enSet.has(f));
const onlyEn = [...enSet].filter((f) => !arSet.has(f));
if (onlyAr.length) console.log('only in ar:', onlyAr);
if (onlyEn.length) console.log('only in en:', onlyEn);

// mermaid + component counts per mirrored file
let drift = 0;
for (const r of [...arSet].filter((f) => enSet.has(f))) {
  const arText = fs.readFileSync(path.join(docsDir, 'ar', r), 'utf8');
  const enText = fs.readFileSync(path.join(docsDir, 'en', r), 'utf8');
  const arM = count(arText, /```mermaid/g);
  const enM = count(enText, /```mermaid/g);
  if (arM !== enM) {
    console.log(`mermaid drift  ${r}  ar=${arM} en=${enM}`);
    drift++;
  }
}
if (!drift) console.log('mermaid counts match in all mirrored files');

// totals
const sum = (files, re) =>
  files.reduce((a, f) => a + count(fs.readFileSync(f, 'utf8'), re), 0);

for (const [label, files] of [['ar', arFiles], ['en', enFiles]]) {
  console.log(
    `${label}: mermaid=${sum(files, /```mermaid/g)}`,
    `Info=${sum(files, /<Info>/g)}`,
    `Note=${sum(files, /<Note>/g)}`,
    `Tip=${sum(files, /<Tip>/g)}`,
    `Warning=${sum(files, /<Warning>/g)}`,
    `Steps=${sum(files, /<Steps>/g)}`,
    `Tabs=${sum(files, /<Tabs>/g)}`,
    `Accordion=${sum(files, /<AccordionGroup>/g)}`,
    `Card=${sum(files, /<Card /g)}`
  );
}

console.log(`\nmermaidDrift=${drift}`);
process.exit(drift === 0 ? 0 : 1);
