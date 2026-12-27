/**
 * Golden dataset (Phase-3) — curated Arabic cases for the DETERMINISTIC
 * layers of the agent (planner, router, entity decision, claims guard).
 * These are the parts of the system that must be right 100% of the time
 * because no LLM judgement sits behind them: a planner misread or a router
 * miss wastes turns or drops the one tool the turn needs.
 *
 * Cases are phrased as users actually write them (MSA + dialect + hamza
 * variants). Expectations are INTENT (what the system should do), not a
 * snapshot of current behavior — a failure here is a bug to fix in the
 * planner/router, not a case to weaken (unless the case itself is wrong,
 * which the failure detail will show).
 */

export interface PlannerCase {
  id: string;
  text: string;
  intent: string;
  writeTool?: string | null;
  lines?: Array<{ q: number; p?: number }>;
  paymentType?: 'cash' | 'credit';
  fiscalYear?: number;
  workOrderStatus?: string;
  plan?: string;
}

export const PLANNER_CASES: PlannerCase[] = [
  { id: 'sales-invoice-full', text: 'سجل فاتورة مبيعات للعميل محمد الأحمدي 10 وحدات كرتون بسعر 500', intent: 'sales.invoice', writeTool: 'sales.create_invoice', lines: [{ q: 10, p: 500 }] },
  { id: 'sales-invoice-cash', text: 'أنشئ فاتورة بيع نقدية للعميل علي 3 علب بسعر 200', intent: 'sales.invoice', writeTool: 'sales.create_invoice', paymentType: 'cash' },
  { id: 'purchases-undirected', text: 'سجل فاتورة من شركة الشجاع 5 صناديق بسعر 200', intent: 'purchases.invoice', writeTool: 'purchases.create_invoice', lines: [{ q: 5, p: 200 }] },
  { id: 'purchases-explicit', text: 'سجل فاتورة مشتريات من المورد خالد 20 كيس بسعر 150', intent: 'purchases.invoice', lines: [{ q: 20, p: 150 }] },
  { id: 'receipt-cash', text: 'سجل سند قبض نقدي من العميل أحمد بمبلغ 5000', intent: 'accounting.receipt', writeTool: 'accounting.create_receipt_voucher', paymentType: 'cash' },
  { id: 'payment-voucher', text: 'اصرف سند صرف للمورد خالد 3000 ريال', intent: 'accounting.payment', writeTool: 'accounting.create_payment_voucher' },
  { id: 'journal-balanced', text: 'قيد: مدين 1000 الصندوق، دائن 1000 المبيعات', intent: 'accounting.journal', writeTool: 'accounting.create_journal_entry' },
  { id: 'journal-unbalanced-asks', text: 'سجل قيد مدين 500000 الصندوق دائن 400000 البنك', intent: 'accounting.journal', plan: 'ask' },
  { id: 'work-order-create', text: 'أنشئ أمر تشغيل لإنتاج 100 وحدة', intent: 'manufacturing.work_order', writeTool: 'manufacturing.create_work_order' },
  { id: 'work-order-status', text: 'حول امر التشغيل الى قيد التنفيذ', intent: 'manufacturing.work_order_status', writeTool: 'manufacturing.update_work_order_status', workOrderStatus: 'in_progress' },
  { id: 'hr-operations', text: 'سجل حضور شهر 9 كاملاً لكل الموظفين واصدر كشف الراتب لشهر 9', intent: 'hr.operations', writeTool: null },
  { id: 'lead-create', text: 'أضف عميل محتمل جديد اسمه سارة', intent: 'crm.lead', writeTool: 'crm.create_lead' },
  { id: 'employee-create', text: 'أضف موظف جديد اسمه عمر', intent: 'hr.employee', writeTool: 'hr.create_employee' },
  { id: 'product-create', text: 'أضف منتج جديد اسمه عصير مانجو', intent: 'inventory.product', writeTool: 'inventory.create_product' },
  { id: 'pos-sale', text: 'سجل بيع في الكاشير بمبلغ 250', intent: 'pos.sale', writeTool: 'pos.checkout_sale' },
  { id: 'question-not-write', text: 'ما رصيد العميل محمد؟', intent: 'report.read', writeTool: null, plan: 'report-read' },
  { id: 'tax-period', text: 'إقفال السنة المالية 2025', intent: 'tax.period', fiscalYear: 2025 },
  { id: 'arabic-indic-digits', text: 'سجل فاتورة بيع لزبون علي بـ ١٠ كراتين بسعر ٣٠٠', intent: 'sales.invoice', lines: [{ q: 10, p: 300 }] },
  { id: 'hamza-variants', text: 'أنشئ أمر تشغيل 50 علبة', intent: 'manufacturing.work_order' },
  { id: 'settings-manage', text: 'أنشئ صندوق جديد', intent: 'settings.manage', writeTool: null },
  // ── Multilingual golden cases (English, French, Spanish) ──
  { id: 'sales-en-cash', text: 'Create a cash sales invoice for customer Ali: 3 boxes at 200 each', intent: 'sales.invoice', writeTool: 'sales.create_invoice', paymentType: 'cash', lines: [{ q: 3, p: 200 }] },
  { id: 'sales-fr-decimal', text: 'Crée une facture de vente pour le client Ahmed 12 cartons à 12,50 € en espèces', intent: 'sales.invoice', writeTool: 'sales.create_invoice', paymentType: 'cash', lines: [{ q: 12, p: 12.5 }] },
  { id: 'sales-es-cash', text: 'Crea una factura de venta para el cliente Carlos Pérez 8 cajas a 250 en efectivo', intent: 'sales.invoice', writeTool: 'sales.create_invoice', paymentType: 'cash' },
  { id: 'purchases-fr', text: 'Facture d’achat du fournisseur Société Lumière 20 unités à 100', intent: 'purchases.invoice', writeTool: 'purchases.create_invoice' },
  { id: 'payment-en', text: 'Pay the supplier Al-Masri 3000 via bank transfer', intent: 'accounting.payment', writeTool: 'accounting.create_payment_voucher' },
  { id: 'receipt-es', text: 'Cobrar un recibo del cliente Ahmed por 800', intent: 'accounting.receipt', writeTool: 'accounting.create_receipt_voucher' },
  { id: 'journal-en', text: 'Debit 1000 Cash account, credit 1000 Sales account', intent: 'accounting.journal', writeTool: 'accounting.create_journal_entry' },
  { id: 'report-en-compare', text: 'What were our sales this month? Compare with last month', intent: 'report.read', writeTool: null, plan: 'report-read' },
  { id: 'report-es-last-month', text: '¿Cuánto vendimos el mes pasado?', intent: 'report.read', writeTool: null, plan: 'report-read' },
];

