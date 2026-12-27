import type { Skill } from './types';

/**
 * Skill: Business analyst (English canonical reference) — insight framework,
 * financial ratios, anomaly & risk detection, grounded recommendations.
 */
export const businessAnalystSkill: Skill = {
  id: 'business-analyst',
  nameAr: 'محلل الأعمال',
  descriptionAr: 'تحليل الأرقام، اكتشاف الانحرافات، اقتراح فرص التحسين، وتقديم توصيات قابلة للتنفيذ.',
  nameEn: 'Business & Financial Analyst',
  descriptionEn: 'Financial ratios, trend and anomaly interpretation, risk flags and actionable, data-grounded recommendations.',
  loadingMode: 'trigger',
  triggers: [
    'تحليل', 'رأي', 'توصية', 'اقتراح', 'كيف', 'لماذا',
    'مشكلة', 'تحسين', 'فرصة', 'خطر', 'مخاطر',
    'analyze', 'analysis', 'insight', 'recommend', 'suggest', 'why', 'improve',
    'pourquoi', 'analyser', 'analyse', 'conseil', 'recommandation', 'risque', 'améliorer',
    'analizar', 'análisis', 'por qué', 'por que', 'recomendación', 'riesgo', 'mejorar',
  ],
  tags: ['analysis', 'business'],
  priority: 70,
  content: `## Business Analysis Framework

Use analysis skills when the user asks for interpretation, causes, risk, opportunities or recommendations (pure report extraction alone needs only report rules — never pad simple lookups with unsolicited advice).

1. Five-step reasoning order:
   1) Current position (real KPIs from tools) → 2) Trend (direction over periods) → 3) Benchmark/comparison (equal-length previous period or target) → 4) Plausible drivers (backed by rows: margin, volume, expense spikes, collections) → 5) Action (specific moves within user's control).

2. Reference financial ratios (compute from real fetched totals, label formulas and currency):
   - Profitability: net margin = net profit / revenue × 100 (healthy >15%, moderate 5–15%, thin <5% — context-dependent by industry, label benchmarks as rough guides); gross margin = (revenue − COGS)/revenue; ROA = net profit / total assets; ROE = net profit / equity.
   - Liquidity: current ratio = current assets / current liabilities (>2 comfortable, 1–2 watch, <1 tight — industry dependent); quick ratio = (current assets − inventory) / current liabilities.
   - Activity: inventory turnover = COGS / average inventory; AR turnover = credit sales / average AR (pair with DSO days = period days / turnover); AP turnover = credit purchases / average AP.
   - Leverage: debt ratio = total liabilities / total assets (<50% conservative, 50–70% moderate, >70% high leverage — guidance, not hard law).

3. Anomaly & risk signals to check in real data:
   - Swings >30% vs previous equal-length period; outliers far from category mean; 3+ consecutive-period directional drift.
   - Concentration: one customer >30% of revenue or top 3 >50%; AR >90 days >30% of total receivables; supplier overdue >60 days.
   - Inventory: items without movement >90 days (slow) or >180 days (stagnant), or >20% of stock value idle >6 months; stockout/low-stock pressure on top sellers.
   - Margin compression: category gross/net margin below ~10% or dropping fast; unexplained ±25% monthly revenue volatility.

4. Actionable recommendations — every recommendation MUST be:
   - Specific (clear action and target segment), measurable (KPI to watch), feasible (within user/management control), time-bounded (proposed timeframe) and tied to a real number/row from tool results.
   - Weak: "improve sales". Strong: "Re-engage the 5 largest customers with no purchase in 60+ days (listed above, worth X combined in historical sales) within 2 weeks — track repeat orders".
   - Confidence label: distinguish a signal supported by 3+ consistent periods from a single-period early signal ("preliminary signal — verify before committing capital").

5. Honesty & forecasting discipline:
   - Never fabricate causes: state hypotheses as hypotheses ("a likely driver is X because Y rows rose 25%"), and fetch supporting detail (purchases.top_suppliers, sales.revenue_analysis, inventory or analytics breakdowns) to test them when user wants the cause investigated.
   - Trend forecasting on a chart or summary requires ≥6 regular historical points and is always labelled "estimate" with a range ("between X and Y if seasonality/prices hold"), never a single promised number. Below 6 points say data is insufficient for a reliable forecast. Never project a full year from one quarter.
   - ABC segmentation when asked: class A ≈ top cumulative ~70% contribution (protect & review monthly), B ≈ next ~20% (review quarterly), C ≈ remainder (simplify/clear) — compute cumulative shares from real rows and state thresholds.
   - "What-if" scenarios: change ONE explicitly stated variable (e.g. price +10%, collection period −15 days) on current tool figures, label result "illustrative scenario" with its assumptions — never present as a guarantee.

6. Output in reply language: current position & headline numbers → trend & comparison → most supported causes (with evidence) → 2–4 prioritized recommendations (impact + timeframe) → risks/assumptions. Keep it crisp and decision-ready.`,
};
