import type { LlmMessage, ToolDefinition } from '../types';
import { getVisibleTools } from '../tools/registry';
import { EN_TOOL_DESCRIPTIONS } from '../tools/toolDescriptionsEn';
import { foldSearchText } from './entityMatching';
import { stripSystemContext } from './llmParts';

/**
 * Multilingual tool router — selects ≤48 relevant tool schemas per cycle.
 *
 * Improvements over the old Arabic-only, registry-order router:
 *  - Understands Arabic, dialects, English, French and Spanish intent keywords
 *    (accent-folded via foldSearchText), plus common follow-up continuity.
 *  - Slim, high-signal ALWAYS-ON core (~18 tools) instead of 33 batch/memory
 *    draft tools eating half the 48-tool budget on simple invoice turns.
 *  - Entity lookup safety net is ALWAYS attached: ai.resolve_entities,
 *    jev.search_all, and search.customers / search.suppliers / search.products /
 *    search.accounts / search.cash_boxes — so a partial-name lookup can never
 *    dead-end just because pre-resolution missed it.
 *  - Relevance-ranked round-robin within matched domains: tools whose names and
 *    English descriptions match the multilingual intent tokens rank BEFORE
 *    generic domain tools, and each domain still keeps slots in the cap.
 */

export const MAX_ADVERTISED_TOOLS = 48;
const INTENT_LOOKBACK = 3;

export const ALWAYS_ON_TOOLS: readonly string[] = [
  'app.list_pages', 'app.navigate', 'app.find_tools', 'core.get_company_info',
  // Entity resolution + guaranteed partial-name fallback lookups.
  'ai.resolve_entities', 'jev.search_all',
  'search.customers', 'search.suppliers', 'search.products', 'search.accounts',
  'search.cash_boxes', 'search.product_units', 'search.units',
  // Batch & status baseline (heavy draft staging is intent-routed below).
  'ai.batch_status', 'ai.enqueue_batch',
];

interface DomainGroup {
  prefixes: readonly string[];
  keywords: readonly string[];
  keywordOnly?: boolean;
}

const BARE_INVOICE_KEYWORDS = ['فاتورة', 'فواتير', 'invoice', 'invoices', 'facture', 'factures', 'factura', 'facturas'];

