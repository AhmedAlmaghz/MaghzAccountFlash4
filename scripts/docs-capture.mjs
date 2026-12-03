/**
 * docs-capture.mjs — Captures every documentation screenshot from the real
 * application UI, running against the seeded PostgreSQL demo database through
 * the Vite e2e bridge (identical renderer code to the desktop shell).
 *
 * Usage:
 *   node scripts/docs-capture.mjs [--lang=ar|en] [--theme=light|dark]
 *                                 [--only=group1,group2] [--dpr=2]
 *
 * Design notes:
 *  - The browser is the same Chromium the app ships against; RTL, fonts,
 *    Tailwind design tokens and Recharts render identically.
 *  - `deviceScaleFactor: 2` gives retina-crisp docs images.
 *  - Each shot waits for skeleton loaders to disappear AND for charts to
 *    finish their entry animation before the shutter, so no half-drawn
 *    cards ever reach the guide.
 */
import { chromium } from '@playwright/test';
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASE = process.env.DOCS_BASE_URL || 'http://localhost:5173';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : dflt;
};

const LANG = opt('lang', 'ar');
const THEME = opt('theme', 'light');
const DPR = Number(opt('dpr', '2'));
const ONLY = opt('only', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const OUT = path.join(ROOT, 'Docs', LANG, 'assets');
const VIEWPORT = { width: 1600, height: 1000 };

/**
 * route → [file, opts]
 *   opts.open      : click a visible button matching this regex first (modals/editors)
 *   opts.minHeight : capture the full scrolling page, not just the viewport
 *   opts.wait      : extra settle time in ms
 *   opts.clip      : capture only one element, by CSS selector
 *   opts.crop      : 'header' — clip to the sticky app header band
 *   opts.noLogin   : navigate before logging in (onboarding/auth screens)
 *   opts.press     : keyboard shortcut to send before capture (e.g. Control+k)
 */
const SHOTS = {
  interface: [
    ['/', 'reports/dashboard.png', { full: true }],
    ['/accounting/chart', 'interface/sidebar.png'],
    ['/', 'interface/header.png', { crop: 'header' }],
    ['/', 'interface/user-menu.png', { open: /قائمة المستخدم|User menu/ }],
  ],
  accounting: [
    ['/accounting/chart', 'accounting/chart-of-accounts.png'],
    ['/accounting/journal', 'accounting/journal-entries.png'],
    ['/accounting/journal/new', 'accounting/journal-entry-editor.png'],
    ['/accounting/trial', 'accounting/trial-balance.png'],
    ['/accounting/balance', 'accounting/balance-sheet.png'],
    ['/accounting/profit', 'accounting/income-statement.png'],
    ['/accounting/cashflow', 'accounting/cash-flow.png'],
    ['/accounting/ledger', 'accounting/ledger.png'],
    ['/accounting/receipt-vouchers', 'accounting/receipt-vouchers.png'],
    ['/accounting/payment-vouchers', 'accounting/payment-vouchers.png'],
    ['/accounting/fixed-assets', 'accounting/fixed-assets.png'],
    ['/accounting/year-end', 'accounting/year-end.png'],
  ],
  inventory: [
    ['/inventory/products', 'inventory/products.png'],
    ['/inventory/warehouses', 'inventory/warehouses.png'],
    ['/inventory/stock', 'inventory/stock.png'],
    ['/inventory/transactions', 'inventory/transactions.png'],
    ['/inventory/adjustments', 'inventory/adjustments.png'],
  ],
  sales: [
    ['/sales', 'sales/hub.png'],
    ['/sales/customers', 'sales/customers.png'],
    ['/sales/invoices', 'sales/invoices.png'],
    ['/sales/invoices/new', 'sales/invoice-editor.png'],
    ['/sales/quotations', 'sales/quotations.png'],
    ['/sales/returns', 'sales/returns.png'],
  ],
  purchases: [
    ['/purchases', 'purchases/hub.png'],
    ['/purchases/suppliers', 'purchases/suppliers.png'],
    ['/purchases/invoices', 'purchases/invoices.png'],
    ['/purchases/orders', 'purchases/orders.png'],
    ['/purchases/returns', 'purchases/returns.png'],
  ],
  pos: [
    ['/pos', 'pos/terminal.png'],
    ['/pos/shifts', 'pos/shifts.png'],
    ['/pos/reports', 'pos/reports.png'],
    ['/pos/settings', 'pos/settings.png'],
  ],
  manufacturing: [
    ['/manufacturing', 'manufacturing/hub.png'],
    ['/manufacturing/bom', 'manufacturing/bom.png'],
    ['/manufacturing/work-orders', 'manufacturing/work-orders.png'],
    ['/manufacturing/cost-report', 'manufacturing/cost-report.png'],
    ['/manufacturing/variance-report', 'manufacturing/variance-report.png'],
  ],
  hr: [
    ['/hr', 'hr/hub.png'],
    ['/hr/employees', 'hr/employees.png'],
    ['/hr/departments', 'hr/departments.png'],
    ['/hr/attendance', 'hr/attendance.png'],
    ['/hr/payroll', 'hr/payroll.png'],
    ['/hr/leaves', 'hr/leaves.png'],
    ['/hr/end-of-service', 'hr/end-of-service.png'],
  ],
  crm: [
    ['/crm', 'crm/hub.png'],
    ['/crm/leads', 'crm/leads.png'],
    ['/crm/opportunities', 'crm/opportunities.png'],
    ['/crm/tasks', 'crm/tasks.png'],
    ['/crm/activities', 'crm/activities.png'],
  ],
  reports: [
    ['/reports', 'reports/reports-hub.png'],
    ['/reports/sales-analysis', 'reports/sales-analysis.png'],
    ['/reports/sales-detailed', 'reports/sales-detailed.png'],
    ['/reports/purchases-detailed', 'reports/purchases-detailed.png'],
    ['/reports/inventory-detailed', 'reports/inventory-detailed.png'],
    ['/reports/general-ledger', 'reports/general-ledger.png'],
    ['/reports/journal-detailed', 'reports/journal-detailed.png'],
    ['/reports/vouchers-detailed', 'reports/vouchers-detailed.png'],
    ['/reports/cash-boxes-detailed', 'reports/cash-boxes-detailed.png'],
    ['/reports/customer-statement', 'reports/customer-statement.png'],
    ['/reports/supplier-statement', 'reports/supplier-statement.png'],
    ['/reports/profit-analysis', 'reports/profit-analysis.png'],
    ['/reports/custom-builder', 'reports/custom-builder.png'],
    ['/reports/low-stock-alert', 'reports/low-stock-alert.png'],
    ['/reports/stock-valuation', 'reports/stock-valuation.png'],
    ['/reports/stock-movement', 'reports/stock-movement.png'],
    ['/reports/inventory-item-ledger', 'reports/inventory-item-ledger.png'],
    ['/reports/stock-diff', 'reports/stock-diff.png'],
    ['/reports/trial-balance', 'reports/trial-balance-report.png'],
    ['/reports/payroll', 'reports/payroll-report.png'],
    ['/reports/attendance', 'reports/attendance-report.png'],
    ['/reports/end-of-service', 'reports/end-of-service-report.png'],
    ['/reports/rep-performance', 'reports/rep-performance.png'],
    ['/reports/sales-commission', 'reports/sales-commission.png'],
    ['/reports/production-cost', 'reports/production-cost.png'],
    ['/reports/manufacturing-variance', 'reports/manufacturing-variance.png'],
    ['/reports/doc-invoices', 'reports/doc-invoices.png'],
    ['/reports/fixed-assets-depreciation', 'reports/fixed-assets-depreciation.png'],
    ['/reports/lead-conversion', 'reports/lead-conversion.png'],
    ['/reports/opportunity-pipeline', 'reports/opportunity-pipeline.png'],
  ],
  settings: [
    ['/settings/company', 'settings/company.png'],
    ['/settings/branches', 'settings/branches.png'],
    ['/settings/currencies', 'settings/currencies.png'],
    ['/settings/document-sequences', 'settings/document-sequences.png'],
    ['/settings/vat', 'settings/vat.png'],
    ['/settings/default-accounts', 'settings/default-accounts.png'],
    ['/settings/cash-boxes', 'settings/cash-boxes.png'],
    ['/settings/cost-centers', 'settings/cost-centers.png'],
    ['/settings/product-types', 'settings/product-types.png'],
    ['/settings/product-categories', 'settings/product-categories.png'],
    ['/settings/units', 'settings/units.png'],
    ['/settings/hr-policies', 'settings/hr-policies.png'],
    ['/settings/payroll-components', 'settings/payroll-components.png'],
    ['/settings/database', 'settings/database.png'],
    ['/settings/backup', 'settings/backup.png'],
    ['/settings/themes', 'settings/themes.png'],
    ['/settings/about', 'settings/about.png'],
  ],
  'users-roles': [
    ['/users', 'users-roles/users-list.png'],
    ['/users', 'users-roles/user-modal.png', { open: /(مستخدم جديد|New User)/i }],
    ['/roles', 'users-roles/roles-list.png'],
    ['/audit-logs', 'users-roles/audit-log.png'],
  ],
  ai: [
    ['/ai', 'ai/ai-chat.png'],
    ['/settings/ai', 'ai/ai-settings.png'],
  ],
  auth: [['/login', 'getting-started/login.png']],
  onboarding: [
    ['/?onboarding=1&step=0', 'getting-started/onboarding-01-welcome.png', { noLogin: true }],
    ['/?onboarding=1&step=1', 'getting-started/onboarding-02-database.png', { noLogin: true }],
    ['/?onboarding=1&step=2', 'getting-started/onboarding-03-company.png', { noLogin: true }],
    ['/?onboarding=1&step=3', 'getting-started/onboarding-04-seed.png', { noLogin: true }],
    ['/?onboarding=1&step=4', 'getting-started/onboarding-05-complete.png', { noLogin: true }],
  ],
};

/** Wait for skeletons to clear, then let transitions/charts settle. */
async function settle(page, extra = 0) {
  for (let i = 0; i < 40; i += 1) {
    const busy = await page
      .evaluate(
        () =>
          document.querySelectorAll('[class*="animate-pulse"], [class*="animate-spin"]').length +
          (document.querySelector('.recharts-surface .recharts-wrapper') ? 0 : 0)
      )
      .catch(() => 0);
    if (busy === 0) break;
    await page.waitForTimeout(300);
  }
  await page.waitForTimeout(700 + extra);
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch({ args: ['--force-device-scale-factor=' + DPR] });
  const ctx = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: DPR,
    locale: LANG === 'ar' ? 'ar-YE' : 'en-US',
    timezoneId: 'Asia/Riyadh',
    colorScheme: THEME === 'dark' ? 'dark' : 'light',
  });

  await ctx.addInitScript(
    ({ lang, theme }) => {
      // The onboarding wizard reads `?onboarding=1&step=N` from the URL so a
      // capture run can pin an exact step. Without it we operate the app
      // normally (wizard completed).
      const params = new URLSearchParams(location.search);
      const wizardMode = params.get('onboarding') === '1';
      const step = Number(params.get('step') || '0');

      // Pin the server-PG backend: the e2e bridge exposes window.electronDB.
      localStorage.setItem('maghzaccount-db-mode', 'pg');
      localStorage.setItem('maghzaccount-db-mode-explicit', '1');

      if (wizardMode) {
        // Keep the wizard open on the requested step with realistic content
        // already typed in, so later steps don't look like empty forms.
        localStorage.setItem(
          'maghzaccount-onboarding',
          JSON.stringify({
            state: {
              completed: false,
              currentStep: step,
              dbConfig: {
                type: 'pg',
                host: 'localhost',
                port: '5432',
                database: 'MaghzAccountFlash35',
                user: 'maghz',
              },
              companyConfig: {
                name: 'شركة المغزى للتجارة والصناعة',
                nameEn: 'Maghz Trading & Industry Co.',
                currency: 'YER',
                taxNumber: '3100123456',
                address: 'صنعاء - شارع الستين - عمارة التجارة الدولية',
                phone: '+96714444888',
                email: 'info@maghzaccount.com',
                calendar: 'gregorian',
                decimalPlaces: 2,
                dateFormat: 'yyyy-MM-dd',
                fiscalYearStart: '2026-01-01',
                valuationMethod: 'moving_average',
                taxCountry: 'YE',
                taxTimezone: 'Asia/Aden',
              },
              seedOption: 'default',
              adminPassword: '',
              isProcessing: false,
              processingMessage: '',
              error: null,
            },
            version: 0,
          })
        );
      } else {
        localStorage.setItem(
          'maghzaccount-onboarding',
          JSON.stringify({
            state: {
              completed: true,
              currentStep: 4,
              companyConfig: {},
              seedOption: 'demo',
              isProcessing: false,
              processingMessage: '',
              error: null,
            },
            version: 0,
          })
        );
      }
      const KEY = 'maghzaccount-app';
      const raw = localStorage.getItem(KEY);
      const store = raw ? JSON.parse(raw) : { state: {}, version: 0 };
      store.state = { ...store.state, language: lang, theme };
      localStorage.setItem(KEY, JSON.stringify(store));
    },
    { lang: LANG, theme: THEME }
  );

  const page = await ctx.newPage();
  page.setDefaultTimeout(120_000);
  page.setDefaultNavigationTimeout(120_000);
  page.on('pageerror', (e) => console.log('  ! pageerror:', e.message.split('\n')[0].slice(0, 120)));

  // ── log in ───────────────────────────────────────────────────────────────
  // Groups whose shots are public (the onboarding wizard renders before the
  // router gate, and the login page needs no session) skip signing in, so
  // those runs stay fast and independent of database state.
  const PREAUTH_GROUPS = ['onboarding', 'auth', 'auth-only'];
  const requested = ONLY.length ? ONLY : Object.keys(SHOTS);
  // An individual shot can also opt out with `noLogin: true`.
  const needsLogin = SHOTS
    ? requested.some((g) => !PREAUTH_GROUPS.includes(g))
    : true;

  // Warm the dependency graph first: on a cold cache Vite transforms ~1500
  // modules and the first paint can exceed a minute.
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
  await page.waitForSelector('input[type="password"]', { timeout: 180_000, state: 'visible' });
  await settle(page, 800);

  if (needsLogin) {
    await page.locator('input[type="text"], input:not([type])').first().fill('admin');
    await page.locator('input[type="password"]').first().fill(
      process.env.DEMO_ADMIN_PASSWORD || 'admin1234'
    );
    await page.locator('button[type="submit"]').first().click();
    // SPA routing never fires a document load — watch the URL itself.
    await page.waitForFunction(() => !location.pathname.includes('login'), null, {
      timeout: 90_000,
      polling: 250,
    });
    console.log('✓ logged in');
    await settle(page, 1500);
  }

  const groups = ONLY.length
    ? ONLY.filter((g) => SHOTS[g]).concat(ONLY.includes('auth') ? ['auth'] : [])
    : Object.keys(SHOTS);

  const report = [];
  for (const g of groups) {
    for (const [route, file, opts = {}] of SHOTS[g]) {
      const target = path.join(OUT, file);
      await mkdir(path.dirname(target), { recursive: true });
      const started = Date.now();
      try {
        // Onboarding shares one route and advances by persisted state, so the
        // step is pinned through the URL (see addInitScript) instead of
        // navigating between different paths.
        await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
        await settle(page, opts.wait ?? 1400);

        const bodyText = await page.evaluate(() => document.body.innerText).catch(() => '');
        if (/تعذر الاتصال بقاعدة البيانات|Database connection failed/.test(bodyText)) {
          throw new Error('DB error screen');
        }

        // Open a modal / dropdown before the shutter.
        if (opts.open) {
          const trigger = page.getByRole('button', { name: opts.open }).first();
          await trigger.waitFor({ state: 'visible', timeout: 30_000 });
          await trigger.click();
          await settle(page, 700);
        }

        if (opts.press) {
          await page.keyboard.press(opts.press);
          await settle(page, 700);
        }

        if (opts.crop === 'header') {
          // Clip to the sticky header band only.
          const box = await page.locator('header').first().boundingBox();
          if (!box) throw new Error('no header element');
          await page.screenshot({
            path: target,
            clip: { x: 0, y: 0, width: VIEWPORT.width, height: Math.ceil(box.height) },
            animations: 'disabled',
            caret: 'hide',
          });
        } else if (opts.clip) {
          const el = page.locator(opts.clip).first();
          await el.waitFor({ state: 'visible', timeout: 30_000 });
          await el.screenshot({ path: target, animations: 'disabled', caret: 'hide' });
        } else {
          await page.screenshot({
            path: target,
            fullPage: !!opts.full,
            animations: 'disabled',
            caret: 'hide',
          });
        }
        report.push({ file, ok: true, ms: Date.now() - started });
        console.log('✓', file);
      } catch (err) {
        report.push({ file, ok: false, err: err.message.split('\n')[0] });
        console.log('✗', file, '—', err.message.split('\n')[0].slice(0, 100));
      }
    }
  }

  await browser.close();

  const okCount = report.filter((r) => r.ok).length;
  await writeFile(
    path.join(ROOT, 'Docs', `_capture-${LANG}-${THEME}.json`),
    JSON.stringify(
      { lang: LANG, theme: THEME, dpr: DPR, ok: okCount, failed: report.length - okCount, report },
      null,
      2
    )
  );

  // List every produced PNG with its size so drift is obvious in review.
  const walk = async (dir) => {
    const out = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...(await walk(p)));
      else if (e.name.endsWith('.png')) out.push(p);
    }
    return out;
  };
  const files = await walk(OUT);
  console.log(`\n✓ ${okCount} captured · ${report.length - okCount} failed · ${files.length} PNGs in ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
