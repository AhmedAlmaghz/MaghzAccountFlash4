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

const TAGS = ['Info', 'Note', 'Tip', 'Warning', 'CardGroup', 'Card', 'Steps', 'Step', 'Tabs', 'Tab', 'Accordion', 'AccordionGroup'];
let problems = 0;

for (const lang of ['ar', 'en']) {
  for (const f of walkDir(path.join(docsDir, lang))) {
    const rel = path.relative(docsDir, f).replace(/\\/g, '/');
    let text = fs.readFileSync(f, 'utf8');

    // Strip fenced blocks. Four-backtick fences wrap three-backtick examples,
    // so handle the longest fence first or the inner content leaks through.
    text = text.replace(/^````[\s\S]*?^````/gm, '');
    text = text.replace(/^```[\s\S]*?^```/gm, '');
    // Strip inline code — component names are often listed as `<Tag>` examples.
    text = text.replace(/`[^`\n]*`/g, '');

    for (const tag of TAGS) {
      const open = (text.match(new RegExp(`<${tag}(?=[\\s>])`, 'g')) || []).length;
      const selfClose = (text.match(new RegExp(`<${tag}[^>]*/>`, 'g')) || []).length;
      const close = (text.match(new RegExp(`</${tag}>`, 'g')) || []).length;

      if (tag === 'Card' || tag === 'Accordion' || tag === 'Step' || tag === 'Tab') {
        // these may be self-closing or paired
        const expected = open - selfClose;
        if (close !== expected) {
          console.log(`UNBALANCED <${tag}> ${rel}  open=${open} self=${selfClose} close=${close}`);
          problems++;
        }
      } else if (close !== open) {
        console.log(`UNBALANCED <${tag}> ${rel}  open=${open} close=${close}`);
        problems++;
      }
    }

    // mermaid fences must be closed
    const fences = (fs.readFileSync(f, 'utf8').match(/```mermaid/g) || []).length;
    const totalFences = (fs.readFileSync(f, 'utf8').match(/^```/gm) || []).length;
    if (totalFences % 2 !== 0) {
      console.log(`ODD FENCE ${rel}  backticks=${totalFences}`);
      problems++;
    }
    void fences;

    // stray braces in JSX attributes
    if (/<CardGroup cols=\{\s*\}\s*>/.test(text)) {
      console.log(`EMPTY PROP ${rel}`);
      problems++;
    }
  }
}

console.log(`\nproblems=${problems}`);
process.exit(problems === 0 ? 0 : 1);