const DOMAIN_GROUPS: readonly DomainGroup[] = [
  {
    prefixes: ['sales.', 'jev.rank_customers_churn', 'search.quotations', 'search.sales_invoices', 'search.sales_returns'],
    keywords: [
      'بيع', 'مبيعات', 'فاتورة بيع', 'فواتير بيع', 'عميل', 'عملاء', 'عرض سعر', 'عروض أسعار',
      'مردود', 'مرتجع', 'تسعيرة', 'مردودات', 'أجل', 'مدين', 'ذمم', 'أرصدة العملاء', 'تحصيل', 'العميل', 'زبون',
      ...BARE_INVOICE_KEYWORDS,
      'sale', 'sales', 'sell', 'sold', 'customer', 'customers', 'client', 'clients', 'quotation', 'quote',
      'return order', 'sales return', 'refund customer', 'receivable', 'debtor', 'statement of account',
      'vente', 'ventes', 'vendre', 'facture client', 'devis', 'avoir client', 'encaisser', 'creance client',
      'venta', 'ventas', 'vender', 'cliente', 'clientes', 'cotizacion', 'presupuesto', 'cobrar', 'devolucion',
    ],
  },
  {
    prefixes: ['purchases.', 'search.purchase_orders', 'search.purchase_invoices', 'search.purchase_returns'],
    keywords: [
      'شراء', 'مشتريات', 'فاتورة شراء', 'فواتير شراء', 'مورد', 'موردين', 'أمر شراء', 'أوامر شراء',
      'مردود مشتريات', 'مديونية', 'أرصدة الموردين', 'دائن', 'سداد',
      ...BARE_INVOICE_KEYWORDS,
      'purchase', 'purchases', 'buy', 'supplier', 'suppliers', 'vendor', 'vendors', 'purchase order', 'po',
      'payables', 'supplier bill', 'pay supplier',
      'achat', 'achats', 'acheter', 'fournisseur', 'fournisseurs', 'bon de commande', 'commande fournisseur',
      'facture fournisseur', 'comptes fournisseurs',
      'compra', 'compras', 'comprar', 'proveedor', 'proveedores', 'orden de compra', 'factura de compra',
    ],
  },
  {
    prefixes: ['inventory.', 'jev.score_stock'],
    keywords: [
      'مخزن', 'مخازن', 'مخزون', 'منتج', 'منتجات', 'صنف', 'أصناف', 'مستودع', 'مستودعات',
      'جرد', 'تحويل مخزني', 'تسويات', 'تسوية', 'كرتون', 'درزن', 'كميات', 'تالفة', 'راكد',
      'حركة', 'حركات', 'كشف حركة', 'دفتر صنف', 'رصيد صنف',
      'stock', 'inventory', 'product', 'products', 'item', 'items', 'warehouse', 'warehouses',
      'adjustment', 'transfer', 'transfer stock', 'low stock', 'stock count', 'sku', 'barcode',
      'inventaire', 'stock', 'produit', 'produits', 'article', 'articles', 'entrepot', 'depot',
      'ajustement', 'transfert', 'rupture de stock', 'mouvement de stock',
      'inventario', 'existencias', 'producto', 'productos', 'articulo', 'articulos', 'almacen', 'ajuste', 'transferencia',
    ],
  },
  {
    prefixes: ['hr.', 'read.attendance_summary', 'read.employee_payroll_history', 'read.end_of_service'],
    keywords: [
      'موظف', 'موظفين', 'موظفون', 'راتب', 'رواتب', 'مسير', 'حضور', 'غياب', 'انصراف',
      'إجازة', 'إجازات', 'دوام', 'علاوة', 'استقطاع', 'نهاية خدمة', 'قسم', 'أقسام',
      'مستحقات', 'بدل', 'خصم',
      'employee', 'employees', 'staff', 'payroll', 'salary', 'salaries', 'attendance', 'absence', 'leave',
      'vacation', 'hr', 'department', 'allowance', 'deduction', 'end of service', 'severance',
      'employe', 'employes', 'salarie', 'paie', 'salaire', 'conge', 'conges', 'presence', 'departement', 'licenciement',
      'empleado', 'empleados', 'nomina', 'sueldo', 'asistencia', 'vacaciones', 'departamento', 'liquidacion',
    ],
  },
  {
    prefixes: ['crm.', 'manufacturing.check_bom_availability', 'jev.score_lead'],
    keywords: [
      'عميل محتمل', 'عملاء محتملين', 'فرصة', 'فرص', 'مرشح', 'مرشحين', 'قيادة', 'عملاء جدد',
      'متابعة', 'مهمة', 'مهام', 'نشاط', 'أنشطة', 'مكالمة', 'مسار البيع', 'قمع', 'تحويل عميل', 'تصفية العميل', 'تأهيل',
      'lead', 'leads', 'crm', 'funnel', 'prospect', 'follow up', 'follow-up', 'task', 'tasks', 'activity', 'activities', 'pipeline',
      'prospects', 'relance', 'relance client', 'tache', 'taches', 'activite commerciale', 'entonnoir',
      'cliente potencial', 'clientes potenciales', 'prospecto', 'seguimiento', 'tarea', 'tareas', 'embudo',
    ],
  },
  {
    prefixes: ['manufacturing.'],
    keywords: [
      'تصنيع', 'إنتاج', 'تشغيل', 'أمر تشغيل', 'أوامر تشغيل', 'bom', 'قائمة مواد', 'تكلفة الإنتاج', 'خطة الإنتاج', 'منتج نهائي', 'تجميع', 'تصنيعي',
      'manufacture', 'manufacturing', 'production', 'work order', 'bill of materials', 'fabrication',
      'fabrication', 'ordre de fabrication', 'ordre de travail', 'nomenclature',
      'fabricacion', 'produccion', 'orden de produccion', 'lista de materiales',
    ],
  },
  {
    prefixes: ['pos.'],
    keywords: [
      'نقطة بيع', 'نقطة البيع', 'كاشير', 'الكاشير', 'وردية', 'ورديات', 'شيفت', 'إيصال كاشير',
      'تقرير z', 'مبيعات نقدية في الكاشير', 'pos', 'cashier', 'point of sale', 'z-report', 'shift open', 'open shift', 'close shift',
      'point de vente', 'caisse enregistreuse', 'punto de venta', 'turno de caja',
    ],
  },
  {
    prefixes: ['settings.'],
    keywords: [
      'إعدادات', 'اعدادات', 'ثيم', 'ثيمات', 'ألوان', 'مظهر', 'واجهة', 'فرع', 'فروع',
      'صندوق', 'صناديق', 'مركز تكلفة', 'وحدة قياس', 'وحدات القياس', 'نوع منتج', 'أنواع منتجات', 'تسلسل', 'ترقيم', 'قوالب', 'قالب',
      'settings', 'theme', 'theme', 'dark mode', 'branch', 'branches', 'cost center', 'cost centre', 'unit catalog',
      'default account', 'numbering', 'sequence', 'company info', 'tax country', 'parameteres', 'parametres',
      'parametres', 'reglages', 'succursale', 'parametros', 'configuracion', 'sucursal',
    ],
  },
  {
    prefixes: ['tax.'],
    keywords: [
      'إقرار ضريبي', 'فترة ضريبية', 'فترات ضريبية', 'إعادة تقييم عملات',
      'ضريبة', 'الضريبة', 'ضريبة القيمة المضافة', 'القيمة المضافة', 'ضريبة مخرجات', 'ضريبة مدخلات',
      'vat', 'vat return', 'tax return', 'tax period', 'tax country', 'revalue fx', 'fx revaluation', 'leave provision',
      'tva', 'declaration tva', 'periode fiscale', 'revalorisation',
      'iva', 'declaracion iva', 'periodo fiscal', 'revalorizacion',
    ],
  },
  {
    prefixes: ['accounting.'],
    keywords: [
      'قيود', 'قيد', 'يومية', 'حساب', 'حسابات', 'شجرة الحسابات', 'ميزان', 'ميزانية', 'الميزانية',
      'أرباح', 'خسائر', 'تدفق نقدي', 'تدفقات', 'سند', 'سندات', 'قبض', 'صرف', 'مصروف', 'مصروفات',
      'رصيد', 'أرصدة', 'ضريبة', 'مراكز', 'تحليل مالي', 'كشف حساب', 'صافي', 'تسوية قيد',
      'إهلاك', 'الإهلاك', 'إقفال', 'الإقفال', 'سنة مالية', 'أصل ثابت', 'أصول ثابتة', 'استبعاد', 'إعادة تقييم',
      'journal', 'journal entry', 'account', 'accounts', 'ledger', 'trial balance', 'balance sheet',
      'profit and loss', 'income statement', 'cash flow', 'voucher', 'receipt voucher', 'payment voucher',
      'expense', 'expenses', 'post', 'reverse', 'depreciation', 'depreciate', 'year-end', 'fiscal', 'fixed asset',
      'ecriture', 'compte', 'grand livre', 'balance de verification', 'bilan', 'tresorerie', 'depense', 'depenses',
      'comptabiliser', 'amortissement', 'cloture annuelle', 'immobilisation',
      'asiento', 'cuenta', 'libro mayor', 'balance de comprobacion', 'estado de resultados', 'gasto', 'contabilizar', 'activo fijo',
    ],
  },
  {
    prefixes: ['diagnose.', 'reports.'],
    keywords: [
      'تشخيص', 'خطأ', 'أخطاء', 'مشكلة', 'مشاكل', 'فحص', 'لماذا', 'تفشل', 'داشبورد', 'لوحة', 'مؤشرات', 'kpi', 'أداء',
      'diagnose', 'diagnostic', 'error', 'problem', 'why failed', 'posting blocker', 'dashboard', 'kpi',
      'diagnostic', 'erreur', 'probleme', 'diagnostico', 'error', 'problema', 'tablero',
    ],
  },
  {
    keywordOnly: true,
    prefixes: ['analytics.'],
    keywords: [
      'تحليل حر', 'تحليلات حر', 'استعلام', 'استعلامات', 'مستكشف', 'explorer', 'منظر', 'مناظر',
      'view', 'views', 'analytics', 'saved query', 'محفوظ', 'views المحفوظة', 'استعلام محفوظ',
      'analyse par', 'requete', 'vue analytique', 'consulta guardada',
    ],
  },
  {
    keywordOnly: true,
    prefixes: ['sales.', 'purchases.', 'inventory.', 'hr.', 'crm.', 'manufacturing.', 'accounting.', 'reports.', 'read.', 'jev.', 'analytics.', 'tax.'],
    keywords: [
      'تقرير', 'تقارير', 'تحليل', 'توليد', 'ملخص', 'أفضل', 'أعلى', 'أقل', 'قارن', 'مقارنة', 'إحصائيات', 'رتب', 'ترتيب', 'نسب', 'معدل', 'متوسط', 'نمو',
      'report', 'reports', 'summary', 'analyze', 'analysis', 'compare', 'comparison', 'trend', 'top', 'best', 'worst', 'statistics',
      'rapport', 'resume', 'comparaison', 'comparer', 'meilleurs', 'tendance', 'statistiques',
      'informe', 'reporte', 'resumen', 'analizar', 'comparar', 'mejores', 'tendencia', 'estadisticas',
    ],
  },
];

