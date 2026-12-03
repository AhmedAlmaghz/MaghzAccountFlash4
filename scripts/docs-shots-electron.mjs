/**
 * docs-shots-electron.mjs — Documentation screenshots captured from the REAL
 * Electron build (dist/ + electron/main.js) against the live PostgreSQL demo DB.
 *
 * Why Electron instead of a browser + dev server: the shipped desktop shell is
 * what the user guide documents, so the chrome, fonts, RTL and print surfaces
 * are byte-identical to what a customer sees.
 *
 * Usage:
 *   node scripts/docs-shots-electron.mjs [group ...]
 *   node scripts/docs-shots-electron.mjs --lang=en --theme=dark
 */
import { _electron as electron } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(import.meta.dirname, '..');

const argv = process.argv.slice(2);
const flags = Object.fromEntries(
  argv.filter((a) => a.startsWith('--')).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? 'true'];
  })
);
const only = argv.filter((a) => !a.startsWith('--'));

const LANG = flags.lang ?? 'ar';
const THEME = flags.theme ?? 'light';
const SCALE = Number(flags.scale ?? 1);
const OUT = path.resolve(ROOT, 'Docs', LANG, 'assets');

/** [route, outputFile, readyMarker] */
const SHOTS = {
  interface: [
    ['/', 'reports/dashboard.png', null],
    ['/accounting/chart', 'interface/sidebar.png', null],
  ],
  accounting: [
    ['/accounting/chart', 'accounting/chart-of-accounts.png', null],
    ['/accounting/journal', 'accounting/journal-entries.png', null],
    ['/accounting/journal/new', 'accounting/journal-entry-editor.png', null],
    ['/accounting/trial', 'accounting/trial-balance.png', null],
    ['/accounting/balance', 'accounting/balance-sheet.png', null],
    ['/accounting/profit', 'accounting/income-statement.png', null],
    ['/accounting/cashflow', 'accounting/cash-flow.png', null],
    ['/accounting/ledger', 'accounting/ledger.png', null],
    ['/accounting/receipt-vouchers', 'accounting/receipt-vouchers.png', null],
    ['/accounting/payment-vouchers', 'accounting/payment-vouchers.png', null],
    ['/accounting/fixed-assets', 'accounting/fixed-assets.png', null],
    ['/accounting/year-end', 'accounting/year-end.png', null],
  ],
  inventory: [
    ['/inventory/products', 'inventory/products.png', null],
    ['/inventory/warehouses', 'inventory/warehouses.png', null],
    ['/inventory/stock', 'inventory/stock.png', null],
    ['/inventory/transactions', 'inventory/transactions.png', null],
    ['/inventory/adjustments', 'inventory/adjustments.png', null],
  ],
  sales: [
    ['/sales', 'sales/hub.png', null],
    ['/sales/customers', 'sales/customers.png', null],
    ['/sales/invoices', 'sales/invoices.png', null],
    ['/sales/invoices/new', 'sales/invoice-editor.png', null],
    ['/sales/quotations', 'sales/quotations.png', null],
    ['/sales/returns', 'sales/returns.png', null],
  ],
  purchases: [
    ['/purchases', 'purchases/hub.png', null],
    ['/purchases/suppliers', 'purchases/suppliers.png', null],
    ['/purchases/invoices', 'purchases/invoices.png', null],
    ['/purchases/orders', 'purchases/orders.png', null],
    ['/purchases/returns', 'purchases/returns.png', null],
  ],
  pos: [
    ['/pos', 'pos/terminal.png', null],
    ['/pos/shifts', 'pos/shifts.png', null],
    ['/pos/reports', 'pos/reports.png', null],
    ['/pos/settings', 'pos/settings.png', null],
  ],
  manufacturing: [
    ['/manufacturing', 'manufacturing/hub.png', null],
    ['/manufacturing/bom', 'manufacturing/bom.png', null],
    ['/manufacturing/work-orders', 'manufacturing/work-orders.png', null],
    ['/manufacturing/cost-report', 'manufacturing/cost-report.png', null],
    ['/manufacturing/variance-report', 'manufacturing/variance-report.png', null],
  ],
  hr: [
    ['/hr', 'hr/hub.png', null],
    ['/hr/employees', 'hr/employees.png', null],
    ['/hr/departments', 'hr/departments.png', null],
    ['/hr/attendance', 'hr/attendance.png', null],
    ['/hr/payroll', 'hr/payroll.png', null],
    ['/hr/leaves', 'hr/leaves.png', null],
    ['/hr/end-of-service', 'hr/end-of-service.png', null],
  ],
  crm: [
    ['/crm', 'crm/hub.png', null],
    ['/crm/leads', 'crm/leads.png', null],
    ['/crm/opportunities', 'crm/opportunities.png', null],
    ['/crm/tasks', 'crm/tasks.png', null],
    ['/crm/activities', 'crm/activities.png', null],
  ],
  reports: [
    ['/reports', 'reports/reports-hub.png', null],
    ['/reports/sales-analysis', 'reports/sales-analysis.png', null],
    ['/reports/sales-detailed', 'reports/sales-detailed.png', null],
    ['/reports/purchases-detailed', 'reports/purchases-detailed.png', null],
    ['/reports/inventory-detailed', 'reports/inventory-detailed.png', null],
    ['/reports/general-ledger', 'reports/general-ledger.png', null],
    ['/reports/journal-detailed', 'reports/journal-detailed.png', null],
    ['/reports/vouchers-detailed', 'reports/vouchers-detailed.png', null],
    ['/reports/cash-boxes-detailed', 'reports/cash-boxes-detailed.png', null],
    ['/reports/customer-statement', 'reports/customer-statement.png', null],
    ['/reports/supplier-statement', 'reports/supplier-statement.png', null],
    ['/reports/profit-analysis', 'reports/profit-analysis.png', null],
    ['/reports/custom-builder', 'reports/custom-builder.png', null],
    ['/reports/low-stock-alert', 'reports/low-stock-alert.png', null],
    ['/reports/stock-valuation', 'reports/stock-valuation.png', null],
    ['/reports/stock-movement', 'reports/stock-movement.png', null],
    ['/reports/inventory-item-ledger', 'reports/inventory-item-ledger.png', null],
    ['/reports/stock-diff', 'reports/stock-diff.png', null],
    ['/reports/trial-balance', 'reports/trial-balance-report.png', null],
    ['/reports/payroll', 'reports/payroll-report.png', null],
    ['/reports/attendance', 'reports/attendance-report.png', null],
    ['/reports/end-of-service', 'reports/end-of-service-report.png', null],
    ['/reports/rep-performance', 'reports/rep-performance.png', null],
    ['/reports/sales-commission', 'reports/sales-commission.png', null],
    ['/reports/production-cost', 'reports/production-cost.png', null],
    ['/reports/manufacturing-variance', 'reports/manufacturing-variance.png', null],
    ['/reports/doc-invoices', 'reports/doc-invoices.png', null],
    ['/reports/fixed-assets-depreciation', 'reports/fixed-assets-depreciation.png', null],
    ['/reports/lead-conversion', 'reports/lead-conversion.png', null],
    ['/reports/opportunity-pipeline', 'reports/opportunity-pipeline.png', null],
  ],
  settings: [
    ['/settings/company', 'settings/company.png', null],
    ['/settings/branches', 'settings/branches.png', null],
    ['/settings/currencies', 'settings/currencies.png', null],
    ['/settings/document-sequences', 'settings/document-sequences.png', null],
    ['/settings/vat', 'settings/vat.png', null],
    ['/settings/default-accounts', 'settings/default-accounts.png', null],
    ['/settings/cash-boxes', 'settings/cash-boxes.png', null],
    ['/settings/cost-centers', 'settings/cost-centers.png', null],
    ['/settings/product-types', 'settings/product-types.png', null],
    ['/settings/product-categories', 'settings/product-categories.png', null],
    ['/settings/units', 'settings/units.png', null],
    ['/settings/hr-policies', 'settings/hr-policies.png', null],
    ['/settings/payroll-components', 'settings/payroll-components.png', null],
    ['/settings/database', 'settings/database.png', null],
    ['/settings/backup', 'settings/backup.png', null],
    ['/settings/themes', 'settings/themes.png', null],
    ['/settings/about', 'settings/about.png', null],
  ],
  'users-roles': [
    ['/users', 'users-roles/users-list.png', null],
    ['/roles', 'users-roles/roles-list.png', null],
    ['/audit-logs', 'users-roles/audit-log.png', null],
  ],
  ai: [
    ['/ai', 'ai/ai-chat.png', null],
    ['/settings/ai', 'ai/ai-settings.png', null],
  ],
};

