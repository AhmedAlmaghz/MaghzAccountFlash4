import type {
  ChatChartSpec,
  ChatReportColumn,
  ChatReportData,
} from '../types';

/**
 * reportData — deterministic derivation of a structured report payload from
 * a raw read-tool result (pure, no IO).
 *
 * Problem it fixes: tool outcomes reached the user ONLY as a truncated text
 * summary inside ToolCallCard (max-h-64 scroll box, pipe tables rebuilt from
 * strings) — no chart, no print, no PDF, and "full" reports were cut at 200
 * chars/row. The assistant reply then re-typed numbers in prose (drift risk).
 *
 * This module converts the SAME result object into bounded structured data:
 * columns (Arabic labels where known), ≤200 rows, KPI summary lines from
 * scalar stats, column totals, and a chart spec chosen by shape heuristics
 * (temporal → line/area, share/small → pie, otherwise bar). Numbers are
 * copied verbatim from the tool result — the model never authors them.
 */

const MAX_ROWS = 200;
const MAX_COLUMNS = 8;

const ARABIC_HEADERS: Record<string, string> = {
  name: 'الاسم', name_ar: 'الاسم', customerName: 'العميل', customer_name: 'العميل',
  supplierName: 'المورد', supplier_name: 'المورد', productName: 'الصنف', product_name: 'الصنف',
  code: 'الكود', phone: 'الهاتف', balance: 'الرصيد', total: 'الإجمالي', totalAmount: 'المبلغ',
  total_amount: 'المبلغ', amount: 'المبلغ', paidAmount: 'المدفوع', paid_amount: 'المدفوع',
  status: 'الحالة', date: 'التاريخ', invoiceNumber: 'رقم الفاتورة', invoice_number: 'رقم الفاتورة',
  quantity: 'الكمية', qty: 'الكمية', unitPrice: 'سعر الوحدة', unit_price: 'سعر الوحدة',
  email: 'البريد', createdAt: 'تاريخ الإنشاء', created_at: 'تاريخ الإنشاء',
  month: 'الشهر', period: 'الفترة', warehouseName: 'المستودع', warehouse_name: 'المستودع',
  revenue: 'الإيرادات', expenses: 'المصروفات', profit: 'الربح', netProfit: 'صافي الربح',
  net_profit: 'صافي الربح', count: 'العدد', invoiceCount: 'عدد الفواتير', invoice_count: 'عدد الفواتير',
  totalSales: 'إجمالي المبيعات', total_sales: 'إجمالي المبيعات',
  totalPurchases: 'إجمالي المشتريات', total_purchases: 'إجمالي المشتريات',
  totalRevenue: 'الإيرادات', total_revenue: 'الإيرادات',
  totalExpenses: 'المصروفات', total_expenses: 'المصروفات',
  totalOutstanding: 'المستحق', total_outstanding: 'المستحق',
  margin: 'هامش الربح', margin_pct: 'نسبة الهامش', share_pct: 'الحصة %', percent: 'النسبة %',
  deltaPct: 'التغير %', delta_pct: 'التغير %', current: 'الحالي', previous: 'السابق',
  stockQty: 'كمية المخزون', stock_qty: 'كمية المخزون', avgCost: 'متوسط التكلفة', avg_cost: 'متوسط التكلفة',
  value: 'القيمة', totalValue: 'القيمة الإجمالية', total_value: 'القيمة الإجمالية',
  accountName: 'الحساب', account_name: 'الحساب', employeeName: 'الموظف', employee_name: 'الموظف',
  category: 'التصنيف', type: 'النوع', region: 'المنطقة', branch: 'الفرع',
  current_a: 'الفترة الحالية', previous_b: 'الفترة السابقة',
};

/** Keys whose array values are treated as the report's detail rows. */
const ROW_ARRAY_KEYS = [
  'rows', 'items', 'data', 'matches', 'results', 'invoices', 'products',
  'lines', 'sections', 'records', 'entries', 'customers', 'suppliers',
] as const;