/** Domain-specific draft batch staging & memory & classification tools (intent-routed, not always-on). */
const DRAFT_BATCH_GROUP: DomainGroup = {
  keywordOnly: true,
  prefixes: [],
  keywords: [
    'دفعة', 'دفعات', 'جماعي', 'جماعياً', 'قائمة', 'batch', 'bulk', 'import list', 'append batch', 'draft batch',
  ],
};
const DRAFT_BATCH_TOOLS = [
  'ai.plan_batch', 'ai.append_batch', 'ai.commit_batch', 'ai.preview_batch',
  'ai.resume_batch', 'ai.clear_queue', 'ai.classify_document',
];
const MEMORY_TOOLS = ['ai.remember_fact', 'ai.recall_facts', 'ai.forget_fact'];
const MEMORY_RE = /تذكر|تذكّر|احفظ في الذاكره|ذاكرتك|تذكرني|remember|recall fact|forget fact|remember that|souviens|rappelle moi|recuerda esto|memoriza/;
const CLASSIFY_RE = /مرفق|فاتورة مرفقه|صورة فاتوره|تصنيف مستند|classify document|incoming invoice document|facture jointe|documento adjunto/;

export interface RoutedTools {
  tools: ToolDefinition[];
  dropped: number;
  routedByIntent: boolean;
}

