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

const files = ['ar', 'en'].flatMap((l) => {
  const root = path.join(docsDir, l);
  return fs.existsSync(root) ? walkDir(root) : [];
});

let fixedVersion = 0;
let fixedBr = 0;

for (const file of files) {
  let text = fs.readFileSync(file, 'utf8');
  const before = text;

  // ── insert version into frontmatter if missing ──
  const fm = text.match(/^---\n([\s\S]*?)\n---/);
  if (fm) {
    let head = fm[1];
    if (!/^version:/m.test(head)) {
      // append after description or title, else at end
      if (/^description:/m.test(head)) {
        head = head.replace(/^(description:.*)$/m, '$1\nversion: "0.36.15"');
      } else if (/^sidebarTitle:/m.test(head)) {
        head = head.replace(/^(sidebarTitle:.*)$/m, '$1\ndescription: ""\nversion: "0.36.15"');
      } else {
        head = head.replace(/^(title:.*)$/m, '$1\nversion: "0.36.15"');
      }
      text = text.replace(fm[1], head);
    } else if (!/^version:\s*"0\.36\.15"/m.test(text)) {
      text = text.replace(/^version:.*$/m, 'version: "0.36.15"');
    }
  }

  // ── replace <br/> inside tables with a separator ──
  if (text.includes('<br/>') || text.includes('<br>')) {
    text = text.replace(/\s*<br\s*\/?>\s*/g, ' — ');
  }

  if (text !== before) {
    fs.writeFileSync(file, text, 'utf8');
    if (text.length !== before.length) fixedVersion++;
  }
}

console.log('files touched:', fixedVersion);
