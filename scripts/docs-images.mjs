import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsDir = path.join(__dirname, '..', 'Docs');

/** Read width/height from a PNG's IHDR chunk. */
function pngSize(buf) {
  if (buf.toString('ascii', 1, 4) !== 'PNG') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

let problems = 0;
let totalImages = 0;

for (const lang of ['ar', 'en']) {
  const root = path.join(docsDir, lang, 'assets');
  if (!fs.existsSync(root)) continue;
  const rows = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.png')) {
        const buf = fs.readFileSync(p);
        const size = pngSize(buf);
        rows.push({
          rel: path.relative(root, p).replace(/\\/g, '/'),
          bytes: buf.length,
          w: size?.width ?? 0,
          h: size?.height ?? 0,
        });
      }
    }
  };
  walk(root);

  const total = rows.length;
  const tiny = rows.filter((r) => r.bytes < 15_000);
  const nonRetina = rows.filter((r) => r.w !== 3200);
  const oddRatio = rows.filter((r) => r.h < 100 || r.h > 6000);

  console.log(`\n=== ${lang} ===`);
  console.log(`count=${total}  totalMB=${(rows.reduce((a, r) => a + r.bytes, 0) / 1048576).toFixed(1)}`);
  console.log(`not 3200px wide: ${nonRetina.length}`);
  nonRetina.slice(0, 10).forEach((r) => console.log(`   ${r.rel}  ${r.w}x${r.h}  ${(r.bytes / 1024).toFixed(0)}KB`));
  console.log(`under 15KB (possible blanks): ${tiny.length}`);
  tiny.slice(0, 10).forEach((r) => console.log(`   ${r.rel}  ${r.w}x${r.h}  ${(r.bytes / 1024).toFixed(0)}KB`));
  console.log(`odd heights (<100 or >6000): ${oddRatio.length}`);
  oddRatio.slice(0, 10).forEach((r) => console.log(`   ${r.rel}  ${r.w}x${r.h}`));

  problems += nonRetina.length + tiny.length + oddRatio.length;
  totalImages += total;
}

console.log(`\ntotal=${totalImages}  problems=${problems}`);
process.exit(problems === 0 ? 0 : 1);