const TEMPORAL_KEY_RE = /month|period|year|date|day|week|quarter|شهر|فترة|سنه|سنة|تاريخ|يوم|ربع/i;
const SHARE_KEY_RE = /pct|percent|share|margin|نسبة|هامش|حصة/i;
const TEMPORAL_VALUE_RE = /^\d{4}-\d{2}(-\d{2})?$|^\d{4}$|20\d\d|يناير|فبراير|مارس|أبريل|مايو|يونيو|يوليو|أغسطس|سبتمبر|أكتوبر|نوفمبر|ديسمبر/i;

const NOISE_KEYS = new Set([
  'id', 'companyId', 'company_id', 'createdBy', 'created_by', 'updatedBy', 'updated_by',
  'createdAt', 'created_at', 'updatedAt', 'updated_at', 'openingBalancePosted',
  'opening_balance_posted', 'passwordHash', 'thoughtSignature',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function labelFor(key: string): string {
  return ARABIC_HEADERS[key] ?? ARABIC_HEADERS[key.replace(/^total_/, 'total')] ?? key.replace(/_/g, ' ');
}

function formatFor(key: string, rows: Record<string, unknown>[]): string | undefined {
  if (/pct|percent|share|margin|rate|نسبة/i.test(key)) return 'percent';
  if (/date|month|period|تاريخ|شهر/i.test(key)) return 'date';
  const numeric = rows.filter((r) => toNumber(r[key]) !== null).length;
  if (rows.length > 0 && numeric / rows.length >= 0.7) {
    return /amount|total|balance|price|revenue|profit|expense|مدين|دائن|مبلغ|رصيد/i.test(key)
      ? 'money'
      : /qty|quantity|count|كمية|عدد/i.test(key)
        ? 'quantity'
        : 'number';
  }
  return undefined;
}

/** Trim/clean one cell for persistence: primitives only, bounded strings. */
function cleanCell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.length > 120 ? `${v.slice(0, 117)}…` : v;
  if (isRecord(v) && typeof v.name === 'string') return v.name.length > 80 ? `${v.name.slice(0, 77)}…` : v.name;
  return null;
}

/**
 * Pick the detail rows out of a tool result. Returns null when the payload
 * carries no usable tabular data (the caller then shows no report card).
 */
function extractRows(result: unknown): { rows: Record<string, unknown>[]; stats: Record<string, unknown> } | null {
  if (Array.isArray(result)) {
    const rows = result.filter(isRecord);
    if (rows.length === 0) return null;
    return { rows, stats: {} };
  }
  if (!isRecord(result)) return null;

  const stats: Record<string, unknown> = {};
  let best: Record<string, unknown>[] | null = null;
  for (const [key, value] of Object.entries(result)) {
    if (Array.isArray(value) && value.length > 0 && value.every(isRecord)) {
      // analytics.compare/multi payload shape: sections each carry rows —
      // handled by the caller via section rows; here take the largest array.
      if (!best || value.length > best.length) best = value as Record<string, unknown>[];
      void key;
    } else if (typeof value === 'number' || typeof value === 'string') {
      stats[key] = value;
    }
  }
  // analytics.multi_query: { sections: [{ label, rows }] } — flatten is
  // misleading, so treat the FIRST section's rows as the primary table and
  // note the section count in stats (the full sections stay in LLM context).
  if (Array.isArray(result.sections) && result.sections.length > 0) {
    const first = result.sections.find((s) => isRecord(s) && Array.isArray(s.rows) && (s.rows as unknown[]).length > 0);
    if (isRecord(first) && Array.isArray(first.rows)) {
      stats.__sections = result.sections.length;
      return { rows: first.rows.filter(isRecord), stats };
    }
    return null;
  }
  if (!best || best.length === 0) return null;
  // Prefer canonical row keys when several arrays exist.
  for (const key of ROW_ARRAY_KEYS) {
    const v = result[key];
    if (Array.isArray(v) && v.length > 0 && v.every(isRecord)) {
      return { rows: v as Record<string, unknown>[], stats };
    }
  }
  return { rows: best, stats };
}

function inferColumns(rows: Record<string, unknown>[]): ChatReportColumn[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (NOISE_KEYS.has(key) || key.startsWith('_')) continue;
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
    if (keys.length >= MAX_COLUMNS * 3) break;
  }
  // Category (string) first, then numerics — a stable, readable order.
  const cols = keys
    .map((key) => ({ key, label: labelFor(key), format: formatFor(key, rows) }))
    .filter((c) => c.format !== undefined || rows.some((r) => typeof r[c.key] === 'string'));
  const category = cols.filter((c) => c.format === undefined || c.format === 'date' || c.format === 'text');
  const numeric = cols.filter((c) => c.format === 'money' || c.format === 'number' || c.format === 'quantity' || c.format === 'percent');
  return [...category, ...numeric].slice(0, MAX_COLUMNS);
}

