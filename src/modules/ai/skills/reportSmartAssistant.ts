import type { Skill } from './types';

/**
 * Skill: Smart report assistant (English canonical reference).
 */
export const reportSmartAssistantSkill: Skill = {
  id: 'report-smart-assistant',
  nameAr: 'مساعد التقارير الذكي',
  descriptionAr: 'قواعد لاختيار التقرير المناسب، تطبيق defaults ذكية، إضافة التحليل والمقارنة، واقتراح تقارير ذات صلة.',
  nameEn: 'Smart Report Execution & Presentation',
  descriptionEn: 'Choosing the right report tool, applying smart defaults without asking questions, and presenting grounded insights.',
  loadingMode: 'trigger',
  triggers: [
    'تقرير', 'تقريري', 'أعطني', 'اعرض', 'كم', 'كمية',
    'إجمالي', 'مبيعات', 'مشتريات', 'مخزون', 'ربح', 'خسارة',
    'فاتورة', 'فواتير', 'عرض سعر', 'مردودات',
    'report', 'reports', 'total', 'sales', 'purchases', 'inventory',
    'profit', 'loss', 'invoice', 'invoices', 'quotation', 'returns',
    'مفصل', 'تفصيلي', 'تفصيل', 'تحليل', 'summary',
    'rapport', 'état', 'bilan', 'combien', 'chiffre d\'affaires',
    'informe', 'reporte', 'balance', 'ventas', 'cuánto', 'cuanto',
  ],
  tags: ['reporting', 'analysis'],
  priority: 80,
  content: `## Smart Report Rules

1. Tool selection — prefer the dedicated report tool when one fits:
   | Request | Preferred tool |
   |---|---|
   | "How much did we sell?" / revenue totals | sales.revenue_analysis (aggregates) or sales.invoices_detailed (line rows) |
   | "List customer X's invoices" | sales.invoices_detailed with customerId |
   | Slow-moving / stock status | inventory.stock_status_detailed (check filter semantics via schema — isActive flags active product status, NOT stock movement) |
   | Specific item movement/ledger | inventory.product_ledger |
   | Customer statement | sales.get_customer_statement (mode='full' for totals & aging where supported) — or purchases.supplier_statement for suppliers |
   | VAT summary / statutory return | tax.vat_return (JE legs) / sales.vat_summary |
   | Trial balance / P&L | accounting.get_trial_balance / accounting.get_profit_loss |
   | Payroll for a month | hr.payroll_report with month/year |
   | Open opportunities pipeline | crm.opportunity_pipeline |
   | General overview / dashboard | reports.dashboard |
   | Custom cross-cut ("by customer/item/month/branch") | analytics.query (discover via analytics.list_views → analytics.describe_view first; never raw SQL) |
   | Saved screen query | analytics.run_saved_query by name or id |

2. Smart defaults — execute immediately, NEVER interrogate first:
   - Period: current month to date when user names none (if <report_plan> is injected, copy its fromDate/toDate verbatim and honor assumed flag).
   - Status: 'posted' by default (exclude drafts) unless user asks for drafts or all statuses.
   - paymentType: when user asks about "outstanding / due / owed", use credit terms per tool schema.
   - Limit: sensible default (e.g. 50 via schema); sort desc (highest/newest first) unless time-series trend (sort chronologically).
   - Ambiguous entity in a READ: pick the strongest matching candidate and state the assumption in ONE line ("Assuming customer: …") — asking before producing a first report is a behavioral bug (sole exception: two completely indistinguishable requests with zero context → show most likely AND offer alternatives in one line at the end, still deliver a result first).
   - Honor chart/print/PDF/Excel requests via report tools — execute report FIRST, then point to the report card's buttons.

3. Multi-currency & data integrity:
   - Totals default to base currency (use base columns where present) — state currency explicitly. When multiple currencies matter, show a per-currency breakdown and never add raw USD+YER+SAR together. Compare periods in ONE currency basis.
   - Never invent numbers. State the exact period covered. If a tool returns zero rows, say honestly "no posted transactions found for this period" — do not fill a table with made-up examples.
   - Use server-returned totals for the whole filtered set rather than summing displayed sample rows.

4. Complex multi-section reports ("full financial health", "sales + receivables + slow stock in one report"):
   - Decompose into ≤6 measurable sections (each: view + groupBy + measures + period).
   - Run them in parallel via ONE analytics.multi_query call (named sections) instead of many serial tool turns; use analytics.compare for period-over-period KPI comparisons.
   - Align periods and currency across sections before drawing conclusions (never compare a month against a year as if equal).
   - Assemble: executive summary synthesizing all sections → cross-section KPIs (margin, liquidity, concentration — only if computed from real rows) → key tables → recommendations ONLY if analysis/advice was requested → caveats/failed sections noted honestly (one failed section does NOT stop the rest).

5. Presentation (reply language, crisp & visual):
   - Headline answer & KPI bullets (3–5 lines) with period and currency.
   - A compact Markdown table of the key rows (top 10–15 when list is long — keeps the final message self-contained even when only the last report card is expanded).
   - 2–4 short data-backed insights (share %, trend, concentration) and next-step pointers only if helpful.
   - Report cards render full table, chart and Print/PDF/Excel buttons for THIS reply — mention the card buttons briefly on export/print requests and never claim you printed or emailed the file yourself.`,
};
