/**
 * docs-wire-reports.mjs — Embeds every report screenshot into the page that
 * explains the report it shows.
 *
 * Why they were orphaned: `scripts/docs-capture.mjs` captures all 31 reports
 * into `assets/reports/`, but the rewritten pages embedded only
 * `reports-hub.png` and `custom-builder.png`. Twenty-seven real screens
 * (149 KB – 450 KB, all 3200x2000, distinct hashes) were dead weight, so the
 * guide described reports it never showed.
 *
 * The first attempt put them on the reports hub. That was the wrong shape:
 * 25 figures on one index page came to 6.8 MB against a site-wide median of
 * 0.45 MB — and an `<Accordion>` does not defer an `<img>`, so collapsing them
 * changed nothing about the transfer. An index page should stay an index; the
 * figure belongs where the reader meets the concept. A reader learning journal
 * entries is in the accounting chapter, not in a screenshot gallery.
 *
 * So: the hub keeps exactly one lead figure per catalog section (to show the
 * shape of a report), and every individual report is documented, with its
 * screenshot, on the module page that owns it.
 *
 * Every anchor below was read from the actual files, in both languages. If a
 * heading is renamed the script reports it and changes nothing.
 *
 * Idempotent: an image path already present in a page is skipped.
 *
 * Usage: node scripts/docs-wire-reports.mjs [--dry]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const DRY = process.argv.includes('--dry');

const HUB_PAGE = '14-reports/02-reports-hub.md';

/**
 * The hub shows one representative figure per section — enough to convey the
 * shape of a report without turning an index into a gallery.
 * Row: [ "EN heading|AR heading", image, EN caption, AR caption ]
 */
const SECTION_FIGURES = [
  ['### Finance (10)|### المالية (10)', 'reports/trial-balance-report.png',
    'Trial balance — every account with its debit, credit, and balance',
    'ميزان المراجعة — كل حساب بمدينه ودائنه ورصيده'],
  ['### Sales (4)|### المبيعات (4)', 'reports/rep-performance.png',
    'Rep performance — reps compared by revenue, count, and achievement rate',
    'أداء المندوبين — مقارنة بالإيراد والعدد ونسبة الإنجاز'],
  ['### Purchases (1)|### المشتريات (1)', 'reports/purchases-detailed.png',
    'Detailed purchases — purchase invoice lines, suppliers, and prices',
    'المشتريات المفصّلة — سطور فواتير الشراء والموردون والأسعار'],
  ['### Inventory (7)|### المخازن (7)', 'reports/stock-movement.png',
    'Stock movement — every in and out per item and warehouse',
    'حركة المخزون — كل وارد وصادر لكل صنف ومخزن'],
  ['### Manufacturing (2)|### التصنيع (2)', 'reports/production-cost.png',
    'Production cost — materials, labour, and overhead per finished batch',
    'كلفة الإنتاج — المواد والعمل والتكاليف غير المباشرة لكل دفعة تامة'],
  ['### Human resources (3)|### الموارد البشرية (3)', 'reports/attendance-report.png',
    'Attendance report — presence, absence, and lateness per employee',
    'تقرير الحضور — الحضور والغياب والتأخير لكل موظف'],
  ['### Customer relations (2)|### علاقات العملاء (2)', 'reports/opportunity-pipeline.png',
    'Opportunity pipeline — open opportunities by stage and expected value',
    'مسار الفرص — الفرص المفتوحة بحسب المرحلة والقيمة المتوقعة'],
];

/**
 * Every remaining report, placed where the reader meets the concept.
 * Row: [ page, "EN anchor|AR anchor", image, EN caption, AR caption ]
 */