function recentUserText(messages: LlmMessage[], lookback: number): string {
  const texts: string[] = [];
  for (let i = messages.length - 1; i >= 0 && texts.length < lookback; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const raw = typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join(' ')
        : '';
    const clean = stripSystemContext(raw);
    if (clean) texts.push(clean);
  }
  return texts.join(' ');
}

function hasMediaInLatestUserTurn(messages: LlmMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'user') continue;
    const c = messages[i].content;
    return Array.isArray(c) && c.some((p) => p.type !== 'text');
  }
  return false;
}

function recentCalledToolNames(messages: LlmMessage[], lookback: number): string[] {
  const out: string[] = [];
  for (let i = messages.length - 1; i >= 0 && out.length < lookback; i--) {
    const m = messages[i];
    if (m.role !== 'assistant') continue;
    const calls = (m as { tool_calls?: Array<{ function?: { name?: string }; name?: string }> }).tool_calls;
    if (!Array.isArray(calls)) continue;
    for (const tc of calls) {
      const name = typeof tc?.function?.name === 'string' && tc.function.name
        ? tc.function.name
        : typeof tc?.name === 'string' ? tc.name : '';
      if (name && !out.includes(name)) out.push(name);
    }
  }
  return out;
}

const normalizedKeywordCache = new Map<string, string>();
function keywordMatches(normText: string, tokens: Set<string>, keywordRaw: string): boolean {
  let k = normalizedKeywordCache.get(keywordRaw);
  if (!k) {
    k = foldSearchText(keywordRaw);
    normalizedKeywordCache.set(keywordRaw, k);
  }
  if (!k) return false;
  if (k.length <= 3) return tokens.has(k);
  if (/^[a-z0-9 ]+$/.test(k)) {
    // Latin keyword/phrase: space-bounded phrase match (no substring inside unrelated words).
    const padded = ` ${normText} `;
    if (padded.includes(` ${k} `)) return true;
    if (!k.includes(' ') && (tokens.has(`${k}s`) || (k.length >= 4 && tokens.has(`${k}es`)))) return true;
    return false;
  }
  return normText.includes(k);
}

// ── Pin rules & multilingual semantic token bridge for relevance ordering ──

const MOVEMENT_PINNED_TOOLS = [
  'inventory.product_ledger', 'inventory.get_products', 'inventory.movements_detailed',
  'sales.sales_by_product', 'purchases.purchases_by_product',
];
const FIXED_ASSET_PINNED_TOOLS = [
  'accounting.run_depreciation', 'accounting.preview_depreciation', 'accounting.close_fiscal_year',
  'accounting.list_fixed_assets', 'accounting.fixed_assets_summary', 'accounting.create_fixed_asset',
  'accounting.dispose_fixed_asset', 'accounting.preview_depreciation',
];

interface PinRule {
  re: RegExp;
  tools: readonly string[];
}

