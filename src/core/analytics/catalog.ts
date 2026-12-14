import type { AnalyticsDomain, AnalyticsViewEntry, CatalogColumn } from './types';
import { DISCOVERED_VIEW_COLUMNS } from './discoveredColumns.generated';

/**
 * Analytics catalog — the single registry of all v_* views (66).
 * Core views carry curated key columns (kind/type/AR+EN labels); the rest
 * declare no columns and are fully discovered from information_schema at
 * runtime (queryEngine.mergeDiscoveredColumns). Curated always wins.
 */

const dim = (name: string, ar: string, en: string): CatalogColumn => ({ name, kind: 'dimension', type: 'string', labelAr: ar, labelEn: en });
const meas = (name: string, ar: string, en: string): CatalogColumn => ({ name, kind: 'measure', type: 'number', labelAr: ar, labelEn: en });
const dateC = (name: string, ar: string, en: string): CatalogColumn => ({ name, kind: 'date', type: 'date', labelAr: ar, labelEn: en });
const idC = (name: string, ar: string, en: string): CatalogColumn => ({ name, kind: 'id', type: 'string', labelAr: ar, labelEn: en });
const boolC = (name: string, ar: string, en: string): CatalogColumn => ({ name, kind: 'dimension', type: 'boolean', labelAr: ar, labelEn: en });

export const ANALYTICS_DOMAIN_LABELS: Record<AnalyticsDomain, { ar: string; en: string }> = {
  sales: { ar: 'المبيعات', en: 'Sales' },
  purchases: { ar: 'المشتريات', en: 'Purchases' },
  accounting: { ar: 'الحسابات والصناديق', en: 'Accounting & Cash' },
  inventory: { ar: 'المخازن والأصناف', en: 'Inventory & Products' },
  parties: { ar: 'العملاء والموردون', en: 'Customers & Suppliers' },
  hr: { ar: 'الموظفون والرواتب', en: 'HR & Payroll' },
  pos: { ar: 'نقاط البيع', en: 'POS' },
  manufacturing: { ar: 'التصنيع', en: 'Manufacturing' },
  crm: { ar: 'علاقات العملاء', en: 'CRM' },
  settings: { ar: 'الإعدادات والضريبة', en: 'Settings & Tax' },
};

const flags = [
  boolC('is_deleted', 'محذوف', 'Deleted'),
  boolC('is_cancelled', 'ملغي', 'Cancelled'),
  boolC('is_draft', 'مسودة', 'Draft'),
  boolC('is_posted', 'مرحّل', 'Posted'),
];