const PAGE_FIGURES = [
  // ── Accounting ─────────────────────────────────────────────────────────
  ['06-accounting/02-journal-entries.md', '## The list: what you see and how to filter|## القائمة: ماذا ترى وكيف تفلتر',
    'reports/journal-detailed.png',
    'Detailed journals — every journal line with account, debit, credit, and reference',
    'القيود المفصّلة — كل سطر قيد بالحساب والمدين والدائن والمرجع'],
  ['06-accounting/03-vouchers.md', '## The list and export|## القائمة والتصدير',
    'reports/vouchers-detailed.png',
    'Detailed vouchers — receipt and payment vouchers with their full details',
    'السندات المفصّلة — سندات القبض والصرف بتفاصيلها الكاملة'],
  ['06-accounting/04-financial-reports.md', '## Trial balance — the snapshot of the books|## ميزان المراجعة — صورة الدفاتر',
    'reports/trial-balance-report.png',
    'Trial balance — every account with its debit, credit, and balance',
    'ميزان المراجعة — كل حساب بمدينه ودائنه ورصيده'],
  ['06-accounting/04-financial-reports.md', '## Ledger — the finest level|## دفتر الحساب — أدق مستوى',
    'reports/general-ledger.png',
    'General ledger — every movement on the accounts with a running balance',
    'الأستاذ العام — كل حركة على الحسابات مع رصيد جارٍ'],
  ['06-accounting/06-year-end-assets.md', '## Fixed assets — from expense to asset|## الأصول الثابتة — من مصروف إلى أصل',
    'reports/fixed-assets-depreciation.png',
    'Asset depreciation — the straight-line schedule under IAS 16',
    'إهلاك الأصول — الجدول بالقسط الثابت وفق IAS 16'],
  ['06-accounting/04-financial-reports.md', '## Income statement — the period|## قائمة الدخل — الفترة',
    'reports/profit-analysis.png',
    'Profit analysis — profitability by product and period, built from actual invoices',
    'تحليل الأرباح — الربحية بحسب الصنف والفترة، مبنية من الفواتير الفعلية'],

  // ── Settings ───────────────────────────────────────────────────────────
  ['04-settings/05-classifications.md', '## 4. Cash boxes|## 4. صناديق النقد',
    'reports/cash-boxes-detailed.png',
    'Detailed cash boxes — movement and balance for every cash box',
    'الصناديق المفصّلة — الحركة والرصيد لكل صندوق'],
  ['04-settings/index.md', '## Settings page index|## فهرس صفحات الإعدادات',
    'settings/about.png',
    'About — version, build channel, and the manual update check',
    'حول — الإصدار وقناة البناء وفحص التحديث اليدوي'],

  // ── Sales ──────────────────────────────────────────────────────────────
  ['08-sales/02-invoices.md', '## The list|## القائمة',
    'reports/sales-detailed.png',
    'Detailed sales — every invoice line with item, quantity, price, and tax',
    'المبيعات المفصّلة — كل سطر فاتورة بالصنف والكمية والسعر والضريبة'],
  ['08-sales/02-invoices.md', '## Printing and detailed view|## الطباعة والعرض التفصيلي',
    'reports/doc-invoices.png',
    'Invoice details — the document-level statement of every invoice',
    'تفاصيل الفواتير — كشف على مستوى المستند لكل فاتورة'],
  ['08-sales/01-customers.md', '## The balance equation|## معادلة الرصيد',
    'reports/customer-statement.png',
    'Customer statement — balances with receivables aging 0-30 / 31-60 / 61-90 / 90+',
    'كشف العميل — الأرصدة مع أعمار الذمم 0-30 / 31-60 / 61-90 / 90+'],
  ['08-sales/index.md', '## Related reports|## التقارير المرتبطة',
    'reports/sales-analysis.png',
    'Sales analysis — period revenue broken down by customer and product',
    'تحليل المبيعات — إيراد الفترة موزّعاً على العميل والصنف'],
  ['08-sales/index.md', '## Module pages|## صفحات الوحدة',
    'reports/sales-commission.png',
    'Commissions — rep commissions computed from invoices',
    'العمولات — عمولات المندوبين محسوبة من الفواتير'],

  // ── Purchases ──────────────────────────────────────────────────────────
  ['09-purchases/01-suppliers.md', '## Supplier settlement|## سداد الموردين',
    'reports/supplier-statement.png',
    'Supplier statement — balances with payables aging',
    'كشف المورد — الأرصدة مع أعمار الدائنين'],
  ['09-purchases/02-invoices-orders.md', '## Purchase invoice — the list|## فاتورة الشراء — القائمة',
    'reports/purchases-detailed.png',
    'Detailed purchases — purchase invoice lines, suppliers, and prices',
    'المشتريات المفصّلة — سطور فواتير الشراء والموردون والأسعار'],

  // ── Inventory ──────────────────────────────────────────────────────────
  ['07-inventory/02-warehouses-stock.md', '## Stock movements screen|## شاشة حركات المخزون',
    'reports/stock-movement.png',
    'Stock movement — every in and out per item and warehouse',
    'حركة المخزون — كل وارد وصادر لكل صنف ومخزن'],
  ['07-inventory/02-warehouses-stock.md', '## Stock screen — live balances|## شاشة المخزون — الأرصدة الحية',
    'reports/inventory-detailed.png',
    'Detailed inventory — the full item list with quantities and values',
    'المخزون المفصّل — قائمة الأصناف الكاملة بالكميات والقيم'],
  ['07-inventory/01-products.md', '## Product details window|## نافذة تفاصيل المنتج',
    'reports/inventory-item-ledger.png',
    'Item ledger — one item’s movements with a running quantity and balance',
    'أستاذ الصنف — حركات صنف واحد بكمية ورصيد جاريين'],
  ['07-inventory/03-adjustments.md', '## Preview and print|## المعاينة والطباعة',
    'reports/stock-diff.png',
    'Stock difference — the gap between system quantity and the counted quantity',
    'فرق المخزون — الفرق بين كمية النظام والكمية المعدودة'],
  ['07-inventory/index.md', '## Related reports|## التقارير المرتبطة',
    'reports/low-stock-alert.png',
    'Low stock alert — items that fell to or below their reorder point',
    'تنبيه المخزون المنخفض — الأصناف التي بلغت حدّ إعادة الطلب أو دونه'],
  ['07-inventory/04-valuation.md', '## The three methods in one table|## الطرق الثلاث في جدول واحد',
    'reports/stock-valuation.png',
    'Stock valuation — quantity, unit cost, and value per item at a date',
    'تقييم المخزون — الكمية وتكلفة الوحدة والقيمة لكل صنف في تاريخ'],

  // ── Manufacturing ──────────────────────────────────────────────────────
  ['11-manufacturing/index.md', '## Reports|## التقارير',
    'reports/manufacturing-variance.png',
    'Manufacturing variance — the gap between standard cost and actual cost per work order',
    'انحراف التصنيع — الفرق بين التكلفة المعيارية والفعلية لكل أمر تشغيل'],
  ['11-manufacturing/index.md', '## Completion — delivering finished goods and cost|## الإكمال — توريد المنتج التام والكلفة',
    'reports/production-cost.png',
    'Production cost — materials, labour, and overhead per finished batch',
    'كلفة الإنتاج — المواد والعمل والتكاليف غير المباشرة لكل دفعة تامة'],

  // ── Human resources ────────────────────────────────────────────────────
  ['12-hr/01-employees-attendance.md', '## Departments|## الأقسام',
    'hr/departments.png',
    'Departments — the department tree that drives reporting and filtering',
    'الأقسام — شجرة الأقسام التي تُبنى عليها التقارير والفلترة'],
  ['12-hr/01-employees-attendance.md', '## Leave|## الإجازات',
    'hr/leaves.png',
    'Leave — requests with type, dates, and approval status',
    'الإجازات — الطلبات بالنوع والتواريخ وحالة الموافقة'],
  ['12-hr/index.md', '## Related reports|## التقارير المرتبطة',
    'reports/attendance-report.png',
    'Attendance report — presence, absence, and lateness per employee',
    'تقرير الحضور — الحضور والغياب والتأخير لكل موظف'],
  ['12-hr/02-payroll-eos.md', '## End of service|## نهاية الخدمة',
    'reports/end-of-service-report.png',
    'End of service — the settlement computed for a leaving employee',
    'نهاية الخدمة — المستحقات المحسوبة للموظف المنتهية خدمته'],
  ['12-hr/02-payroll-eos.md', '## Payroll runs|## مسيرات الرواتب',
    'reports/payroll-report.png',
    'Payroll report — the run summary with gross, deductions, and net per employee',
    'تقرير الرواتب — ملخص المسير بالإجمالي والاستقطاعات والصافي لكل موظف'],

  // ── CRM ────────────────────────────────────────────────────────────────
  ['13-crm/index.md', '## Leads|## العملاء المحتملون (Leads)',
    'reports/lead-conversion.png',
    'Lead conversion — how many leads became opportunities, by source and rep',
    'تحويل العملاء المحتملين — كم عميلاً صار فرصة، بحسب المصدر والمندوب'],
  ['13-crm/index.md', '## CRM reports|## تقارير CRM',
    'reports/opportunity-pipeline.png',
    'Opportunity pipeline — open opportunities by stage and expected value',
    'مسار الفرص — الفرص المفتوحة بحسب المرحلة والقيمة المتوقعة'],
];