const PIN_RULES: readonly PinRule[] = [
  { re: /حركه|حركات|كشف حركه|product ledger|item movement|stock movement|mouvement de stock/, tools: MOVEMENT_PINNED_TOOLS },
  { re: /اهلاك|اقفال|سنه ماليه|depreciation|depreciate|year-end|fiscal|اصل ثابت|اصول ثابته|استبعاد|اعاده تقييم|amortissement|cloture|immobilisation|depreciacion/, tools: FIXED_ASSET_PINNED_TOOLS },
  { re: /راكد|منخفض المخزون|نقص المخزون|low stock|rupture|stock faible|bajo stock/, tools: ['inventory.low_stock_alert', 'inventory.stock_status_detailed'] },
  { re: /قيمه المخزون|تقييم المخزون|stock valuation|valorisation.*stock|valor.*inventario/, tools: ['inventory.stock_valuation'] },
  { re: /تقرير z|ورديه|z-report/, tools: ['pos.get_active_shift', 'pos.get_shift_summary', 'pos.list_shifts'] },
  { re: /احضر|حضور اليوم|حضور هذا|attendance today|attendance summary|presence du jour/, tools: ['read.attendance_summary'] },
  { re: /كشف حساب العميل|كشف العميل|customer statement/, tools: ['sales.get_customer_statement', 'sales.invoices_detailed'] },
  { re: /كشف حساب المورد|كشف المورد|supplier statement/, tools: ['purchases.supplier_statement'] },
  { re: /ميزان المراجعه|ميزان المراجعة|trial balance/, tools: ['accounting.get_trial_balance'] },
  { re: /قائمه الدخل|الارباح والخسائر|profit.*loss|income statement|compte de resultat/, tools: ['accounting.get_profit_loss'] },
  { re: /اعمار الديون|اعمار ذمم|ar aging|aging/, tools: ['sales.get_ar_aging', 'purchases.get_ap_aging_total'] },
  { re: /اقرار ضريبي|ضريبه القيمه المضافه|vat return|declaration tva|declaracion iva/, tools: ['tax.vat_return', 'tax.list_periods'] },
  { re: /دفعه|دفعات|بشكل جماعي|جماعيا|batch|bulk/, tools: DRAFT_BATCH_TOOLS },
  { re: /لوحه المؤشرات|داشبورد|مؤشرات الاداء|dashboard/, tools: ['reports.dashboard'] },
];

/** Multilingual token → canonical English tool-name tokens (for within-domain relevance ranking). */
const TOKEN_BRIDGE: Record<string, readonly string[]> = {
  // Arabic
  'فاتوره': ['invoice'], 'فواتير': ['invoice'], 'مبيعات': ['sales', 'revenue'], 'بيع': ['sales'],
  'شراء': ['purchase'], 'مشتريات': ['purchase'], 'عميل': ['customer'], 'عملاء': ['customer'], 'زبون': ['customer'],
  'مورد': ['supplier'], 'موردين': ['supplier'], 'منتج': ['product'], 'منتجات': ['product'], 'صنف': ['product'], 'اصناف': ['product'],
  'حساب': ['account'], 'حسابات': ['account'], 'قيود': ['journal', 'entries'], 'قيد': ['journal', 'entry'],
  'يوميه': ['journal'], 'سند': ['voucher'], 'قبض': ['receipt', 'receipt'], 'صرف': ['payment'], 'مصروف': ['expense'], 'مصروفات': ['expense'],
  'موظف': ['employee', 'employees'], 'موظفين': ['employee', 'employees'], 'راتب': ['payroll', 'salary'], 'رواتب': ['payroll'],
  'حضور': ['attendance'], 'اجازه': ['leave'], 'اجازات': ['leave'], 'نهايه': ['end', 'service'], 'خدمه': ['service'],
  'مخزون': ['stock', 'inventory'], 'مخازن': ['warehouses'], 'مستودع': ['warehouse'], 'تسويه': ['adjustment'],
  'تحويل': ['transfer', 'convert'], 'مردود': ['return', 'returns'], 'مرتجع': ['return'], 'تقرير': ['report'],
  'عروض': ['quotation', 'quotations'], 'عرض': ['get', 'list'], 'اعرض': ['get', 'list'], 'اظهر': ['list'],
  'انشئ': ['create'], 'سجل': ['create'], 'اضف': ['create'], 'اضافه': ['create'], 'ضيف': ['create'],
  'رحل': ['post'], 'ترحيل': ['post'], 'احذف': ['delete'], 'حذف': ['delete'], 'تعديل': ['update'], 'عدل': ['update'],
  'رصيد': ['balance'], 'ارصده': ['balance', 'aging'], 'ميزان': ['trial', 'balance'], 'ميزانيه': ['balance', 'sheet'],
  'ارباح': ['profit', 'loss'], 'خسائر': ['profit', 'loss'], 'تدفق': ['cash', 'flow'], 'ضريبه': ['vat', 'tax'],
  'افضل': ['top', 'best'], 'اعلي': ['top'], 'اقل': ['low'], 'قارن': ['compare'], 'مقارنه': ['compare'],
  'حركه': ['movements', 'ledger'], 'حركات': ['movements'], 'كشف': ['statement', 'ledger'], 'فرص': ['opportunity'], 'فرصه': ['opportunity'],
  'مهمه': ['task', 'tasks'], 'مهام': ['tasks'], 'فرع': ['branch'], 'فروع': ['branches'], 'خزنه': ['cash', 'box'], 'صندوق': ['cash', 'box'],
  'مؤشرات': ['dashboard', 'kpi'], 'داشبورد': ['dashboard'],
  // Multilingual verbs → canonical tool action tokens
  'creer': ['create'], 'cree': ['create'], 'enregistrer': ['create'], 'ajouter': ['create'],
  'modifier': ['update'], 'supprimer': ['delete'], 'comptabiliser': ['post'], 'comptabilise': ['post'],
  'crear': ['create'], 'registrar': ['create'], 'anadir': ['create'], 'agregar': ['create'],
  'eliminar': ['delete'], 'borrar': ['delete'], 'contabilizar': ['post'], 'contabiliza': ['post'],
  'بنود': ['lines', 'items'], 'اسعار': ['price', 'valuation'], 'سعر': ['price'], 'تكلفه': ['cost', 'production'],
  // French (folded accents)
  'facture': ['invoice'], 'factures': ['invoice'], 'client': ['customer'], 'fournisseur': ['supplier'], 'produit': ['product'],
  'compte': ['account'], 'ecriture': ['journal'], 'reglement': ['payment'], 'paiement': ['payment'], 'recu': ['receipt'],
  'depense': ['expense'], 'employe': ['employee'], 'salaire': ['payroll'], 'paie': ['payroll'], 'conge': ['leave'],
  'inventaire': ['inventory', 'stock'], 'entrepot': ['warehouse'], 'vente': ['sales'], 'ventes': ['sales'],
  'achat': ['purchase'], 'achats': ['purchase'], 'devis': ['quotation'], 'rapport': ['report'], 'solde': ['balance'],
  // Spanish (folded)
  'factura': ['invoice'], 'cliente': ['customer'], 'proveedor': ['supplier'], 'producto': ['product'],
  'cuenta': ['account'], 'asiento': ['journal'], 'pago': ['payment'], 'cobro': ['receipt'], 'recibo': ['receipt'],
  'gasto': ['expense'], 'empleado': ['employee'], 'nomina': ['payroll'], 'vacaciones': ['leave'],
  'inventario': ['inventory', 'stock'], 'almacen': ['warehouse'], 'venta': ['sales'], 'ventas': ['sales'],
  'compra': ['purchase'], 'compras': ['purchase'], 'presupuesto': ['quotation'], 'informe': ['report'], 'saldo': ['balance'],
  // English verbs/nouns handled directly by name segment overlap
};