export const ANALYTICS_CATALOG: AnalyticsViewEntry[] = [
  // ─── SALES ────────────────────────────────────────────────────────────────
  {
    name: 'v_sales_invoices_full', domain: 'sales', permission: 'sales.view',
    labelAr: 'فواتير المبيعات (كاملة)', labelEn: 'Sales Invoices (Full)',
    descriptionAr: 'فواتير المبيعات ببيانات العميل والصندوق وحالة الدفع والاستحقاق ومجاميع القيد. المستحق = الإجمالي - المدفوع.',
    dateColumn: 'doc_date',
    columns: [
      idC('id', 'المعرف', 'ID'), dim('invoice_number', 'رقم الفاتورة', 'Invoice #'), dim('reference', 'مرجع ورقي', 'Paper Ref'),
      dim('customer_name', 'العميل', 'Customer'), dim('customer_tax_number', 'الرقم الضريبي', 'Tax #'),
      dateC('doc_date', 'التاريخ', 'Date'), dateC('due_date', 'الاستحقاق', 'Due Date'),
      meas('subtotal', 'الصافي قبل الضريبة', 'Subtotal'), meas('discount_amount', 'الخصم', 'Discount'),
      meas('vat_amount', 'الضريبة', 'VAT'), meas('total_amount', 'الإجمالي', 'Total'),
      meas('paid_amount', 'المدفوع', 'Paid'), meas('outstanding_amount', 'المستحق', 'Outstanding'),
      meas('base_currency_amount', 'الإجمالي بالأساسي', 'Total (Base)'), meas('base_outstanding_amount', 'المستحق بالأساسي', 'Outstanding (Base)'),
      dim('currency_code', 'العملة', 'Currency'), dim('status', 'الحالة', 'Status'), dim('payment_type', 'نوع الدفع', 'Payment Type'),
      dim('payment_state', 'حالة الدفع المشتقة', 'Payment State'), meas('line_count', 'عدد البنود', 'Lines'),
      meas('days_overdue', 'أيام التأخير', 'Days Overdue'), boolC('is_overdue', 'متأخر', 'Overdue'),
      boolC('is_pos', 'نقطة بيع', 'POS'), dim('cash_box_name', 'الصندوق', 'Cash Box'),
      dim('created_by_name', 'أُنشئت بواسطة', 'Created By'), ...flags,
    ],
  },
  {
    name: 'v_sales_invoice_lines_full', domain: 'sales', permission: 'sales.view',
    labelAr: 'بنود فواتير المبيعات', labelEn: 'Sales Invoice Lines',
    descriptionAr: 'بنود فواتير المبيعات مع المنتج والتصنيف والوحدة وربحية السطر من لقطة التكلفة والخصم الموزع تناسبياً.',
    dateColumn: 'doc_date',
    columns: [
      dim('invoice_number', 'رقم الفاتورة', 'Invoice #'), dim('customer_name', 'العميل', 'Customer'),
      dateC('doc_date', 'التاريخ', 'Date'), dim('product_code', 'كود الصنف', 'SKU Code'), dim('product_name_ar', 'الصنف', 'Product'),
      dim('category_name', 'التصنيف', 'Category'), dim('product_type_name', 'نوع الصنف', 'Type'), dim('unit_name', 'الوحدة', 'Unit'),
      meas('quantity', 'الكمية', 'Qty'), meas('base_quantity', 'الكمية بالأساسية', 'Base Qty'),
      meas('unit_price', 'سعر البيع', 'Unit Price'), meas('line_total', 'إجمالي السطر', 'Line Total'),
      meas('effective_unit_cost', 'تكلفة الوحدة الفعالة', 'Eff. Cost'), meas('gross_profit_line', 'ربح السطر', 'Gross Profit'),
      meas('margin_pct', 'هامش الربح %', 'Margin %'), meas('allocated_discount', 'حصة الخصم', 'Allocated Discount'),
      meas('net_line_revenue', 'صافي إيراد السطر', 'Net Revenue'), dim('invoice_status', 'حالة الفاتورة', 'Invoice Status'),
      boolC('is_deleted', 'محذوف', 'Deleted'), boolC('is_cancelled', 'ملغي', 'Cancelled'),
    ],
  },
  {
    name: 'v_sales_returns_full', domain: 'sales', permission: 'sales.view',
    labelAr: 'مردودات المبيعات', labelEn: 'Sales Returns',
    descriptionAr: 'مردودات المبيعات مع الفاتورة الأصلية وسبب الارتجاع. الأثر المالي عند الترحيل فقط.',
    dateColumn: 'doc_date',
    columns: [
      dim('return_number', 'رقم المرتجع', 'Return #'), dim('original_invoice_number', 'الفاتورة الأصلية', 'Original Invoice'),
      dim('customer_name', 'العميل', 'Customer'), dateC('doc_date', 'التاريخ', 'Date'),
      meas('total_amount', 'الإجمالي', 'Total'), meas('vat_amount', 'الضريبة', 'VAT'),
      meas('base_currency_amount', 'بالأساسي', 'Base'), dim('reason', 'السبب', 'Reason'), dim('status', 'الحالة', 'Status'),
      meas('line_count', 'عدد البنود', 'Lines'), ...flags,
    ],
  },
  {
    name: 'v_sales_return_lines_full', domain: 'sales', permission: 'sales.view',
    labelAr: 'بنود مردودات المبيعات', labelEn: 'Sales Return Lines',
    descriptionAr: 'بنود مردودات المبيعات مع الأصناف والفاتورة الأصلية.',
    dateColumn: 'doc_date',
    columns: [
      dim('return_number', 'رقم المرتجع', 'Return #'), dim('original_invoice_number', 'الفاتورة الأصلية', 'Original'),
      dim('product_name_ar', 'الصنف', 'Product'), dim('category_name', 'التصنيف', 'Category'),
      meas('quantity', 'الكمية', 'Qty'), meas('unit_price', 'السعر', 'Price'), meas('line_total', 'الإجمالي', 'Total'),
      meas('estimated_gross_line', 'ربح تقديري', 'Est. Gross'), dim('return_status', 'الحالة', 'Status'),
    ],
  },
  {
    name: 'v_quotations_full', domain: 'sales', permission: 'sales.view',
    labelAr: 'عروض الأسعار', labelEn: 'Quotations',
    descriptionAr: 'عروض أسعار المبيعات مع العميل وأيام الصلاحية وعلم الانتهاء.',
    dateColumn: 'doc_date',
    columns: [
      dim('quotation_number', 'رقم العرض', 'Quote #'), dim('customer_name', 'العميل', 'Customer'),
      dateC('doc_date', 'التاريخ', 'Date'), dateC('expiry_date', 'الانتهاء', 'Expiry'),
      meas('total_amount', 'الإجمالي', 'Total'), dim('status', 'الحالة', 'Status'),
      meas('days_to_expiry', 'أيام للانتهاء', 'Days to Expiry'), boolC('is_expired', 'منتهي', 'Expired'),
      meas('line_count', 'عدد البنود', 'Lines'),
    ],
  },
  {
    name: 'v_quotation_lines_full', domain: 'sales', permission: 'sales.view',
    labelAr: 'بنود عروض الأسعار', labelEn: 'Quotation Lines',
    descriptionAr: 'بنود عروض الأسعار مع الأصناف وخصم السطر.',
    dateColumn: 'doc_date',
    columns: [
      dim('quotation_number', 'رقم العرض', 'Quote #'), dim('product_name_ar', 'الصنف', 'Product'),
      meas('quantity', 'الكمية', 'Qty'), meas('unit_price', 'السعر', 'Price'),
      meas('discount_percent', 'خصم السطر %', 'Line Discount %'), meas('line_total', 'الإجمالي', 'Total'),
      dim('quotation_status', 'الحالة', 'Status'),
    ],
  },
  // ─── PURCHASES ────────────────────────────────────────────────────────────
  {
    name: 'v_purchase_invoices_full', domain: 'purchases', permission: 'purchases.view',
    labelAr: 'فواتير المشتريات (كاملة)', labelEn: 'Purchase Invoices (Full)',
    descriptionAr: 'فواتير المشتريات ببيانات المورد وأمر الشراء المرتبط وحالة الدفع والاستحقاق.',
    dateColumn: 'doc_date',
    columns: [
      dim('invoice_number', 'رقم الفاتورة', 'Invoice #'), dim('supplier_name', 'المورد', 'Supplier'),
      dim('purchase_order_number', 'أمر الشراء', 'PO'), dateC('doc_date', 'التاريخ', 'Date'), dateC('due_date', 'الاستحقاق', 'Due'),
      meas('subtotal', 'الصافي', 'Subtotal'), meas('discount_amount', 'الخصم', 'Discount'), meas('vat_amount', 'الضريبة', 'VAT'),
      meas('total_amount', 'الإجمالي', 'Total'), meas('paid_amount', 'المدفوع', 'Paid'),
      meas('outstanding_amount', 'المستحق', 'Outstanding'), meas('base_outstanding_amount', 'المستحق بالأساسي', 'Outstanding (Base)'),
      dim('currency_code', 'العملة', 'Currency'), dim('status', 'الحالة', 'Status'), dim('payment_state', 'حالة الدفع', 'Payment State'),
      meas('line_count', 'عدد البنود', 'Lines'), meas('days_overdue', 'أيام التأخير', 'Days Overdue'),
      dim('created_by_name', 'أُنشئت بواسطة', 'Created By'), ...flags,
    ],
  },
  {
    name: 'v_purchase_invoice_lines_full', domain: 'purchases', permission: 'purchases.view',
    labelAr: 'بنود فواتير المشتريات', labelEn: 'Purchase Invoice Lines',
    descriptionAr: 'بنود فواتير المشتريات؛ قد يكون المنتج فارغاً لبنود المصروفات الحرة.',
    dateColumn: 'doc_date',
    columns: [
      dim('invoice_number', 'رقم الفاتورة', 'Invoice #'), dim('supplier_name', 'المورد', 'Supplier'),
      dim('product_name_ar', 'الصنف', 'Product'), dim('description', 'الوصف الحر', 'Description'),
      dim('category_name', 'التصنيف', 'Category'), meas('quantity', 'الكمية', 'Qty'),
      meas('unit_price', 'سعر الشراء', 'Unit Price'), meas('line_total', 'الإجمالي', 'Total'),
      meas('price_variance_vs_product_cost', 'فرق السعر عن التكلفة', 'Price Variance'), dim('invoice_status', 'الحالة', 'Status'),
    ],
  },
  {
    name: 'v_purchase_returns_full', domain: 'purchases', permission: 'purchases.view',
    labelAr: 'مردودات المشتريات', labelEn: 'Purchase Returns',
    descriptionAr: 'مردودات المشتريات مع الفاتورة الأصلية وسبب الإرجاع.',
    dateColumn: 'doc_date',
    columns: [
      dim('return_number', 'رقم المرتجع', 'Return #'), dim('original_invoice_number', 'الفاتورة الأصلية', 'Original'),
      dim('supplier_name', 'المورد', 'Supplier'), dateC('doc_date', 'التاريخ', 'Date'),
      meas('total_amount', 'الإجمالي', 'Total'), meas('base_currency_amount', 'بالأساسي', 'Base'),
      dim('reason', 'السبب', 'Reason'), dim('status', 'الحالة', 'Status'), ...flags,
    ],
  },
  {
    name: 'v_purchase_return_lines_full', domain: 'purchases', permission: 'purchases.view',
    labelAr: 'بنود مردودات المشتريات', labelEn: 'Purchase Return Lines',
    descriptionAr: 'بنود مردودات المشتريات مع الأصناف والفاتورة الأصلية.',
    dateColumn: 'doc_date',
    columns: [
      dim('return_number', 'رقم المرتجع', 'Return #'), dim('product_name_ar', 'الصنف', 'Product'),
      meas('quantity', 'الكمية', 'Qty'), meas('unit_price', 'السعر', 'Price'), meas('line_total', 'الإجمالي', 'Total'),
      dim('return_status', 'الحالة', 'Status'),
    ],
  },
  {
    name: 'v_purchase_orders_full', domain: 'purchases', permission: 'purchases.view',
    labelAr: 'أوامر الشراء', labelEn: 'Purchase Orders',
    descriptionAr: 'أوامر الشراء مع المورد ونسبة الاستلام والكمية المتبقية.',
    dateColumn: 'doc_date',
    columns: [
      dim('order_number', 'رقم الأمر', 'PO #'), dim('supplier_name', 'المورد', 'Supplier'),
      dateC('doc_date', 'التاريخ', 'Date'), dateC('expected_date', 'التوقع', 'Expected'),
      meas('total_amount', 'الإجمالي', 'Total'), dim('status', 'الحالة', 'Status'),
      meas('ordered_qty', 'المطلوب', 'Ordered'), meas('received_qty', 'المستلم', 'Received'),
      meas('remaining_qty', 'المتبقي', 'Remaining'), meas('received_pct', 'نسبة الاستلام %', 'Received %'),
      boolC('is_overdue_expected', 'تأخر عن التوقع', 'Overdue'), dim('created_by_name', 'أُنشئ بواسطة', 'Created By'),
    ],
  },
  {
    name: 'v_purchase_order_lines_full', domain: 'purchases', permission: 'purchases.view',
    labelAr: 'بنود أوامر الشراء', labelEn: 'Purchase Order Lines',
    descriptionAr: 'بنود أوامر الشراء مع المستلم والمتبقي لكل سطر.',
    dateColumn: 'doc_date',
    columns: [
      dim('order_number', 'رقم الأمر', 'PO #'), dim('product_name_ar', 'الصنف', 'Product'),
      meas('quantity', 'المطلوب', 'Ordered'), meas('received_quantity', 'المستلم', 'Received'),
      meas('remaining_quantity', 'المتبقي', 'Remaining'), meas('received_pct', 'نسبة الاستلام %', 'Received %'),
      meas('unit_price', 'السعر', 'Price'), meas('line_total', 'الإجمالي', 'Total'),
    ],
  },
  // ─── PARTIES / INVENTORY ──────────────────────────────────────────────────
  {
    name: 'v_customers_full', domain: 'parties', permission: 'sales.view',
    labelAr: 'العملاء (بالمجاميع)', labelEn: 'Customers (Aggregated)',
    descriptionAr: 'العملاء مع الرصيد المخزن وإجماليات مرجّعة والمستحق الآجل ونسبة استغلال الحد الائتماني.',
    dateColumn: null,
    columns: [
      dim('code', 'الكود', 'Code'), dim('name', 'الاسم', 'Name'), dim('phone', 'الجوال', 'Phone'), dim('tax_number', 'الرقم الضريبي', 'Tax #'),
      meas('credit_limit', 'حد الائتمان', 'Credit Limit'), meas('stored_balance', 'الرصيد المخزن', 'Stored Balance'),
      meas('invoice_count', 'عدد الفواتير', 'Invoices'), meas('invoiced_total_base', 'إجمالي الفواتير بالأساسي', 'Invoiced (Base)'),
      meas('open_ar_base', 'المستحق الآجل بالأساسي', 'Open A/R (Base)'), meas('returns_total_base', 'المردودات بالأساسي', 'Returns (Base)'),
      meas('receipts_total_base', 'المقبوض بالأساسي', 'Receipts (Base)'), meas('credit_utilization_pct', 'استغلال الحد %', 'Utilization %'),
      boolC('is_active', 'نشط', 'Active'),
    ],
  },
  {
    name: 'v_suppliers_full', domain: 'parties', permission: 'purchases.view',
    labelAr: 'الموردون (بالمجاميع)', labelEn: 'Suppliers (Aggregated)',
    descriptionAr: 'الموردون مع الرصيد المخزن وإجماليات مرجّعة والمستحق الآجل.',
    dateColumn: null,
    columns: [
      dim('code', 'الكود', 'Code'), dim('name', 'الاسم', 'Name'), dim('phone', 'الجوال', 'Phone'), dim('tax_number', 'الرقم الضريبي', 'Tax #'),
      meas('stored_balance', 'الرصيد المخزن', 'Stored Balance'), meas('invoice_count', 'عدد الفواتير', 'Invoices'),
      meas('invoiced_total_base', 'إجمالي الفواتير بالأساسي', 'Invoiced (Base)'), meas('open_ap_base', 'المستحق الآجل بالأساسي', 'Open A/P (Base)'),
      meas('returns_total_base', 'المردودات بالأساسي', 'Returns (Base)'), meas('payments_total_base', 'المدفوع بالأساسي', 'Payments (Base)'),
      boolC('is_active', 'نشط', 'Active'),
    ],
  },
  {
    name: 'v_products_full', domain: 'inventory', permission: 'inventory.view',
    labelAr: 'الأصناف (بالمخزون)', labelEn: 'Products (With Stock)',
    descriptionAr: 'الأصناف مع التصنيفات ونوع الصنف وإجمالي المخزون وقيمته وأعلام انخفاض المخزون.',
    dateColumn: 'created_at',
    columns: [
      dim('code', 'الكود', 'Code'), dim('name_ar', 'الاسم', 'Name'), dim('barcode', 'الباركود', 'Barcode'), dim('sku', 'SKU', 'SKU'),
      dim('category_name', 'التصنيف الرئيسي', 'Category'), dim('product_type_name', 'النوع', 'Type'),
      meas('cost_price', 'التكلفة', 'Cost'), meas('sale_price', 'سعر البيع', 'Sale Price'),
      meas('current_stock_qty', 'المخزون الحالي', 'Stock Qty'), meas('stock_value_at_cost', 'قيمة المخزون', 'Stock Value'),
      meas('warehouse_count', 'عدد المستودعات', 'Warehouses'), boolC('is_low_stock', 'منخفض (نقطة طلب)', 'Low Stock'),
      boolC('is_below_min', 'دون الحد الأدنى', 'Below Min'), boolC('is_active', 'نشط', 'Active'),
    ],
  },
  {
    name: 'v_stock_movements_full', domain: 'inventory', permission: 'inventory.view',
    labelAr: 'حركات المخزون', labelEn: 'Stock Movements',
    descriptionAr: 'حركات المخزون مع الصنف والمستودع والفرع والطرف المستنتج من رقم مرجع الفاتورة. الموجب دخول والسالب خروج.',
    dateColumn: 'created_at',
    columns: [
      dim('product_name_ar', 'الصنف', 'Product'), dim('warehouse_name', 'المستودع', 'Warehouse'), dim('branch_name', 'الفرع', 'Branch'),
      dim('type', 'النوع', 'Type'), meas('quantity', 'الكمية', 'Qty'), meas('signed_quantity', 'موقعة', 'Signed Qty'),
      dim('reference', 'المرجع', 'Reference'), dim('party_name', 'الطرف', 'Party'), dateC('created_at', 'التاريخ', 'Date'),
      dim('created_by_name', 'بواسطة', 'By'),
    ],
  },
  // ─── ACCOUNTING ───────────────────────────────────────────────────────────
  {
    name: 'v_accounts_full', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'شجرة الحسابات', labelEn: 'Chart of Accounts',
    descriptionAr: 'الحسابات مع الأب والعمق والجذر. الرصيد المخزن لحظي — حركات الفترة من المناظر الشهرية.',
    dateColumn: 'created_at',
    columns: [
      dim('code', 'الكود', 'Code'), dim('name_ar', 'الاسم', 'Name'), dim('parent_code', 'كود الأب', 'Parent Code'),
      dim('type', 'النوع', 'Type'), dim('nature', 'الطبيعة', 'Nature'), boolC('is_group', 'تجميعي', 'Group'),
      meas('stored_balance', 'الرصيد المخزن', 'Stored Balance'), meas('opening_amount', 'الافتتاحي', 'Opening'),
      meas('depth', 'المستوى', 'Depth'), dim('root_code', 'كود الجذر', 'Root Code'), boolC('is_active', 'نشط', 'Active'),
    ],
  },
  {
    name: 'v_transactions_full', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'القيود (الترويسة)', labelEn: 'Journal Transactions',
    descriptionAr: 'ترويسات القيود مع المنشئ ومجاميع المدين والدائن وأعلام الحالة والحذف.',
    dateColumn: 'doc_date',
    columns: [
      dim('reference', 'المرجع', 'Reference'), dim('description', 'الوصف', 'Description'), dateC('doc_date', 'التاريخ', 'Date'),
      meas('total_amount', 'المبلغ', 'Amount'), dim('status', 'الحالة', 'Status'),
      meas('total_debit', 'مدين', 'Debit'), meas('total_credit', 'دائن', 'Credit'), meas('line_count', 'الأسطر', 'Lines'),
      dim('created_by_name', 'بواسطة', 'By'), ...flags,
    ],
  },
  {
    name: 'v_journal_entries_full', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'أسطر القيود', labelEn: 'Journal Entry Lines',
    descriptionAr: 'أسطر القيود كاملة مع تاريخ ومرجع القيد وحساب الكود والنوع والأب. الموقعة = مدين - دائن.',
    dateColumn: 'doc_date',
    columns: [
      dateC('doc_date', 'التاريخ', 'Date'), dim('reference', 'مرجع القيد', 'Reference'),
      dim('account_code', 'كود الحساب', 'Account Code'), dim('account_name_ar', 'الحساب', 'Account'),
      dim('account_type', 'نوع الحساب', 'Type'), meas('debit', 'مدين', 'Debit'), meas('credit', 'دائن', 'Credit'),
      meas('signed_amount', 'الموقعة', 'Signed'), dim('transaction_status', 'حالة القيد', 'TX Status'),
      dim('memo', 'البيان', 'Memo'), boolC('is_deleted', 'محذوف', 'Deleted'),
    ],
  },
  {
    name: 'v_receipts_full', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'سندات القبض', labelEn: 'Receipt Vouchers',
    descriptionAr: 'سندات القبض مع العميل والفاتورة والصندوق والمبلغ غير المطبق.',
    dateColumn: 'doc_date',
    columns: [
      dim('voucher_number', 'رقم السند', 'Voucher #'), dateC('doc_date', 'التاريخ', 'Date'),
      dim('customer_name', 'العميل', 'Customer'), dim('invoice_number', 'الفاتورة', 'Invoice'),
      meas('amount', 'المبلغ', 'Amount'), meas('amount_applied', 'المطبق', 'Applied'), meas('unapplied_amount', 'غير المطبق', 'Unapplied'),
      meas('base_currency_amount', 'بالأساسي', 'Base'), dim('payment_method', 'الطريقة', 'Method'),
      dim('cash_box_name', 'الصندوق', 'Cash Box'), dim('status', 'الحالة', 'Status'), ...flags,
    ],
  },
  {
    name: 'v_payments_full', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'سندات الصرف', labelEn: 'Payment Vouchers',
    descriptionAr: 'سندات الصرف مع المورد والفاتورة وحساب المصروف والصندوق.',
    dateColumn: 'doc_date',
    columns: [
      dim('voucher_number', 'رقم السند', 'Voucher #'), dateC('doc_date', 'التاريخ', 'Date'),
      dim('supplier_name', 'المورد', 'Supplier'), dim('expense_account_name_ar', 'حساب المصروف', 'Expense Account'),
      dim('invoice_number', 'الفاتورة', 'Invoice'), meas('amount', 'المبلغ', 'Amount'),
      meas('amount_applied', 'المطبق', 'Applied'), meas('unapplied_amount', 'غير المطبق', 'Unapplied'),
      meas('base_currency_amount', 'بالأساسي', 'Base'), dim('cash_box_name', 'الصندوق', 'Cash Box'),
      dim('status', 'الحالة', 'Status'), ...flags,
    ],
  },
  {
    name: 'v_cash_boxes_full', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'الصناديق', labelEn: 'Cash Boxes',
    descriptionAr: 'الصناديق مع حسابها الدفتري وفرعها ومسؤولها ورصيدها المخزن اليدوي.',
    dateColumn: 'created_at',
    columns: [
      dim('name', 'الاسم', 'Name'), dim('code', 'الكود', 'Code'), dim('account_code', 'كود الحساب', 'GL Code'),
      dim('account_name_ar', 'الحساب', 'Account'), dim('branch_name', 'الفرع', 'Branch'),
      dim('responsible_user_name', 'المسؤول', 'Responsible'), meas('stored_balance', 'الرصيد المخزن', 'Stored Balance'),
      boolC('is_active', 'نشط', 'Active'),
    ],
  },
  {
    name: 'v_cash_box_movements', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'حركات الصناديق', labelEn: 'Cash Box Movements',
    descriptionAr: 'تدفقات الصناديق المرحّلة: قبض موجب وصرف سالب ودفعات POS نقدية. مرحّلة فقط.',
    dateColumn: 'doc_date', operational: true,
    columns: [
      dim('source_type', 'المصدر', 'Source'), dim('source_number', 'رقم المصدر', 'Source #'), dateC('doc_date', 'التاريخ', 'Date'),
      dim('cash_box_name', 'الصندوق', 'Cash Box'), dim('party_type', 'نوع الطرف', 'Party Type'), dim('party_name', 'الطرف', 'Party'),
      meas('amount_txn', 'المبلغ', 'Amount'), meas('signed_amount_base', 'الموقعة بالأساسي', 'Signed (Base)'),
      dim('payment_method', 'الطريقة', 'Method'), dim('created_by_name', 'بواسطة', 'By'),
    ],
  },
  // ─── AGGREGATES (0020, operational) ──────────────────────────────────────
  {
    name: 'v_account_monthly_movements', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'حركة الحسابات الشهرية', labelEn: 'Account Monthly Movements',
    descriptionAr: 'حركة كل حساب شهرياً من القيود المرحّلة — أساس ميزان المراجعة وقائمة الدخل لأي فترة.',
    dateColumn: 'period_month', operational: true,
    columns: [
      dateC('period_month', 'الشهر', 'Month'), meas('period_year', 'السنة', 'Year'), meas('period_month_num', 'رقم الشهر', 'Month #'),
      dim('account_code', 'كود الحساب', 'Code'), dim('account_name_ar', 'الحساب', 'Account'), dim('account_type', 'النوع', 'Type'),
      meas('total_debit', 'مدين', 'Debit'), meas('total_credit', 'دائن', 'Credit'), meas('net_movement', 'الصافي', 'Net'),
      meas('line_count', 'الأسطر', 'Lines'), meas('transaction_count', 'القيود', 'Transactions'),
    ],
  },
  {
    name: 'v_account_ledger', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'دفتر أستاذ الحساب', labelEn: 'Account Ledger',
    descriptionAr: 'أسطر قيود الحساب المرحّلة برصيد جارٍ تراكمي مرتب بتاريخ المستند.',
    dateColumn: 'doc_date', operational: true,
    columns: [
      dateC('doc_date', 'التاريخ', 'Date'), dim('account_code', 'الحساب', 'Account'), dim('reference', 'المرجع', 'Reference'),
      dim('transaction_description', 'الوصف', 'Description'), meas('debit', 'مدين', 'Debit'), meas('credit', 'دائن', 'Credit'),
      meas('signed_amount', 'الموقعة', 'Signed'), meas('running_balance', 'الرصيد الجاري', 'Running Balance'),
    ],
  },
  {
    name: 'v_monthly_financial_summary', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'الملخص المالي الشهري', labelEn: 'Monthly Financial Summary',
    descriptionAr: 'إيراد ومصروف ونتيجة تشغيل شهرية من القيود المرحّلة وحركات الأصول والخصوم وحقوق الملكية.',
    dateColumn: 'period_month', operational: true,
    columns: [
      dateC('period_month', 'الشهر', 'Month'), meas('revenue_net', 'صافي الإيراد', 'Revenue'),
      meas('expense_net', 'صافي المصروف', 'Expenses'), meas('operating_result', 'نتيجة التشغيل', 'Operating Result'),
      meas('asset_movement_net', 'حركة الأصول', 'Assets Δ'), meas('liability_movement_net', 'حركة الخصوم', 'Liabilities Δ'),
      meas('equity_movement_net', 'حركة الملكية', 'Equity Δ'), meas('transaction_count', 'القيود', 'Transactions'),
    ],
  },
  {
    name: 'v_customer_ledger', domain: 'parties', permission: 'sales.view',
    labelAr: 'كشف حساب عميل (جارٍ)', labelEn: 'Customer Ledger',
    descriptionAr: 'حركات العميل بالأساسي برصيد جارٍ: فواتير مرحّلة ومردودات وسندات قبض مرحّلة ورصيد افتتاحي.',
    dateColumn: 'doc_date', operational: true,
    columns: [
      dim('customer_name', 'العميل', 'Customer'), dim('doc_type', 'نوع الحركة', 'Type'), dim('doc_number', 'الرقم', 'Number'),
      dateC('doc_date', 'التاريخ', 'Date'), dateC('due_date', 'الاستحقاق', 'Due'),
      meas('debit_amount', 'مدين (على العميل)', 'Debit'), meas('credit_amount', 'دائن (تسديد)', 'Credit'),
      meas('signed_amount', 'الموقعة', 'Signed'), meas('running_balance', 'الرصيد الجاري', 'Running Balance'),
    ],
  },
  {
    name: 'v_supplier_ledger', domain: 'parties', permission: 'purchases.view',
    labelAr: 'كشف حساب مورد (جارٍ)', labelEn: 'Supplier Ledger',
    descriptionAr: 'حركات المورد بالأساسي برصيد جارٍ: فواتير مرحّلة ومردودات وسندات صرف مرحّلة ورصيد افتتاحي.',
    dateColumn: 'doc_date', operational: true,
    columns: [
      dim('supplier_name', 'المورد', 'Supplier'), dim('doc_type', 'نوع الحركة', 'Type'), dim('doc_number', 'الرقم', 'Number'),
      dateC('doc_date', 'التاريخ', 'Date'), dateC('due_date', 'الاستحقاق', 'Due'),
      meas('debit_amount', 'مدين (علينا)', 'Debit'), meas('credit_amount', 'دائن (سداد)', 'Credit'),
      meas('signed_amount', 'الموقعة', 'Signed'), meas('running_balance', 'الرصيد الجاري', 'Running Balance'),
    ],
  },
  {
    name: 'v_ar_aging', domain: 'parties', permission: 'sales.view',
    labelAr: 'أعمار ذمم العملاء', labelEn: 'A/R Aging',
    descriptionAr: 'المستحق الآجل لكل عميل بسلال التأخير عن الاستحقاق (بالأساسي) ونسبة استغلال الحد.',
    dateColumn: null, operational: true,
    columns: [
      dim('customer_name', 'العميل', 'Customer'), meas('open_invoice_count', 'فواتير مفتوحة', 'Open Invoices'),
      meas('total_open_amount_base', 'الإجمالي المفتوح', 'Total Open'), meas('current_amount', 'جارٍ (غير متأخر)', 'Current'),
      meas('bucket_0_30', '1-30 يوم', '1-30d'), meas('bucket_31_60', '31-60', '31-60d'),
      meas('bucket_61_90', '61-90', '61-90d'), meas('bucket_91_180', '91-180', '91-180d'), meas('bucket_over_180', 'أكثر من 180', '>180d'),
      meas('overdue_amount', 'المتأخر', 'Overdue'), meas('credit_utilization_pct', 'استغلال الحد %', 'Utilization %'),
    ],
  },
  {
    name: 'v_ap_aging', domain: 'parties', permission: 'purchases.view',
    labelAr: 'أعمار ذمم الموردين', labelEn: 'A/P Aging',
    descriptionAr: 'المستحق الآجل لكل مورد بسلال التأخير عن الاستحقاق (بالأساسي).',
    dateColumn: null, operational: true,
    columns: [
      dim('supplier_name', 'المورد', 'Supplier'), meas('open_invoice_count', 'فواتير مفتوحة', 'Open Invoices'),
      meas('total_open_amount_base', 'الإجمالي المفتوح', 'Total Open'), meas('current_amount', 'جارٍ', 'Current'),
      meas('bucket_0_30', '1-30 يوم', '1-30d'), meas('bucket_31_60', '31-60', '31-60d'),
      meas('bucket_61_90', '61-90', '61-90d'), meas('bucket_91_180', '91-180', '91-180d'), meas('bucket_over_180', 'أكثر من 180', '>180d'),
      meas('overdue_amount', 'المتأخر', 'Overdue'),
    ],
  },
  {
    name: 'v_product_performance', domain: 'inventory', permission: 'inventory.view',
    labelAr: 'أداء الأصناف', labelEn: 'Product Performance',
    descriptionAr: 'لكل صنف: مباع وقيمته وربحه، مشترى ومتوسط شرائه، مرتجعات، ومخزون حالي (مرحّلة فقط).',
    dateColumn: null, operational: true,
    columns: [
      dim('product_code', 'الكود', 'Code'), dim('product_name_ar', 'الصنف', 'Product'), dim('category_name', 'التصنيف', 'Category'),
      meas('sold_qty_base', 'المباع', 'Sold Qty'), meas('sales_revenue', 'إيراد المبيعات', 'Revenue'),
      meas('sales_cogs', 'تكلفة البضاعة', 'COGS'), meas('gross_profit', 'الربح الإجمالي', 'Gross Profit'),
      meas('purchased_qty_base', 'المشترى', 'Purchased Qty'), meas('purchased_value', 'قيمة المشتريات', 'Purchases Value'),
      meas('avg_purchase_price', 'متوسط سعر الشراء', 'Avg Purchase'), meas('current_stock_qty', 'المخزون الحالي', 'Stock'),
      meas('current_stock_value', 'قيمة المخزون', 'Stock Value'),
    ],
  },
  {
    name: 'v_product_ledger', domain: 'inventory', permission: 'inventory.view',
    labelAr: 'دفتر حركة الصنف', labelEn: 'Product Ledger',
    descriptionAr: 'حركات الصنف الموحدة مع رصيد جارٍ للكمية والقيمة لكل مستودع (الفواتير بلا مستودع صريح في باكت منفصل).',
    dateColumn: 'doc_date', operational: true,
    columns: [
      dim('product_name_ar', 'الصنف', 'Product'), dim('warehouse_name', 'المستودع', 'Warehouse'),
      dim('source_type', 'المصدر', 'Source'), dim('source_number', 'الرقم', 'Number'), dateC('doc_date', 'التاريخ', 'Date'),
      meas('qty_signed', 'الكمية الموقعة', 'Signed Qty'), meas('value_signed', 'القيمة الموقعة', 'Signed Value'),
      meas('running_qty', 'رصيد الكمية', 'Running Qty'), meas('running_value', 'رصيد القيمة', 'Running Value'),
    ],
  },
  {
    name: 'v_monthly_sales_summary', domain: 'sales', permission: 'sales.view',
    labelAr: 'ملخص مبيعات شهري (عميل)', labelEn: 'Monthly Sales by Customer',
    descriptionAr: 'مبيعات كل عميل شهرياً مرحّلة صافياً من مردودات الشهر نفسه، بمجاميع العملة والأساسي والمستحق.',
    dateColumn: 'period_month', operational: true,
    columns: [
      dateC('period_month', 'الشهر', 'Month'), dim('customer_name', 'العميل', 'Customer'),
      meas('invoice_count', 'الفواتير', 'Invoices'), meas('total_txn', 'الإجمالي', 'Total'),
      meas('total_base', 'بالأساسي', 'Base'), meas('outstanding_base', 'المستحق بالأساسي', 'Outstanding'),
      meas('returns_total_base', 'المردودات بالأساسي', 'Returns'), meas('net_total_base', 'الصافي بالأساسي', 'Net'),
    ],
  },
  {
    name: 'v_monthly_purchases_summary', domain: 'purchases', permission: 'purchases.view',
    labelAr: 'ملخص مشتريات شهري (مورد)', labelEn: 'Monthly Purchases by Supplier',
    descriptionAr: 'مشتريات كل مورد شهرياً مرحّلة صافياً من مردودات الشهر نفسه.',
    dateColumn: 'period_month', operational: true,
    columns: [
      dateC('period_month', 'الشهر', 'Month'), dim('supplier_name', 'المورد', 'Supplier'),
      meas('invoice_count', 'الفواتير', 'Invoices'), meas('total_txn', 'الإجمالي', 'Total'),
      meas('total_base', 'بالأساسي', 'Base'), meas('outstanding_base', 'المستحق بالأساسي', 'Outstanding'),
      meas('returns_total_base', 'المردودات بالأساسي', 'Returns'), meas('net_total_base', 'الصافي بالأساسي', 'Net'),
    ],
  },
  {
    name: 'v_monthly_sales_by_product', domain: 'sales', permission: 'sales.view',
    labelAr: 'مبيعات شهرية (صنف)', labelEn: 'Monthly Sales by Product',
    descriptionAr: 'مبيعات كل صنف شهرياً: كمية بالأساسية وإيرادات وتكلفة تقديرية وعدد الفواتير والعملاء.',
    dateColumn: 'period_month', operational: true,
    columns: [
      dateC('period_month', 'الشهر', 'Month'), dim('product_name_ar', 'الصنف', 'Product'), dim('category_name', 'التصنيف', 'Category'),
      meas('qty_base', 'الكمية', 'Qty'), meas('revenue_txn', 'الإيراد', 'Revenue'), meas('cogs_est', 'التكلفة', 'COGS Est'),
      meas('invoice_count', 'الفواتير', 'Invoices'), meas('customer_count', 'العملاء', 'Customers'),
    ],
  },
  {
    name: 'v_vat_operations', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'عمليات ضريبة VAT الشهرية', labelEn: 'Monthly VAT Operations',
    descriptionAr: 'مخرجات ومدخلات وصافي الضريبة شهرياً بالأساسي، صافياً من المردودات.',
    dateColumn: 'period_month', operational: true,
    columns: [
      dateC('period_month', 'الشهر', 'Month'), meas('output_vat_base', 'مخرجات (بالأساسي)', 'Output VAT'),
      meas('input_vat_base', 'مدخلات (بالأساسي)', 'Input VAT'), meas('net_vat_base', 'الصافي المستحق', 'Net VAT Payable'),
      meas('sales_invoice_count', 'فواتير بيع', 'Sales Invoices'), meas('purchase_invoice_count', 'فواتير شراء', 'Purchase Invoices'),
    ],
  },
  {
    name: 'v_cash_box_monthly_summary', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'حركة الصناديق الشهرية', labelEn: 'Monthly Cash Box Summary',
    descriptionAr: 'تدفقات كل صندوق شهرياً مصنفة: قبض وصرف وPOS نقدي وصافي.',
    dateColumn: 'period_month', operational: true,
    columns: [
      dateC('period_month', 'الشهر', 'Month'), dim('cash_box_name', 'الصندوق', 'Cash Box'),
      meas('receipts_base', 'قبض', 'Receipts'), meas('payments_base', 'صرف (سالب)', 'Payments'),
      meas('pos_cash_base', 'POS نقدي', 'POS Cash'), meas('net_movement_base', 'الصافي', 'Net'),
      meas('movement_count', 'الحركات', 'Movements'),
    ],
  },
  {
    name: 'v_business_documents', domain: 'accounting', permission: 'accounting.view',
    labelAr: 'المستندات الموحدة', labelEn: 'Unified Documents',
    descriptionAr: 'كل المستندات (فواتير/مردودات/عروض/أوامر/سندات/قيود) بأعمدة موحدة تشمل المحذوف موسوماً.',
    dateColumn: 'doc_date',
    columns: [
      dim('doc_type', 'نوع المستند', 'Doc Type'), dim('doc_number', 'الرقم', 'Number'), dim('channel', 'القناة', 'Channel'),
      dim('party_name', 'الطرف', 'Party'), dim('party_type', 'نوع الطرف', 'Party Type'),
      dateC('doc_date', 'التاريخ', 'Date'), dateC('due_date', 'الاستحقاق', 'Due'),
      meas('total_amount', 'الإجمالي', 'Total'), meas('paid_amount', 'المدفوع', 'Paid'),
      meas('outstanding_amount', 'المستحق', 'Outstanding'), meas('base_total_amount', 'بالأساسي', 'Base Total'),
      meas('base_outstanding_amount', 'المستحق بالأساسي', 'Base Outstanding'), meas('vat_amount', 'الضريبة', 'VAT'),
      dim('currency_code', 'العملة', 'Currency'), dim('status', 'الحالة', 'Status'),
      dim('cash_box_name', 'الصندوق', 'Cash Box'), dim('created_by_name', 'بواسطة', 'By'), ...flags,
    ],
  },
  // ─── DISCOVERED (columns from information_schema at runtime) ─────────────
  ...([
    ['v_product_categories_full', 'inventory', 'inventory.view', 'تصنيفات المنتجات', 'Product Categories', 'شجرة التصنيفات مع العمق والجذر وعدد المنتجات.', 'created_at'],
    ['v_stock_by_warehouse', 'inventory', 'inventory.view', 'المخزون بالمستودعات', 'Stock by Warehouse', 'الكمية الحالية لكل صنف ومستودع وقيمتها وعلم الحد الأدنى.', 'updated_at'],
    ['v_inventory_layers_full', 'inventory', 'inventory.view', 'طبقات FIFO', 'FIFO Layers', 'طبقات تكلفة FIFO المتبقية وقيمها.', 'received_date'],
    ['v_stock_adjustments_full', 'inventory', 'inventory.view', 'تسويات المخزون', 'Stock Adjustments', 'تسويات الجرد مع قيمة الفرق والاعتماد والترحيل.', 'doc_date'],
    ['v_stock_adjustment_lines_full', 'inventory', 'inventory.view', 'بنود التسويات', 'Stock Adjustment Lines', 'بنود التسويات متعددة الأصناف.', 'doc_date'],
    ['v_warehouse_transfers_full', 'inventory', 'inventory.view', 'تحويلات المخازن', 'Warehouse Transfers', 'التحويلات بين المستودعات.', 'doc_date'],
    ['v_warehouse_transfer_lines_full', 'inventory', 'inventory.view', 'بنود التحويلات', 'Warehouse Transfer Lines', 'بنود التحويلات مع الصنف والمستودعين.', 'doc_date'],
    ['v_employees_full', 'hr', 'hr.view', 'الموظفون', 'Employees', 'الموظفون مع القسم وحالة التوظيف وسنوات الخدمة (لا يعرض الرقم الوطني).', 'hire_date'],
    ['v_attendance_full', 'hr', 'hr.view', 'الحضور والانصراف', 'Attendance', 'الحضور اليومي وساعات العمل المحسوبة.', 'doc_date'],
    ['v_leaves_full', 'hr', 'hr.view', 'الإجازات', 'Leaves', 'إجازات الموظفين مع المعتمِد.', 'start_date'],
    ['v_payroll_runs_full', 'hr', 'hr.view', 'مسيرات الرواتب', 'Payroll Runs', 'مسيرات الرواتب الشهرية وصافي بنودها.', null],
    ['v_payroll_lines_full', 'hr', 'hr.view', 'بنود الرواتب', 'Payroll Lines', 'بنود راتب كل موظف ومكوناته.', null],
    ['v_end_of_service_full', 'hr', 'hr.view', 'نهاية الخدمة', 'End of Service', 'مكافآت نهاية الخدمة وصندوق صرفها.', 'termination_date'],
    ['v_departments_full', 'hr', 'hr.view', 'الإدارات', 'Departments', 'الإدارات مع المدير وعدد الموظفين.', 'created_at'],
    ['v_pos_shifts_full', 'pos', 'pos.view', 'ورديات الكاشير', 'POS Shifts', 'ورديات POS مع مجاميع دفعاتها نقداً وآجلاً.', 'opened_at'],
    ['v_pos_payments_full', 'pos', 'pos.view', 'دفعات POS', 'POS Payments', 'دفعات فواتير نقاط البيع.', 'doc_date'],
    ['v_boms_full', 'manufacturing', 'manufacturing.view', 'قوائم المواد', 'BOMs', 'قوائم مواد المنتجات النهائية وتكلفتها.', 'created_at'],
    ['v_bom_lines_full', 'manufacturing', 'manufacturing.view', 'بنود قوائم المواد', 'BOM Lines', 'مواد كل قائمة وكمياتها وتكاليفها.', null],
    ['v_work_orders_full', 'manufacturing', 'manufacturing.view', 'أوامر التشغيل', 'Work Orders', 'أوامر التشغيل مع نسبة الإنجاز والمشرف والتكلفة.', 'planned_start_date'],
    ['v_work_order_consumptions_full', 'manufacturing', 'manufacturing.view', 'استهلاكات التشغيل', 'Work Order Consumptions', 'المخطط مقابل الفعلي لاستهلاك المواد.', null],
    ['v_leads_full', 'crm', 'crm.view', 'العملاء المحتملون', 'Leads', 'العملاء المحتملون ومصادرهم وحالاتهم.', 'created_at'],
    ['v_opportunities_full', 'crm', 'crm.view', 'الفرص التجارية', 'Opportunities', 'الفرص مع القيمة والمرحلة والاحتمالية.', 'expected_close_date'],
    ['v_tasks_full', 'crm', 'crm.view', 'المهام', 'Tasks', 'مهام CRM وعلم التأخير.', 'due_date'],
    ['v_activities_full', 'crm', 'crm.view', 'الأنشطة', 'Activities', 'أنشطة CRM مع العملاء والمسؤولين.', 'activity_date'],
    ['v_units_full', 'settings', 'settings.view', 'وحدات القياس', 'Units', 'كتالوج وحدات القياس مع الأساسية.', 'created_at'],
    ['v_product_types_full', 'settings', 'settings.view', 'أنواع المنتجات', 'Product Types', 'أنواع المنتجات وحساباتها الافتراضية.', 'created_at'],
    ['v_branches_full', 'settings', 'settings.view', 'الفروع', 'Branches', 'الفروع مع عدد المستودعات والصناديق.', 'created_at'],
    ['v_tax_periods_full', 'settings', 'accounting.view', 'الفترات الضريبية', 'Tax Periods', 'فترات الضريبة (مفتوحة/مغلقة/مقدمة) وعلم الحالية.', 'start_date'],
  ] as const).map(([name, domain, permission, labelAr, labelEn, descriptionAr, dateColumn]) => ({
    name, domain, permission, labelAr, labelEn, descriptionAr, dateColumn, columns: [] as CatalogColumn[],
  })),
];

