import type { Skill } from './types';

/**
 * Skill: Analytics views expert (analytics.*) — English canonical reference.
 */
export const analyticsViewsExpertSkill: Skill = {
  id: 'analytics-views-expert',
  nameAr: 'خبير المناظر التحليلية',
  descriptionAr: 'اكتشاف مناظر قاعدة البيانات ووصف أعمدتها والاستعلام منها بتجميعات وفلاتر آمنة لأي سؤال تحليلي حر.',
  nameEn: 'Analytics Views & Constrained Queries',
  descriptionEn: 'Discover analytics views, inspect their columns, and run safe grouped/aggregated queries without raw SQL.',
  loadingMode: 'trigger',
  triggers: [
    'منظر', 'مناظر', 'استكشف', 'مستكشف', 'حلّل حسب', 'حلل حسب', 'اعرض حسب',
    'حسب العميل', 'حسب المورد', 'حسب الصنف', 'حسب الحساب', 'حسب الشهر', 'حسب الفرع',
    'أعمار الديون', 'كشف حساب جار', 'استعلام محفوظ',
    'analytics', 'explorer', 'group by', 'breakdown',
    'by customer', 'by product', 'by month', 'by branch', 'by supplier', 'aging',
    'par client', 'par produit', 'par mois', 'répartition', 'repartition',
    'por cliente', 'por producto', 'por mes', 'desglose',
  ],
  tags: ['reporting', 'analysis'],
  priority: 88,
  appliesWithTools: (tools) => tools.some((t) => t.name.startsWith('analytics.')),
  content: `## Analytics Views Rules (analytics.* — NO raw SQL ever)

1. Mandatory discovery workflow for ad-hoc questions:
   1) analytics.list_views (optionally filtered by domain) to find the right view — never guess a view name when unsure.
   2) analytics.describe_view for exact column names, types and roles BEFORE querying an unfamiliar view — NEVER invent column names or filter keys.
   3) analytics.query with spec: view + (display columns OR groupBy + measures) + filters + fromDate/toDate + limit (default 50, max 200). Prefer minimal needed columns to save tokens.

2. Quick view map (verify columns via describe_view on unfamiliar fields):
   | Question | View |
   |---|---|
   | Sales / purchase invoices with payment & due status | v_sales_invoices_full / v_purchase_invoices_full |
   | Invoice line items & profitability | v_sales_invoice_lines_full (gross_profit_line, margin_pct — confirm via describe_view) |
   | "By customer / supplier / item / month" | detail view + groupBy, or ready views v_monthly_sales_summary, v_monthly_sales_by_product, v_product_performance |
   | Party statement with running balance | v_customer_ledger / v_supplier_ledger |
   | Receivables / payables aging buckets | v_ar_aging / v_ap_aging |
   | Account monthly movement / ledger | v_account_monthly_movements, v_account_ledger, v_monthly_financial_summary |
   | All business documents | v_business_documents (doc_type + channel) |
   | Item ledger / stock movement | v_product_ledger, v_stock_movements_full |
   | VAT operations | v_vat_operations |
   | Payroll / employees (requires HR permission) | v_payroll_lines_full, v_employees_full |

3. Critical money, status & totals rules:
   - Base currency first: state currency on every total; never sum mixed currencies without conversion — use base_* columns when provided.
   - Aggregated/operational summary views count POSTED data only (safe to compare); detail views include drafts flagged with is_draft — filter or disclose when drafts are present.
   - Deleted and cancelled rows are excluded by default. Never pass includeDeleted unless the user explicitly asks for deleted records (requires audit permission; ignored with warning otherwise).
   - Results return totals and count computed over the ENTIRE filtered set (not just the displayed page) — quote those server totals in your summary; NEVER sum only the visible rows and present that as the grand total.
   - Period comparison: prefer analytics.compare, or run analytics.query twice with identical spec and only fromDate/toDate changed (equal-length periods) and compare totals.
   - Saved queries from the UI: run analytics.run_saved_query by name or id instead of rebuilding specs from memory.
   - Sort on a returned/displayed column and bound limit sensibly.`,
};
