import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Every documentation page carries the release stamp, and it matches the
 * package version.
 *
 * The version badge lives in the frontmatter of all 142 pages under Docs/ in
 * both languages. A release bump that misses one page leaves the docs claiming
 * a version that no longer exists, and nothing in the build notices - the
 * in-app badge is injected from package.json at build time, so only the written
 * docs can drift.
 */
const ROOT = process.cwd();
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };

function mdFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) mdFiles(full, out);
    else if (entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

const pages = mdFiles(join(ROOT, 'Docs'));

describe('documentation carries the current release stamp', () => {
  it('the docs tree is large enough for the check to mean anything', () => {
    expect(pages.length).toBeGreaterThan(100);
  });

  // 146 pages read from disk twice (this + the next test) — well past the
  // 5s default on a loaded machine; the budget is stated, not hidden.
  it('every page declares a version in its frontmatter', { timeout: 60_000 }, () => {
    const missing = pages
      .filter((f) => !/^version:\s*"[^"]+"/m.test(readFileSync(f, 'utf8')))
      .map((f) => f.replace(ROOT + '\\', ''));
    expect(missing, 'a page without a version stamp would silently keep an old badge').toEqual([]);
  });

  it('every page matches package.json', { timeout: 60_000 }, () => {
    const rel = PKG.version.replace(/^v/, '');
    const stale = pages
      .map((f) => ({ f: f.replace(ROOT + '\\', ''), m: /version:\s*"([^"]+)"/.exec(readFileSync(f, 'utf8')) }))
      .filter((x) => x.m && x.m[1] !== rel)
      .map((x) => `${x.f}: ${x.m![1]}`);
    expect(stale).toEqual([]);
  });

  it('the docs index is stamped like every other page', () => {
    // Docs/README.md uses the same frontmatter key as the pages (no "v" prefix),
    // so the same predicate covers it — this test exists to say that explicitly.
    const readme = readFileSync(join(ROOT, 'Docs', 'README.md'), 'utf8');
    expect(readme).toMatch(new RegExp('^version:\\s*"' + PKG.version.replace(/^v/, '') + '"', 'm'));
  });

  it('root README files track the current release with a dynamic badge', () => {
    const rel = PKG.version.replace(/^v/, '');
    const esc = rel.replace(/\./g, '\\.');
    for (const name of ['README.md', 'README.en.md']) {
      const readme = readFileSync(join(ROOT, name), 'utf8');
      // Prose claims are stamped by scripts/docs-stamp-version.mjs on every
      // version bump (and enforced here so drift fails CI).
      expect(readme, `${name} footer version`).toContain(`**MaghzERP v${rel}**`);
      expect(readme, `${name} changelog version`).toMatch(new RegExp(`CHANGELOG\\.md\\)[^\\n]*v${esc}`));
      // The badge itself is dynamic (shields.io latest GitHub tag) — a
      // hard-coded badge version is exactly the drift this guards against.
      expect(readme, `${name} dynamic badge`).toMatch(/img\.shields\.io\/github\/v\/tag\/AhmedAlmaghz\/MaghzAccountFlash4/);
      expect(readme, `${name} has no hard-coded badge version`).not.toMatch(/badge\/version-\d+\.\d+\.\d+/);
    }
    // Cross-links between the Arabic and English pages.
    expect(readFileSync(join(ROOT, 'README.md'), 'utf8')).toContain('./README.en.md');
    expect(readFileSync(join(ROOT, 'README.en.md'), 'utf8')).toContain('./README.md');
  });
});