export interface RouterCase {
  id: string;
  text: string;
  /** Exact tool name that must be advertised. */
  expectTool?: string;
  /** Or: at least one tool with this prefix must be advertised. */
  expectPrefix?: string;
}

export const ROUTER_CASES: RouterCase[] = [
  { id: 'sales-invoices', text: 'اعرض فواتير المبيعات هذا الشهر', expectTool: 'sales.get_invoices' },
  { id: 'purchases-create', text: 'سجل فاتورة مشتريات جديدة', expectTool: 'purchases.create_invoice' },
  { id: 'inventory-stock', text: 'كم المخزون الراكد عندنا؟', expectTool: 'inventory.low_stock_alert' },
  { id: 'customer-statement', text: 'اعرض كشف حساب العميل محمد', expectTool: 'sales.get_customer_statement' },
  { id: 'profit-loss-report', text: 'أريد تقرير الأرباح والخسائر', expectTool: 'accounting.get_profit_loss' },
  { id: 'pos-shift', text: 'افتح وردية الكاشير', expectTool: 'pos.get_active_shift' },
  { id: 'dialect-egyptian', text: 'عاوز أشوف فواتير البيع', expectTool: 'sales.get_invoices' },
  { id: 'hr-payroll', text: 'طلع لي كشف رواتب الموظفين', expectTool: 'hr.get_employees' },
  { id: 'hr-attendance-day', text: 'ما هو حضور اليوم؟', expectTool: 'read.attendance_summary' },
  { id: 'tax-vat', text: 'ما هي ضريبة القيمة المضافة هذا الشهر؟', expectPrefix: 'tax.' },
  { id: 'manufacturing-order', text: 'سجل أمر تشغيل جديد', expectTool: 'manufacturing.create_work_order' },
  { id: 'inventory-movements', text: 'اعرض حركات المخزون هذا الشهر', expectTool: 'inventory.movements_detailed' },
  { id: 'inventory-valuation', text: 'ما قيمة المخزون الحالي؟', expectTool: 'inventory.stock_valuation' },
  // ── Phase-0: analytics.* had ZERO router coverage, which is exactly why
  // the family shipped in v0.52.0 unreachable (no domain group, not
  // ALWAYS-ON). These cases pin it against regression.
  { id: 'analytics-explorer', text: 'افتح مستكشف التحليلات', expectTool: 'analytics.query' },
  { id: 'analytics-views', text: 'ما هي مناظر التحليل المتاحة؟', expectTool: 'analytics.list_views' },
  { id: 'analytics-saved-query', text: 'شغل الاستعلام المحفوظ أعلى العملاء', expectTool: 'analytics.run_saved_query' },
  { id: 'analytics-adhoc', text: 'حلل المبيعات حسب المستخدم في الربع الأخير', expectTool: 'analytics.query' },
  // Analysis vocabulary must also keep the explorer in view next to reports.
  { id: 'analytics-alongside-reports', text: 'أعطي تحليل مفصل للمبيعات حسب المنتج', expectPrefix: 'analytics.' },
  // Multilingual router cases (ensure multilingual phrases route real tools, not generic core only).
  { id: 'router-en-sales', text: 'Show customer sales invoices this month', expectTool: 'sales.get_invoices' },
  { id: 'router-en-purchases', text: 'Create a purchase invoice from supplier Al-Amin', expectTool: 'purchases.create_invoice' },
  { id: 'router-fr-purchases', text: 'Crée une facture d’achat fournisseur', expectTool: 'purchases.create_invoice' },
  { id: 'router-fr-purchases-prefix', text: 'Facture d’achat du fournisseur Lumière', expectPrefix: 'purchases.' },
  { id: 'router-es-invoice', text: 'Crea una factura de compra del proveedor', expectTool: 'purchases.create_invoice' },
  { id: 'router-en-payment', text: 'Pay the supplier via a payment voucher', expectTool: 'accounting.create_payment_voucher' },
  { id: 'router-fr-tax', text: 'Afficher la déclaration de TVA et le tax period', expectPrefix: 'tax.' },
];

