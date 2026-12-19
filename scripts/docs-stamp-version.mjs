/**
 * docs-stamp-version.mjs — Keeps the *current* release number in sync with
 * `package.json`.
 *
 * The version moved three times while the docs were rewritten (0.36.16 →
 * 0.36.17 → 0.36.18), which left frontmatter and summary lines disagreeing.
 * Hand-editing 146 files each time is how drift happens.
 *
 * Deliberately narrow. An earlier draft rewrote every `x.y.z` it saw, which
 * would have destroyed real content:
 *   - historical markers ("added in v0.36.4", "منذ v0.36.13")
 *   - release-group headings ("v0.36.8 / v0.36.9")
 *   - artifact names ("maghzERP-AI-Setup-0.36.15.exe")
 *
 * So it only rewrites a number when the surrounding text *asserts it is the
 * current release*:
 *   1. `version:` in YAML frontmatter.
 *   2. Lines carrying an explicit "current version" label in AR or EN.
 *   3. The installer artifact names, whose version IS the current release.
 *
 * Anything else is left for `docs-versioncheck.mjs` to report, so a human
 * decides whether an old number is history or drift.
 *
 * Usage: node scripts/docs-stamp-version.mjs [--dry]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const DRY = process.argv.includes('--dry');

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
if (!/^\d+\.\d+\.\d+$/.test(VERSION)) {
  console.error(`Unexpected package.json version: ${VERSION}`);
  process.exit(1);
}

/**
 * Release history is content, not metadata — never rewrite its body. Its
 * frontmatter still tracks the current release, so it is handled specially:
 * the `version:` key is stamped, everything below the closing `---` is left
 * untouched.
 *
 * One exception, and it bit us: the page opens with an explicit
 * "- **Current version:** `vX`" summary line. Freezing the whole body left
 * that line claiming `v0.36.19` while `package.json` said `0.36.20` — the
 * page contradicted itself one line above the entry announcing the new
 * release. A "current version" claim is metadata wherever it appears, so it
 * is stamped even here; every `## vX` heading and every historical mention
 * stays verbatim.
 */
const BODY_FROZEN = new Set(['CHANGELOG.md']);

/**
 * Phrases that mean "this is the version you are running now". Matched per
 * line; the version on that line is then replaced.
 */
const CURRENT_LABEL = new RegExp(
  [
    'النسخة الحالية',
    'الإصدار الحالي',
    'الإصدار المرجعي',
    'إصدار التطبيق',
    'إصدار المنتج',
    'Current version',
    'Reference version',
    'Application version',
    'Product version',
  ].join('|')
);

/**
 * A line that states what the guide is written against. These appear in the
 * landing page and are the canonical "this doc set documents vX" claims.
 */
const ABOUT_THIS_GUIDE = new RegExp(
  [
    'الدليل الرسمي لنظام',
    'The official guide for',
    'يطابق \\*\\*الشيفرة المصدرية\\*\\*',
    'matches the \\*\\*source code\\*\\*',
    '^\\*\\*الإصدار v',
    '^\\*\\*Version v',
  ].join('|')
);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'assets') continue;
      walk(p, out);
    } else if (/\.mdx?$/.test(e.name)) out.push(p);
  }
  return out;
}

// Walk the whole Docs tree, not only the localized subtrees: root-level
// pages (CHANGELOG.md, README.md, audit/roadmap reports, videos/) carry the
// same frontmatter stamp, and docsVersionGate scans every .md under Docs/.
// The ar/en-only walk left seven root pages frozen at 0.45.2 across three
// releases while the gate stayed red (found at the 0.48.0 release).
const files = walk(path.join(ROOT, 'Docs'));

let fmChanges = 0;
let lineChanges = 0;
const touched = [];