export function getAnalyticsView(name: string): AnalyticsViewEntry | undefined {
  return ANALYTICS_CATALOG.find((v) => v.name === name);
}

/** Humanize a raw column name for discovered columns without curated labels. */
export function humanizeColumn(name: string): string {
  return name.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

/**
 * Merge runtime-discovered columns (information_schema) with curated ones:
 * curated metadata (kind/labels) wins; discovered columns not curated get
 * kind inferred from their SQL type. Result is the engine's whitelist.
 */
export function mergeDiscoveredColumns(
  entry: AnalyticsViewEntry,
  discovered: Array<{ name: string; dataType: string }>,
): CatalogColumn[] {
  const curated = new Map(entry.columns.map((c) => [c.name, c]));
  const merged: CatalogColumn[] = [];
  for (const d of discovered) {
    const hit = curated.get(d.name);
    if (hit) { merged.push(hit); continue; }
    const t = d.dataType.toLowerCase();
    const isNum = /numeric|int|double|real|serial/.test(t);
    const isDate = /date|timestamp/.test(t);
    merged.push({
      name: d.name,
      kind: isDate ? 'date' : isNum ? 'measure' : 'dimension',
      type: isDate ? 'date' : t === 'boolean' ? 'boolean' : isNum ? 'number' : 'string',
      labelAr: humanizeColumn(d.name),
      labelEn: humanizeColumn(d.name),
    });
  }
  // Curated columns missing from discovery (should not happen) are appended.
  for (const c of entry.columns) {
    if (!merged.some((m) => m.name === c.name)) merged.push(c);
  }
  return merged;
}

/**
 * Static columns for a view from the generated snapshot (works everywhere,
 * including Electron where information_schema is guard-blocked). Regenerate
 * with scripts/gen-analytics-catalog.mjs after any view change.
 */
export function getStaticViewColumns(entry: AnalyticsViewEntry): CatalogColumn[] {
  return mergeDiscoveredColumns(entry, DISCOVERED_VIEW_COLUMNS[entry.name] ?? []);
}

export function hasStaticViewColumns(viewName: string): boolean {
  return (DISCOVERED_VIEW_COLUMNS[viewName]?.length ?? 0) > 0;
}