function semanticIntentTokens(foldText: string): Set<string> {
  const out = new Set<string>();
  for (const tok of foldText.split(/\s+/).filter(Boolean)) {
    const bare = tok.replace(/^[^a-z0-9\u0600-\u06ff]+|[^a-z0-9\u0600-\u06ff]+$/g, '');
    if (!bare) continue;
    out.add(bare);
    const bridged = TOKEN_BRIDGE[bare] ?? TOKEN_BRIDGE[bare.replace(/^ال/, '')];
    if (bridged) for (const b of bridged) out.add(b);
  }
  return out;
}

const GENERIC_LOW_SIGNAL_TOKENS = new Set([
  'get', 'list', 'create', 'new', 'the', 'and', 'for', 'from', 'with', 'all', 'items', 'invoices', 'invoice',
]);

function toolRelevanceScore(tool: ToolDefinition, intentTokens: Set<string>): number {
  if (intentTokens.size === 0) return 0;
  const nameParts = tool.name.split(/[._]/).filter(Boolean);
  const segSet = new Set(nameParts);
  // Include English description verbs/keywords lightly for cross-domain specificity.
  const enDesc = EN_TOOL_DESCRIPTIONS[tool.name] ?? '';
  const descTokens = new Set(foldSearchText(enDesc).split(/\s+/).slice(0, 22).filter((t) => t.length >= 4));
  let score = 0;
  for (const tok of intentTokens) {
    if (tok.length < 2) continue;
    if (segSet.has(tok)) {
      score += GENERIC_LOW_SIGNAL_TOKENS.has(tok) ? 1 : 4;
    } else if (tok.length >= 4) {
      // Prefix-stem match on a name segment ("invoic" / "adjust" / "depreciat")
      const stem = tok.replace(/(?:ing|tion|ment|ed|es|s)$/, '');
      if (stem.length >= 4 && nameParts.some((s) => s.startsWith(stem))) score += 3;
      else if (descTokens.has(tok)) score += 0.75;
    }
  }
  return score;
}