function buildChart(
  rows: Record<string, unknown>[],
  columns: ChatReportColumn[],
  title: string,
): ChatChartSpec | undefined {
  if (rows.length < 2) return undefined;
  const categoryCol = columns.find((c) => c.format === undefined || c.format === 'date' || c.format === 'text');
  const numericCols = columns.filter(
    (c) => c.format === 'money' || c.format === 'number' || c.format === 'quantity' || c.format === 'percent',
  );
  if (!categoryCol || numericCols.length === 0) return undefined;

  const temporal =
    TEMPORAL_KEY_RE.test(categoryCol.key) ||
    TEMPORAL_VALUE_RE.test(String(rows[0][categoryCol.key] ?? ''));
  const series = numericCols.slice(0, 3).map((c) => ({ key: c.key, label: c.label }));

  if (temporal) {
    return {
      type: series.length > 1 ? 'line' : 'area',
      title,
      categoryKey: categoryCol.key,
      categoryLabel: categoryCol.label,
      series,
    };
  }
  // Share-like single series with few slices → pie; else bar (top-N capped
  // at render time by the card; spec keeps the first series keys only).
  const shareLike = series.length === 1 && SHARE_KEY_RE.test(series[0].key);
  if (shareLike && rows.length <= 7) {
    return { type: 'pie', title, categoryKey: categoryCol.key, categoryLabel: categoryCol.label, series };
  }
  return { type: 'bar', title, categoryKey: categoryCol.key, categoryLabel: categoryCol.label, series };
}

