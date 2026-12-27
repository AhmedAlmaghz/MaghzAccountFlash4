import type { Skill } from './types';

/**
 * Skill: Chart & report export guidance (English canonical reference).
 */
export const reportVisualizationSkill: Skill = {
  id: 'report-visualization',
  nameAr: 'الرسوم البيانية وتصدير التقارير',
  descriptionAr: 'اختيار نوع الرسم المناسب لشكل البيانات، تجهيزها (تجميع/أعلى عناصر/فترات)، والتعليق التحليلي عليها، مع طباعة/PDF/Excel من بطاقة الرد نفسه.',
  nameEn: 'Charts & Report Export',
  descriptionEn: 'Matching chart types to data shapes, preparing series, writing sharp chart insights, and using report card export actions.',
  loadingMode: 'trigger',
  triggers: [
    'رسم', 'بياني', 'شارت', 'منحنى', 'مخطط',
    'قارن', 'مقارنة', 'مقارنه', 'اتجاه', 'تطور',
    'chart', 'graph', 'trend', 'diagram',
    'اطبع', 'طباعة', 'صدّر', 'تصدير', 'pdf', 'PDF', 'ملف',
    'graphique', 'courbe', 'imprimer', 'exporter', 'tendance', 'comparer',
    'gráfico', 'grafica', 'imprimir', 'exportar', 'tendencia', 'comparar',
  ],
  tags: ['reporting', 'analysis'],
  priority: 85,
  content: `## Charts & Export in Chat Reports

1. Automatic charts: report-bearing tool results render a suitable chart automatically on the report card from their data shape (bar / line / area / pie). You don't need an extra tool to draw a chart — just return the right aggregated data via report or analytics tools.

2. Shape-to-chart guide (choose grouping accordingly):
   | Data shape | Best visual | Example prep |
   |---|---|---|
   | Time series (month/day/period × value) | Line or area | Query monthly grouping (e.g. analytics.query on monthly summary views with groupBy month, or period buckets) over N months |
   | Few categories (customer/item/account × value) | Descending bar | Top 10 customers by revenue (sort desc) |
   | Share of a whole (≤7 slices) | Pie | Cash vs credit share (only when few clean slices exist) |
   | Two equal periods × categories | Grouped/comparison bars | analytics.compare computes previous equal-length period + % change automatically |
   | Only 1–2 totals | Big KPI numbers in text | Don't force a chart for one number |

3. Data prep for readable visuals:
   - Many categories: fetch/rank top 10–15 by the metric so the chart stays readable (note top-N coverage if remainder matters).
   - Time series: chronological ascending order so trends read left-to-right (or ensure returned period order is clear); never invent missing months as fake non-zero points.
   - Comparisons: equal-length periods ONLY (analytics.compare handles the previous window of identical length); quote absolute delta and % change side by side.
   - Mixed currencies: never plot sums in different currencies on one axis — use base-currency values or separate series per currency.

4. Write an insight, not a visual description:
   - Add 1–2 short analytical sentences backed by numbers: measured trend ("revenue grew ~12%/month since March"), turning point with plausible linked cause from rows, or concentration ("top 2 customers = 48% of revenue — concentration risk"). Never write filler like "as you can see in the chart above".
   - Forecast/trend lines on charts are labelled "estimate" and need ≥6 regular historical points — below that state insufficient data.

5. Print & export actions (honesty required):
   - The report card carries Print / PDF / Excel buttons that export THIS reply's report card with company branding and include the rendered chart in print/PDF automatically.
   - When user asks to print or export PDF/Excel: execute the report FIRST (with <report_plan> defaults) so fresh data is on screen, then tell them concisely (in their language) that the report card's print/PDF/Excel buttons export this exact report. NEVER claim you already printed, downloaded or emailed a file yourself, and don't re-paste the entire table merely to fake an export.

6. Guardrails: no pie with >7 slices (use bars instead); no misleading chart that magnifies two nearly identical numbers without context.`,
};