for (const file of files) {
  const basename = path.basename(file);
  const bodyFrozen = BODY_FROZEN.has(basename);

  const original = fs.readFileSync(file, 'utf8');
  const lines = original.split('\n');
  let changed = false;

  // ── frontmatter ─────────────────────────────────────────────────────────
  // CRLF-tolerant: root-level pages (Docs/CHANGELOG.md) carry \r\n endings,
  // so a strict `lines[0] === '---'` never entered this block and their
  // stamps froze (found at the 0.48.0 release, gate red since 0.45.2).
  const bare = (s) => (s.endsWith('\r') ? s.slice(0, -1) : s);
  if (bare(lines[0]) === '---') {
    const end = lines.findIndex((l, idx) => idx > 0 && bare(l) === '---');
    if (end > 0) {
      for (let i = 1; i < end; i++) {
        const cr = lines[i].endsWith('\r') ? '\r' : '';
        const m = bare(lines[i]).match(/^version:\s*"?([\d.]+)"?\s*$/);
        if (m && m[1] !== VERSION) {
          lines[i] = `version: "${VERSION}"${cr}`;
          fmChanges++;
          changed = true;
          continue;
        }
        // A page description names the release it documents.
        //
        // Careful: some descriptions state a RANGE ("from v0.15.18 to
        // v0.36.16"). A blanket replace turned that into "from v0.36.19 to
        // v0.36.19" — a sentence that says nothing. Only the range's END moves
        // with the release; the start is the origin of the history.
        if (/^description:\s*"/.test(lines[i]) && /\d+\.\d+\.\d+/.test(lines[i])) {
          const prev = lines[i];
          const rangeRe = /((?:from|من)\s+v?)(\d+\.\d+\.\d+)(\s+(?:to|حتى)\s+v?)(\d+\.\d+\.\d+)/;
          const next = rangeRe.test(prev)
            ? prev.replace(rangeRe, (_, a, start, mid, end) =>
                `${a}${start}${mid}${end === VERSION ? end : VERSION}`
              )
            : prev.replace(/(\d+\.\d+\.\d+)/g, () => VERSION);
          if (next !== prev) {
            lines[i] = next;
            fmChanges++;
            changed = true;
          }
        }
      }
    }
  }

  // ── prose ───────────────────────────────────────────────────────────────
  // Release history keeps its body verbatim: every old version number in it is
  // the point of the page — with one exception. An explicit "current version"
  // summary line is metadata, not history, so it is stamped like anywhere else.
  // Leaving it frozen made the page state `v0.36.19` directly above the entry
  // announcing `v0.36.20`.
  if (bodyFrozen) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // `## vX` headings are history; never touch them.
      if (/^#{1,6}\s/.test(line)) continue;
      if (!CURRENT_LABEL.test(line)) continue;
      const next = line.replace(/(\d+\.\d+\.\d+)/g, () => VERSION);
      if (next !== line) {
        lines[i] = next;
        lineChanges++;
        changed = true;
      }
    }
    if (changed) {
      touched.push(path.relative(ROOT, file).replace(/\\/g, '/'));
      if (!DRY) fs.writeFileSync(file, lines.join('\n'), 'utf8');
    }
    continue;
  }

  let inFence = false;
  let inFrontmatter = lines[0] === '---';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (inFrontmatter) {
      if (i > 0 && line === '---') inFrontmatter = false;
      continue;
    }
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;

    const isCurrentClaim = CURRENT_LABEL.test(line) || ABOUT_THIS_GUIDE.test(line);

    // A page's own `description:` identifies which release the page documents;
    // it is metadata, not history.
    const isOwnDescription = /^description:\s*"/.test(line);

    // The conventions page states the frontmatter contract as `version: "x"`.
    const isFrontmatterSpec = /version:\s*"[0-9.]+"/.test(line);

    // Installer artifacts carry the current release in their filename; they
    // are the one place a bare x.y.z is rewritten without a label.
    const isArtifact = /maghzERP-AI-(Setup|Portable)-\d+\.\d+\.\d+\.(exe|dmg|AppImage)/.test(line);

    if (!isCurrentClaim && !isArtifact && !isOwnDescription && !isFrontmatterSpec) continue;

    const next = line.replace(/(\d+\.\d+\.\d+)/g, (m) => (m === VERSION ? m : VERSION));
    if (next !== line) {
      lines[i] = next;
      lineChanges++;
      changed = true;
    }
  }

  if (changed) {
    touched.push(path.relative(ROOT, file).replace(/\\/g, '/'));
    if (!DRY) fs.writeFileSync(file, lines.join('\n'), 'utf8');
  }
}

// ── root README.md ───────────────────────────────────────────────────────
// The README is the first thing visitors see, so its version markers must
// move with every release too. The version badge itself is a dynamic
// shields.io `github/v/tag` badge (always the latest pushed tag), so only
// explicit prose claims are stamped here:
//   - the footer "**MaghzERP vX.Y.Z**"
//   - the CHANGELOG index line "... حتى vX.Y.Z"
for (const readmeName of ['README.md', 'README.en.md']) {
  const readmeFile = path.join(ROOT, readmeName);
  if (!fs.existsSync(readmeFile)) continue;
  const original = fs.readFileSync(readmeFile, 'utf8');
  const lines = original.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isCurrentClaim =
      /^\*\*MaghzERP v\d+\.\d+\.\d+\*\*/.test(line) ||
      (/CHANGELOG\.md/.test(line) && /(?:حتى|through|up to)\s+v?\d+\.\d+\.\d+/.test(line));
    if (!isCurrentClaim) continue;
    const next = line.replace(/(\d+\.\d+\.\d+)/g, () => VERSION);
    if (next !== line) {
      lines[i] = next;
      lineChanges++;
      changed = true;
    }
  }
  if (changed) {
    touched.push(readmeName);
    if (!DRY) fs.writeFileSync(readmeFile, lines.join('\n'), 'utf8');
  }
}

console.log(
  `${DRY ? '[dry] ' : ''}target ${VERSION} · frontmatter=${fmChanges} lines=${lineChanges} files=${touched.length}`
);
if (touched.length) console.log(touched.slice(0, 20).join('\n'));