/** Build a heading matcher that tolerates CRLF (`\r` before the newline). */
function headingRe(anchor) {
  const escaped = anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // `[ \t]*\r?$` — docs are CRLF on disk; `[ \t]*$` alone never matches.
  return new RegExp(`^${escaped}[ \\t]*\\r?$`, 'm');
}

/**
 * Where a figure belongs inside its section: after the last fenced block
 * (mermaid/table), otherwise the end of the section — then advanced past any
 * blank lines so the block lands on a clean boundary.
 *
 * Inserting immediately after the heading was wrong: several figures stacked
 * in reverse order and glued themselves to the following heading.
 */
function insertPoint(text, match) {
  const after = match.index + match[0].length;
  const rest = text.slice(after);

  // The section ends at the next heading of the SAME or higher level. Using a
  // fixed `## ` test put every `### ` subsection's figures at the end of the
  // whole parent section instead of inside their own subsection.
  const level = (match[0].match(/^#+/) || ['##'])[0].length;
  const breakRe = new RegExp(`^#{1,${level}} `, 'm');
  const nextHeading = breakRe.exec(rest);
  const end = nextHeading ? after + nextHeading.index : text.length;
  const section = text.slice(after, end);

  const fences = [...section.matchAll(/^```[\s\S]*?^```[ \t]*\r?$/gm)];
  let at = fences.length
    ? after + fences[fences.length - 1].index + fences[fences.length - 1][0].length
    : end;

  while (at < text.length && (text[at] === '\n' || text[at] === '\r')) at++;
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  if (lineStart !== at) {
    const nl = text.indexOf('\n', at);
    at = nl === -1 ? text.length : nl + 1;
  }
  return at;
}

function resolvePrefix(page) {
  return page.split('/').length - 1 === 0 ? 'assets' : '../assets';
}

/** Insert `block` at the end of the section identified by `anchor`. */
function applyBlock(text, anchor, block) {
  const m = headingRe(anchor).exec(text);
  if (!m) return null;
  const at = insertPoint(text, m);
  return text.slice(0, at) + block + text.slice(at);
}

const figure = (cap, imgPath) => `![${cap}](${imgPath})`;

/**
 * `insertPoint` already lands on the first character of the next line, and the
 * text before it ends with a `\n`. So the block must NOT open with its own
 * newlines — doing that produced two blank lines before and after every figure.
 */
const blockOf = (figs) => figs.join('\n\n') + '\n\n';

let applied = 0;
let skipped = 0;
let failed = 0;

// ── 1. One lead figure per section on the reports hub ────────────────────
for (const lang of ['en', 'ar']) {
  const file = path.join(ROOT, 'Docs', lang, HUB_PAGE);
  if (!fs.existsSync(file)) {
    console.log('! missing', file);
    failed++;
    continue;
  }

  let text = fs.readFileSync(file, 'utf8');
  const prefix = resolvePrefix(HUB_PAGE);

  for (const [anchors, img, capEn, capAr] of SECTION_FIGURES) {
    const imgPath = `${prefix}/${img}`;
    if (text.includes(imgPath)) {
      skipped++;
      continue;
    }
    const anchor = anchors.split('|')[lang === 'en' ? 0 : 1];
    const cap = lang === 'en' ? capEn : capAr;

    const next = applyBlock(text, anchor, blockOf([figure(cap, imgPath)]));
    if (next === null) {
      console.log(`! anchor missing in ${lang}/${HUB_PAGE}: "${anchor}"`);
      failed++;
      continue;
    }
    text = next;
    applied++;
    console.log(`${DRY ? '[dry] ' : ''}+ ${lang}/${HUB_PAGE} [${anchor}] ← ${img}`);
  }

  if (!DRY) fs.writeFileSync(file, text, 'utf8');
}

// ── 2. Everything else, on the module page that explains it ─────────────
for (const [page, anchors, img, capEn, capAr] of PAGE_FIGURES) {
  for (const lang of ['en', 'ar']) {
    const rel = `Docs/${lang}/${page}`;
    const file = path.join(ROOT, rel);
    if (!fs.existsSync(file)) {
      console.log('! missing', rel);
      failed++;
      continue;
    }

    let text = fs.readFileSync(file, 'utf8');
    const imgPath = `${resolvePrefix(page)}/${img}`;

    if (text.includes(imgPath)) {
      skipped++;
      continue;
    }

    const anchor = anchors.split('|')[lang === 'en' ? 0 : 1];
    const cap = lang === 'en' ? capEn : capAr;

    const next = applyBlock(text, anchor, blockOf([figure(cap, imgPath)]));
    if (next === null) {
      console.log(`! anchor missing in ${rel}: "${anchor}"`);
      failed++;
      continue;
    }
    if (!DRY) fs.writeFileSync(file, next, 'utf8');
    applied++;
    console.log(`${DRY ? '[dry] ' : ''}+ ${rel} ← ${img}`);
  }
}

console.log(`\napplied=${applied} already-present=${skipped} failed=${failed}`);
process.exit(failed === 0 ? 0 : 1);
