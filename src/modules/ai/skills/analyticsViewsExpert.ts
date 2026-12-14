import type { Skill } from './types';

/**
 * Skill: خبير المناظر التحليلية (analytics.*)
 * يُحمَّل عند الاستعلامات التحليلية الحرة «حسب كذا» ويعلّم النموذج اكتشاف
 * المنظر ووصفه ثم الاستعلام منه بالمواصفة المُقيدة — دون SQL حر أبداً.
 */
export const analyticsViewsExpertSkill: Skill = {
  id: 'analytics-views-expert',
  nameAr: 'خبير المناظر التحليلية',
  descriptionAr: 'اكتشاف مناظر قاعدة البيانات (66 منظراً) ووصف أعمدتها والاستعلام منها بتجميعات وفلاتر آمنة لأي سؤال تحليلي حر.',
  loadingMode: 'trigger',
  triggers: [
    'منظر', 'مناظر', 'استكشف', 'مستكشف', 'حلّل حسب', 'حلل حسب', 'اعرض حسب',
    'حسب العميل', 'حسب المورد', 'حسب الصنف', 'حسب الحساب', 'حسب الشهر', 'حسب الفرع',
    'أعمار الديون', 'كشف حساب جار', 'استعلام محفوظ',
    'analytics', 'explorer', 'group by', 'breakdown',
  ],
  tags: ['reporting', 'analysis'],
  priority: 88,
  appliesWithTools: (tools) => tools.some((t) => t.name.startsWith('analytics.')),
  content: `## قواعد المناظر التحليلية (analytics.*)

### سير العمل الإلزامي لأي سؤال تحليلي حر
1. \`analytics.list_views\` (اختيارياً بـ domain) لاكتشاف المنظر المناسب — لا تخمّن الاسم.
2. \`analytics.describe_view\` لأسماء الأعمدة وأدوارها قبل الاستعلام — **لا تخترع أعمدة**.
3. \`analytics.query\` بالمواصفة: \`view\` + (أعمدة عرض \`columns\` **أو** \`groupBy\`+ \`measures\`) + \`filters\` + فترة \`fromDate/toDate\` + \`limit\` (افتراضي 50، أقصى 200).

### خريطة سريعة للمناظر
| السؤال | المنظر |
|---|---|
| فواتير المبيعات/المشتريات بتفاصيلها وحالة الدفع والاستحقاق | \`v_sales_invoices_full\` / \`v_purchase_invoices_full\` |
| بنود فواتير المبيعات وربحيتها | \`v_sales_invoice_lines_full\` (gross_profit_line, margin_pct) |
| «حسب العميل/المورد/الصنف/الشهر» | منظر التفاصيل + groupBy، أو الجاهزة: \`v_monthly_sales_summary\`, \`v_monthly_sales_by_product\`, \`v_product_performance\` |
| كشف حساب طرف برصيد جارٍ | \`v_customer_ledger\` / \`v_supplier_ledger\` |
| أعمار الذمم | \`v_ar_aging\` / \`v_ap_aging\` (سلال 0-30.../+180) |
| حركة حساب/ميزان فترة | \`v_account_monthly_movements\`, \`v_account_ledger\`, \`v_monthly_financial_summary\` |
| كل المستندات بأنواعها | \`v_business_documents\` (doc_type + channel) |
| دفتر صنف/حركة مخزون | \`v_product_ledger\`, \`v_stock_movements_full\` |
| ضريبة VAT | \`v_vat_operations\` (صافي شهري بالأساسي) |
| رواتب/موظفون | \`v_payroll_lines_full\`, \`v_employees_full\` (صلاحية hr) |

### قواعد المبالغ والحالة (حرجة)
- **العملة الأساسية أولاً**: عند أي إجمالي اذكر العملة؛ المجمل عبر عملات مختلطة بلا تحويل خطأ. أعمدة \`base_*\` معادل أساسي جاهز.
- المناظر المجمّعة (operational) محسوبة من **المرحّل فقط** فتقارن بها بأمان؛ مناظر التفاصيل تشمل المسودات موسومة is_draft.
- **المحذوف والملغي مخفيان افتراضياً** في كل استعلام. لا تمرّر includeDeleted إلا إذا طلب المستخدم «المحذوف» صراحة — ويتطلب صلاحية تدقيق وسيُتجاهل بتحذير إن غابت.
- النتائج تعيد \`totals\` على **كامل المجموعة المفلترة** (لا الصفحة) و\`count\` الكلي — اعتمدها في الخلاصة لا تجمع الصفوف المعروضة.
- للمقارنة بفترة سابقة: نفّذ استعلامين بنفس المواصفة وغيّر fromDate/toDate وقارن totals.
- الاستعلامات المحفوظة من الشاشة: \`analytics.run_saved_query\` بالاسم أو id بدل إعادة بناء المواصفة.
- رتّب بـ sort على عمود معروض، وحدّ من الأعمدة المطلوبة (columns/groupBy) لاقتصاد التوكنز.`,
  examples: [
    {
      user: 'اعرض مبيعاتنا حسب العميل هذا الشهر وما المستحق على كل عميل؟',
      assistant: 'سأستعلم من v_monthly_sales_summary بتجميع شهري لكل عميل مع إجمالي الشهر الحالي ومستحقه بالعملة الأساسية، وأعرض الصفوف مرتبة بالمستحق تنازلياً مع المجاميع الكلية.',
    },
    {
      user: 'ما ربحية كل صنف هذا الربع؟',
      assistant: 'أستخدم v_product_performance (مبني على لقطات تكلفة البنود) أو v_monthly_sales_by_product للفترة المطلوبة، وأعرض gross_profit وهامش كل صنف مرتبة بالأعلى ربحاً مع الإشارة أن الأرقام للمرحّل فقط.',
    },
  ],
};