function buildSummary(stats: Record<string, unknown>, totalRows: number): string[] | undefined {
  const lines: string[] = [];
  const SKIP = new Set(['error', 'warning', 'note', 'hint', '__sections']);
  for (const [key, value] of Object.entries(stats)) {
    if (SKIP.has(key) || NOISE_KEYS.has(key)) continue;
    if (typeof value === 'number') lines.push(`${labelFor(key)}: ${value.toLocaleString('ar-YE')}`);
    else if (typeof value === 'string' && value.length <= 120 && !/^\{/.test(value)) lines.push(`${labelFor(key)}: ${value}`);
    if (lines.length >= 8) break;
  }
  if (typeof stats.__sections === 'number' && stats.__sections > 1) {
    lines.push(`أقسام إضافية: ${stats.__sections - 1} (عرضها في نص الرد أو بطلب تالٍ)`);
  }
  if (totalRows > MAX_ROWS) lines.push(`إجمالي الصفوف: ${totalRows.toLocaleString('ar-YE')} (يُعرض أول ${MAX_ROWS})`);
  return lines.length > 0 ? lines : undefined;
}

function buildTotals(
  rows: Record<string, unknown>[],
  columns: ChatReportColumn[],
): ChatReportData['totals'] {
  const values: Record<string, number> = {};
  let any = false;
  for (const col of columns) {
    if (col.format !== 'money' && col.format !== 'number' && col.format !== 'quantity') continue;
    let sum = 0;
    let seen = false;
    for (const row of rows) {
      const n = toNumber(row[col.key]);
      if (n !== null) {
        sum += n;
        seen = true;
      }
    }
    if (seen) {
      values[col.key] = Math.round(sum * 100) / 100;
      any = true;
    }
  }
  return any ? { label: 'الإجمالي', values } : undefined;
}

/** Arabic title per tool family (fallback: the tool's own name sans prefix). */
function titleForTool(toolName: string): string {
  const FAMILY_TITLES: Array<[RegExp, string]> = [
    [/^sales\.revenue_analysis/, 'تحليل إيرادات المبيعات'],
    [/^sales\.top_customers/, 'أفضل العملاء'],
    [/^sales\.invoices_detailed/, 'فواتير المبيعات التفصيلية'],
    [/^sales\.sales_by_product/, 'المبيعات حسب الصنف'],
    [/^sales\.sales_by_user/, 'المبيعات حسب المستخدم'],
    [/^sales\.vat_summary/, 'ملخص ضريبة القيمة المضافة'],
    [/^sales\.cash_vs_credit/, 'المبيعات نقدي وآجل'],
    [/^purchases\.purchase_analysis/, 'تحليل المشتريات'],
    [/^purchases\.top_suppliers/, 'أفضل الموردين'],
    [/^purchases\.invoices_detailed/, 'فواتير المشتريات التفصيلية'],
    [/^purchases\.supplier_statement/, 'كشف حساب مورد'],
    [/^purchases\.cash_vs_credit/, 'المشتريات نقدي وآجل'],
    [/^inventory\.stock_valuation/, 'تقييم المخزون'],
    [/^inventory\.low_stock_alert/, 'تنبيهات انخفاض المخزون'],
    [/^inventory\.product_ledger/, 'دفتر حركة صنف'],
    [/^inventory\.inventory_analysis/, 'تحليل المخزون'],
    [/^inventory\.stock_status_detailed/, 'حالة المخزون التفصيلية'],
    [/^inventory\.movements_detailed/, 'حركات المخزون التفصيلية'],
    [/^accounting\.balance_sheet/, 'الميزانية العمومية'],
    [/^accounting\.cash_flow/, 'التدفقات النقدية'],
    [/^accounting\.account_ledger/, 'دفتر أستاذ الحساب'],
    [/^analytics\.compare/, 'مقارنة فترتين'],
    [/^analytics\./, 'استعلام تحليلي'],
    [/^reports\.dashboard/, 'لوحة المؤشرات'],
  ];
  for (const [re, title] of FAMILY_TITLES) if (re.test(toolName)) return title;
  const bare = toolName.split('.').pop() ?? toolName;
  return bare.replace(/_/g, ' ');
}

/**
 * Derive the structured report for a successful tool result, or null when
 * the payload is not tabular (writes, single entities, errors…). Pure.
 */
export function deriveReportData(toolName: string, result: unknown): ChatReportData | null {
  if (result === null || result === undefined) return null;
  if (isRecord(result) && ('success' in result ? result.success === false : false)) return null;
  if (isRecord(result) && typeof result.error === 'string' && result.error.length > 0) return null;

  const extracted = extractRows(result);
  if (!extracted) return null;
  const { rows: rawRows, stats } = extracted;
  if (rawRows.length === 0) return null;

  const columns = inferColumns(rawRows);
  if (columns.length === 0) return null;

  const totalAvailable = rawRows.length;
  const rows = rawRows.slice(0, MAX_ROWS).map((raw) => {
    const row: Record<string, unknown> = {};
    for (const col of columns) row[col.key] = cleanCell(raw[col.key]);
    return row;
  });

  const title = titleForTool(toolName);
  return {
    title,
    columns,
    rows,
    summary: buildSummary(stats, totalAvailable),
    totals: buildTotals(rows, columns),
    chart: buildChart(rows, columns, title),
    truncated: totalAvailable > MAX_ROWS,
    totalAvailable,
  };
}
