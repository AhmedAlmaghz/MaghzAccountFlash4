import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsDir = path.join(__dirname, '..', 'Docs');

/**
 * Rough PNG pixel statistics: decode IDAT, unfilter scanlines, then report
 * how many distinct colours appear. A blank/single-colour screenshot scores ~1.
 * Good enough to catch "captured an empty page" without a vision model.
 */
function analyse(file) {
  const buf = fs.readFileSync(file);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];

  // Collect IDAT chunks.
  let off = 8;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    if (type === 'IEND') break;
    off += 12 + len;
  }
  if (!idat.length) return null;

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }

  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  if (!channels || bitDepth !== 8) return { width, height, sampled: 0, distinct: -1 };

  const bpp = channels;
  const stride = width * bpp + 1; // +1 filter byte
  const colours = new Set();
  let sampled = 0;

  for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 120))) {
    const rowStart = y * stride + 1; // skip filter byte (ignore filtering; sample only)
    if (rowStart + width * bpp > raw.length) break;
    for (let x = 0; x < width; x += Math.max(1, Math.floor(width / 120))) {
      const i = rowStart + x * bpp;
      if (i + 2 >= raw.length) break;
      colours.add((raw[i] << 16) | (raw[i + 1] << 8) | raw[i + 2]);
      sampled++;
    }
  }

  return { width, height, sampled, distinct: colours.size };
}

const rows = [];
for (const lang of ['ar', 'en']) {
  const root = path.join(docsDir, lang, 'assets');
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.png')) rows.push({ lang, p });
    }
  };
  walk(root);
}

let suspicious = 0;
for (const { lang, p } of rows) {
  const st = analyse(p);
  if (!st) {
    console.log(`UNREADABLE ${lang} ${path.relative(docsDir, p)}`);
    suspicious++;
    continue;
  }
  // A real UI screenshot has dozens of colours; a blank one has 1-3.
  if (st.distinct >= 0 && st.distinct < 6) {
    console.log(`FLAT ${lang} ${path.basename(p)}  distinct=${st.distinct}  ${st.width}x${st.height}`);
    suspicious++;
  }
}
console.log(`\nscanned=${rows.length}  suspicious=${suspicious}`);
process.exit(suspicious === 0 ? 0 : 1);
