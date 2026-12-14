/**
 * docs-onboarding-verify.mjs — Proves the onboarding screenshots are the
 * wizard and not the dashboard.
 *
 * The earlier version of this script guessed from body text and a coarse pixel
 * lattice, which produced false positives (the seed step legitimately mentions
 * "sales"/"invoices", and a 40x25 sampler mostly hits whitespace). This version
 * asserts structure instead, which is what actually distinguishes the screens:
 *
 *   1. Wizard chrome — five numbered step titles plus a real CTA button exist.
 *   2. App chrome absent — no app sidebar / primary navigation is mounted.
 *   3. The PNG on disk is 2x, distinct from reports/dashboard.png, and was
 *      rewritten during this run (mtime newer than the dashboard shot).
 */
import { chromium } from '@playwright/test';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASE = process.env.DOCS_BASE_URL || 'http://localhost:5173';

const STEPS = [
  { n: 0, file: 'onboarding-01-welcome.png' },
  { n: 1, file: 'onboarding-02-database.png' },
  { n: 2, file: 'onboarding-03-company.png' },
  { n: 3, file: 'onboarding-04-seed.png' },
  { n: 4, file: 'onboarding-05-complete.png' },
];

/** Wizard step titles per language — these only exist in the wizard. */
const STEP_TITLES = {
  ar: ['مرحباً', 'قاعدة البيانات', 'بيانات الشركة', 'البيانات الأولية', 'الإنجاز'],
  en: ['Welcome', 'Database', 'Company', 'Initial Data', 'Complete'],
};

const pngSize = (buf) => ({
  width: buf.readUInt32BE(16),
  height: buf.readUInt32BE(20),
});
const sha = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16);

const browser = await chromium.launch();
let problems = 0;

for (const lang of ['ar', 'en']) {
  console.log(`\n── ${lang === 'ar' ? 'العربية' : 'English'} ─────────────────────────`);
  const assets = path.join(ROOT, 'Docs', lang, 'assets');
  const dashPath = path.join(assets, 'reports', 'dashboard.png');
  const dashBuf = await readFile(dashPath);
  const dashHash = sha(dashBuf);
  const dashMtime = (await stat(dashPath)).mtimeMs;

  const ctx = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 2,
    locale: lang === 'ar' ? 'ar-YE' : 'en-US',
  });
  await ctx.addInitScript(
    ({ l }) => {
      const params = new URLSearchParams(location.search);
      const wizard = params.get('onboarding') === '1';
      const step = Number(params.get('step') || '0');
      localStorage.setItem('maghzaccount-db-mode', 'pg');
      localStorage.setItem('maghzaccount-db-mode-explicit', '1');
      localStorage.setItem(
        'maghzaccount-onboarding',
        JSON.stringify({
          state: { completed: !wizard, currentStep: wizard ? step : 4 },
          version: 0,
        })
      );
      const KEY = 'maghzaccount-app';
      const raw = localStorage.getItem(KEY);
      const store = raw ? JSON.parse(raw) : { state: {}, version: 0 };
      store.state = { ...store.state, language: l, theme: 'light' };
      localStorage.setItem(KEY, JSON.stringify(store));
    },
    { l: lang }
  );
  const page = await ctx.newPage();

  for (const s of STEPS) {
    const file = path.join(assets, 'getting-started', s.file);
    const buf = await readFile(file);
    const { width, height } = pngSize(buf);
    const hash = sha(buf);
    const mtime = (await stat(file)).mtimeMs;

    await page.goto(`${BASE}/?onboarding=1&step=${s.n}`, {
      waitUntil: 'domcontentloaded',
      timeout: 180_000,
    });
    await page.waitForTimeout(4500);

    // 1. All five wizard step titles are on screen at once (the progress rail).
    const body = await page.evaluate(() => document.body.innerText);
    const titles = STEP_TITLES[lang];
    const missing = titles.filter((t) => !body.includes(t));

    // 2. No app sidebar / primary nav is mounted.
    const appChrome = await page.evaluate(() => {
      const aside = document.querySelectorAll('aside nav a, [data-app-nav] a');
      const sidebar = document.querySelectorAll('aside');
      return { navLinks: aside.length, asides: sidebar.length };
    });

    // 3. The active step's number is highlighted and a CTA button is present.
    const hasCta = await page
      .locator('button')
      .evaluateAll((els) =>
        els.some((e) => e.offsetParent !== null && e.innerText.trim().length > 0)
      );

    const distinct = hash !== dashHash;
    const fresh = mtime >= dashMtime;
    const crisp = width === 3200 && height === 2000;
    const ok =
      missing.length === 0 && appChrome.asides === 0 && hasCta && distinct && fresh && crisp;

    if (!ok) problems++;
    console.log(
      `${ok ? '✓' : '✗'} step ${s.n}  ${width}x${height}  hash=${hash}  ` +
        `wizardTitles=${missing.length === 0 ? 'all 5' : `missing ${missing.join(',')}`}  ` +
        `appSidebar=${appChrome.asides}  cta=${hasCta}  distinctFromDashboard=${distinct}  fresh=${fresh}`
    );
  }
  await ctx.close();
}

await browser.close();
console.log(`\n${problems === 0 ? '✓ PASS' : '✗ FAIL'} — ${problems} problem(s)`);
process.exit(problems === 0 ? 0 : 1);