export interface EntityCase {
  id: string;
  candidates: Array<{ id: string; name: string; confidence: number }>;
  expectedStatus: 'same' | 'confirm' | 'missing';
  expectedWinnerId?: string;
}

export const ENTITY_CASES: EntityCase[] = [
  { id: 'confident-single', candidates: [{ id: 'c1', name: 'محمد الأحمدي', confidence: 0.97 }], expectedStatus: 'same', expectedWinnerId: 'c1' },
  { id: 'near-tie-confirms', candidates: [{ id: 'c1', name: 'محمد الأحمدي', confidence: 0.93 }, { id: 'c2', name: 'محمد الأحمد', confidence: 0.91 }], expectedStatus: 'confirm' },
  { id: 'mid-band-confirms', candidates: [{ id: 'c1', name: 'شركة الأمل', confidence: 0.7 }], expectedStatus: 'confirm' },
  { id: 'weak-is-missing', candidates: [{ id: 'c1', name: 'شركة الأمل', confidence: 0.42 }], expectedStatus: 'missing' },
  { id: 'clear-winner-over-rival', candidates: [{ id: 'c1', name: 'أبو العز', confidence: 0.95 }, { id: 'c2', name: 'أبو العزة', confidence: 0.7 }], expectedStatus: 'same', expectedWinnerId: 'c1' },
  { id: 'empty-is-missing', candidates: [], expectedStatus: 'missing' },
  { id: 'boundary-085-same', candidates: [{ id: 'c1', name: 'الحد الفاصل', confidence: 0.85 }], expectedStatus: 'same', expectedWinnerId: 'c1' },
  { id: 'boundary-055-confirm', candidates: [{ id: 'c1', name: 'الحد الأدنى', confidence: 0.55 }], expectedStatus: 'confirm' },
];

export interface ClaimsCase {
  id: string;
  text: string;
  business?: boolean;
  global?: boolean;
}

export const CLAIMS_CASES: ClaimsCase[] = [
  { id: 'ar-claim-doc', text: 'قمت بإنشاء فاتورة INV-0012 وهي مرحّلة', business: true },
  { id: 'ar-claim-noun', text: 'أنشأت العميل بنجاح', business: true },
  { id: 'en-claim', text: 'Created invoice INV-1042 successfully', business: true },
  { id: 'ar-question', text: 'هل أنشأت العميل؟', business: false },
  { id: 'vague-ack', text: 'تم كل شيء بنجاح', business: false, global: false },
  { id: 'global-ar', text: 'تم إنجاز كافة المهام المطلوبة بنجاح', global: true },
  { id: 'global-en', text: 'All tasks are completed now', global: true },
  { id: 'scoped-read', text: 'انتهيت من البحث عن العملاء', global: false },
  { id: 'report-existing', text: 'ما هي حالة أمر التشغيل WO-0003؟', business: false },
  { id: 'fr-claim-doc', text: "J'ai créé la facture INV-1042 avec succès", business: true },
  { id: 'fr-question', text: 'Avez-vous créé la facture INV-1042 ?', business: false },
  { id: 'es-claim-doc', text: 'He creado la factura INV-2044 correctamente', business: true },
  { id: 'es-question', text: '¿Creé la factura INV-2044?', business: false },
  { id: 'es-global', text: 'Todas las tareas están completadas', global: true },
];