function selectDomainTools(
  visible: ToolDefinition[],
  selected: Set<string>,
  prefixes: readonly string[],
  intentTokens: Set<string>,
): string[] {
  const matches = visible.filter((t) => prefixes.some((p) => t.name.startsWith(p)) && !selected.has(t.name));
  matches.sort((a, b) => {
    const sa = toolRelevanceScore(a, intentTokens);
    const sb = toolRelevanceScore(b, intentTokens);
    return sb - sa;
  });
  return matches.map((t) => t.name);
}

/** Compute the routed tool set for a cycle (RBAC-filtered, bounded ≤48). */
export function routeToolsForCycle(messages: LlmMessage[], extraToolNames: ReadonlySet<string> = new Set()): RoutedTools {
  const visible = getVisibleTools();
  const visibleByName = new Map(visible.map((t) => [t.name, t]));

  const selected = new Set<string>();
  for (const name of ALWAYS_ON_TOOLS) {
    if (visibleByName.has(name)) selected.add(name);
  }

  const intentText = recentUserText(messages, INTENT_LOOKBACK);
  const intentNorm = foldSearchText(intentText);
  const intentTokens = new Set(intentNorm.split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const semanticTokens = semanticIntentTokens(intentNorm);

  let routedByIntent = false;
  const matchedGroups: Array<{ group: DomainGroup; domains: string[] }> = [];

  const addGroupMatches = (group: DomainGroup, domainKey: string): void => {
    const domainTools = selectDomainTools(visible, selected, group.prefixes, semanticTokens);
    for (const name of domainTools) selected.add(name);
    // Record groups that actually contributed (or matched prefix even if empty for accounting round-robin bookkeeping).
    matchedGroups.push({ group, domains: [domainKey] });
  };

  for (const group of DOMAIN_GROUPS) {
    if (!group.keywords.some((k) => keywordMatches(intentNorm, intentTokens, k))) continue;
    routedByIntent = true;
    addGroupMatches(group, group.prefixes[0] ?? 'other');
  }

  // Intent-specific extra tool bundles (draft batch staging / memory / classify).
  if (DRAFT_BATCH_GROUP.keywords.some((k) => keywordMatches(intentNorm, intentTokens, k)) || textLooksLikeLongList(intentText)) {
    routedByIntent = true;
    for (const n of DRAFT_BATCH_TOOLS) if (visibleByName.has(n)) selected.add(n);
  }
  if (MEMORY_RE.test(intentNorm)) {
    routedByIntent = true;
    for (const n of MEMORY_TOOLS) if (visibleByName.has(n)) selected.add(n);
  }
  if (CLASSIFY_RE.test(intentNorm) || hasMediaInLatestUserTurn(messages)) {
    if (visibleByName.has('ai.classify_document')) selected.add('ai.classify_document');
  }

  // C1 workflow continuity: recent called tools keep their own domain routed.
  const recentCalled = recentCalledToolNames(messages, 6);
  for (const called of recentCalled) {
    if (visibleByName.has(called)) selected.add(called);
    if (called.startsWith('ai.') && DRAFT_BATCH_TOOLS.includes(called)) {
      for (const n of DRAFT_BATCH_TOOLS) if (visibleByName.has(n)) selected.add(n);
      routedByIntent = true;
    }
    for (const group of DOMAIN_GROUPS) {
      if (group.keywordOnly) continue;
      if (!group.prefixes.some((p) => called.startsWith(p))) continue;
      // Skip mega-reports group (keywordOnly already skipped) and skip groups
      // whose prefixes overlap matched groups only via mega catch-all — matched
      // groups are already represented; add missing narrow groups only.
      if (matchedGroups.some((mg) => mg.group === group)) continue;
      routedByIntent = true;
      addGroupMatches(group, group.prefixes[0] ?? 'other');
    }
  }

  // Adaptive expansion: tools model called this cycle + discovered via app.find_tools.
  for (const name of extraToolNames) {
    if (visibleByName.has(name)) selected.add(name);
  }

  // Pins (specific intent → exact tools promoted to tier 1, never sliced off).
  const pinSet = new Set<string>();
  for (const rule of PIN_RULES) {
    if (rule.re.test(intentNorm)) {
      for (const pin of rule.tools) {
        if (visibleByName.has(pin)) { selected.add(pin); pinSet.add(pin); }
      }
    }
  }

  const adaptiveSet = new Set<string>([...extraToolNames, ...recentCalled, ...pinSet]);
  const alwaysOnSet = new Set(ALWAYS_ON_TOOLS);
  const matchedGroupIdx = new Set<number>();
  for (const mg of matchedGroups) {
    const gi = DOMAIN_GROUPS.indexOf(mg.group);
    if (gi >= 0) matchedGroupIdx.add(gi);
  }

  // Per-NATURAL-domain buckets sorted by relevance score desc, then round-robin
  // across ONLY the buckets represented in this turn's matched domains. Using a
  // tool's natural domain (first narrow non-keywordOnly group whose prefix owns
  // it) prevents a mega "reports" bucket from duplicating/crowding all domains.
  const naturalDomainIndex = (name: string): number => {
    for (let g = 0; g < DOMAIN_GROUPS.length; g++) {
      const group = DOMAIN_GROUPS[g];
      if (group.keywordOnly) continue; // skip mega reports & analytics keyword-only groups for ownership
      if (group.prefixes.some((p) => name.startsWith(p))) return g;
    }
    return -1; // analytics / reports.* etc.
  };
  const naturalBuckets = new Map<number, ToolDefinition[]>();
  for (const t of visible) {
    if (!selected.has(t.name) || alwaysOnSet.has(t.name) || adaptiveSet.has(t.name)) continue;
    // Include a tool in round-robin if its natural domain matched OR it belongs
    // to any matched group's prefix (e.g. analytics.* when analytics matched).
    const nd = naturalDomainIndex(t.name);
    const inMatched = [...matchedGroupIdx].some((gi) => DOMAIN_GROUPS[gi].prefixes.some((p) => t.name.startsWith(p)));
    if (!inMatched) continue;
    // Non-narrow domains get distinct buckets: analytics.* and reports/read/etc.
    const bucketKey = nd >= 0 ? nd : (t.name.startsWith('analytics.') ? 101 : 102);
    if (!naturalBuckets.has(bucketKey)) naturalBuckets.set(bucketKey, []);
    naturalBuckets.get(bucketKey)!.push(t);
  }
  for (const bucket of naturalBuckets.values()) {
    bucket.sort((a, b) => toolRelevanceScore(b, semanticTokens) - toolRelevanceScore(a, semanticTokens));
  }

  const usedInBuckets = new Set<string>();
  const roundRobin: ToolDefinition[] = [];
  const maxBucketLen = Math.max(0, ...[...naturalBuckets.values()].map((b) => b.length));
  for (let pos = 0; pos < maxBucketLen; pos++) {
    for (const [, bucket] of [...naturalBuckets.entries()].sort((a, b) => a[0] - b[0])) {
      const t = bucket[pos];
      if (t && !usedInBuckets.has(t.name)) {
        usedInBuckets.add(t.name);
        roundRobin.push(t);
      }
    }
  }

  const coreTools = visible.filter((t) => selected.has(t.name) && alwaysOnSet.has(t.name));
  // Keep stable registry order for core caching; prioritize order of ALWAYS_ON_TOOLS instead.
  coreTools.sort((a, b) => ALWAYS_ON_TOOLS.indexOf(a.name) - ALWAYS_ON_TOOLS.indexOf(b.name));

  const adaptiveTools = visible
    .filter((t) => selected.has(t.name) && !alwaysOnSet.has(t.name) && adaptiveSet.has(t.name) && !usedInBuckets.has(t.name))
    .map((t) => ({ t, pri: pinSet.has(t.name) ? 0 : extraToolNames.has(t.name) ? 1 : 2 }))
    .sort((a, b) => a.pri - b.pri)
    .map((x) => x.t);

  const restTools = visible.filter((t) =>
    selected.has(t.name) && !alwaysOnSet.has(t.name) && !adaptiveSet.has(t.name) && !usedInBuckets.has(t.name),
  );

  const ordered = [...coreTools, ...adaptiveTools, ...roundRobin, ...restTools];
  const capped = ordered.length > MAX_ADVERTISED_TOOLS ? ordered.slice(0, MAX_ADVERTISED_TOOLS) : ordered;
  return {
    tools: capped,
    dropped: ordered.length - capped.length,
    routedByIntent,
  };
}

function textLooksLikeLongList(text: string): boolean {
  if (text.length < 500) return false;
  const lines = text.split(/\n+/).filter((l) => /^\s*(?:\d+[.)]|-|\*)\s+\S/.test(l));
  return lines.length >= 6;
}

export function describeRouting(routed: RoutedTools): string | null {
  if (routed.dropped > 0) {
    return `Tool router capped at ${MAX_ADVERTISED_TOOLS} tools (dropped ${routed.dropped})`;
  }
  return null;
}