async function settle(page, ms = 1400) {
  await page.waitForTimeout(ms);
  // Wait until no skeleton shimmer remains, then let charts animate.
  for (let i = 0; i < 24; i += 1) {
    const skeletons = await page
      .evaluate(() => document.querySelectorAll('[class*="animate-pulse"]').length)
      .catch(() => 0);
    if (skeletons === 0) break;
    await page.waitForTimeout(400);
  }
  await page.waitForTimeout(900);
}

async function main() {
  const groups = only.length ? only : Object.keys(SHOTS);

  // ── Boot the real desktop app ────────────────────────────────────────────
  const app = await electron.launch({
    args: [path.join(ROOT, 'electron/main.js')],
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: 'production', ELECTRON_ENABLE_LOGGING: '0' },
  });
  const win = await app.firstWindow({ timeout: 60_000 });
  await win.waitForLoadState('domcontentloaded');

  const setPrefs = async () => {
    await win.evaluate(
      async ({ lang, theme, scale }) => {
        const KEY = 'maghzaccount-app';
        const raw = localStorage.getItem(KEY);
        const store = raw ? JSON.parse(raw) : { state: {}, version: 0 };
        store.state = { ...store.state, language: lang, theme };
        localStorage.setItem(KEY, JSON.stringify(store));
        localStorage.setItem('maghz-locale', lang);
        document.documentElement.lang = lang;
        document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
        document.documentElement.classList.toggle('dark', theme === 'dark');
        // Playwright deviceScaleFactor is fixed before load; emulate crispness
        // by zooming the web contents from CSS instead of resampling pixels.
        document.documentElement.style.zoom = String(scale);
      },
      { lang: LANG, theme: THEME, scale: SCALE }
    );
  };

  await setPrefs();
  await win.reload({ waitUntil: 'domcontentloaded' });

  // ── Log in (demo admin) ──────────────────────────────────────────────────
  const isLogin = await win
    .locator('input[type="password"]')
    .first()
    .isVisible()
    .catch(() => false);
  if (isLogin) {
    const user = win.locator('input').first();
    await user.fill(process.env.DEMO_ADMIN_USER || 'admin');
    await win.locator('input[type="password"]').first().fill(process.env.DEMO_ADMIN_PASSWORD || 'admin1234');
    await win.locator('button[type="submit"]').first().click();
    await win.waitForFunction(() => !location.hash.includes('login'), null, { timeout: 60_000 });
    console.log('✓ logged in');
  }
  await setPrefs();
  await settle(win, 2500);

  let ok = 0;
  let missing = 0;
  for (const g of groups) {
    for (const [route, file] of SHOTS[g] ?? []) {
      const target = path.join(OUT, file);
      await mkdir(path.dirname(target), { recursive: true });
      try {
        await win.evaluate((r) => {
          location.hash = '#' + r;
        }, route);
        await settle(win, 1800);
        // Full window, including the app chrome — that is what the guide shows.
        await win.screenshot({ path: target, animations: 'disabled' });
        console.log('✓', file);
        ok += 1;
      } catch (err) {
        console.log('✗', file, '-', err.message.split('\n')[0]);
        missing += 1;
      }
    }
  }

  await writeFile(
    path.join(OUT, '..', `_shots-${LANG}-${THEME}.json`),
    JSON.stringify({ lang: LANG, theme: THEME, ok, missing, at: new Date().toISOString() }, null, 2)
  );
  await app.close();
  console.log(`\nDone: ${ok} captured, ${missing} failed → ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
