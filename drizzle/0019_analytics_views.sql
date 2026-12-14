-- 0019_analytics_views.sql
-- Analytics detail views (Phase 1): every business document enriched with its
-- parties, products, accounts and audit flags, so screens/reports/AI tools
-- query views instead of re-writing JOINs. Conventions (Phase-0 audit):
--   * company_id is always exposed and always filtered by callers ($1).
--   * Views return ALL rows incl. soft-deleted/cancelled; columns is_deleted /
--     is_cancelled / is_draft / is_posted mark them. Exclusion is the QUERY's
--     job (defaults: deleted_at IS NULL, status<>'cancelled').
--   * Money is carried twice: transaction currency + base-currency equivalent
--     via COALESCE(NULLIF(base_currency_amount,0), total_amount).
--   * CREATE OR REPLACE VIEW is idempotent on replay but CANNOT rename/
--     retype/reorder existing columns — changes are append-only.
-- Idempotent: CREATE INDEX IF NOT EXISTS / CREATE OR REPLACE VIEW throughout.

-- ─── Supporting indexes (Phase-0 audit §1) ───────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_sales_invoices_company_date ON sales_invoices (company_id, date);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoices_company_customer_date ON sales_invoices (company_id, customer_id, date);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoices_company_status_date ON sales_invoices (company_id, status, date);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_company_date ON purchase_invoices (company_id, date);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_company_supplier_date ON purchase_invoices (company_id, supplier_id, date);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_company_status_date ON purchase_invoices (company_id, status, date);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoice_lines_invoice ON sales_invoice_lines (invoice_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoice_lines_product ON sales_invoice_lines (product_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoice_lines_invoice ON purchase_invoice_lines (invoice_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoice_lines_product ON purchase_invoice_lines (product_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_return_lines_return ON sales_return_lines (return_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_return_lines_return ON purchase_return_lines (return_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_quotation_lines_quotation ON quotation_lines (quotation_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_order_lines_order ON purchase_order_lines (order_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_transactions_company_date ON transactions (company_id, date);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_transactions_company_reference ON transactions (company_id, reference);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_journal_entries_transaction ON journal_entries (transaction_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_journal_entries_account_company ON journal_entries (account_id, company_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_stock_movements_company_product_date ON stock_movements (company_id, product_id, created_at);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_stock_movements_company_warehouse_date ON stock_movements (company_id, warehouse_id, created_at);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_receipt_vouchers_company_customer_date ON receipt_vouchers (company_id, customer_id, date);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_payment_vouchers_company_supplier_date ON payment_vouchers (company_id, supplier_id, date);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_accounts_company_parent ON accounts (company_id, parent_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_payroll_lines_run ON payroll_lines (payroll_run_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_payroll_lines_employee ON payroll_lines (employee_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_attendance_employee_date ON attendance (employee_id, date);--> statement-breakpoint

-- ═══ SALES ═══════════════════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_sales_invoices_full AS
SELECT i.id, i.company_id, i.invoice_number, i.reference, i.customer_id,
  c.code AS customer_code, c.name AS customer_name, c.phone AS customer_phone,
  c.tax_number AS customer_tax_number, c.credit_limit AS customer_credit_limit,
  i.date AS doc_date, i.due_date, i.created_at, i.updated_at,
  i.subtotal, COALESCE(i.discount_amount,0) AS discount_amount, COALESCE(i.vat_amount,0) AS vat_amount,
  i.total_amount, COALESCE(i.paid_amount,0) AS paid_amount,
  i.total_amount - COALESCE(i.paid_amount,0) AS outstanding_amount,
  i.currency_code, i.exchange_rate,
  COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) AS base_currency_amount,
  COALESCE(i.base_currency_paid,0) AS base_currency_paid,
  COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) - COALESCE(i.base_currency_paid,0) AS base_outstanding_amount,
  i.status, COALESCE(i.payment_type,'credit') AS payment_type, i.cash_box_id, cb.name AS cash_box_name,
  i.is_pos, i.shift_id, i.notes,
  CASE WHEN COALESCE(i.paid_amount,0) >= i.total_amount AND i.total_amount > 0 THEN 'paid'
       WHEN COALESCE(i.paid_amount,0) > 0 THEN 'partially_paid' ELSE 'unpaid' END AS payment_state,
  (i.deleted_at IS NOT NULL) AS is_deleted, i.deleted_at, i.deleted_by, i.deleted_reason,
  (i.status = 'cancelled') AS is_cancelled, (i.status = 'draft') AS is_draft, (i.status = 'posted') AS is_posted,
  CASE WHEN i.due_date IS NOT NULL AND (i.total_amount - COALESCE(i.paid_amount,0)) > 0 AND COALESCE(i.status,'') <> 'cancelled'
       THEN GREATEST(0, CURRENT_DATE - i.due_date) ELSE 0 END AS days_overdue,
  CASE WHEN i.due_date IS NOT NULL AND (i.total_amount - COALESCE(i.paid_amount,0)) > 0 AND COALESCE(i.status,'') <> 'cancelled' AND i.due_date < CURRENT_DATE
       THEN true ELSE false END AS is_overdue,
  u.full_name AS created_by_name, i.created_by, i.updated_by, i.doc_version,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.total_qty,0) AS total_qty,
  COALESCE(jt.je_debit,0) AS journal_debit_total, COALESCE(jt.je_credit,0) AS journal_credit_total, COALESCE(jt.je_lines,0) AS journal_line_count
FROM sales_invoices i
LEFT JOIN customers c ON c.id = i.customer_id AND c.company_id = i.company_id
LEFT JOIN users u ON u.id = i.created_by
LEFT JOIN cash_boxes cb ON cb.id = i.cash_box_id AND cb.company_id = i.company_id
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(quantity),0) AS total_qty FROM sales_invoice_lines WHERE invoice_id = i.id) lc ON true
LEFT JOIN LATERAL (SELECT COALESCE(SUM(je.debit),0) AS je_debit, COALESCE(SUM(je.credit),0) AS je_credit, COUNT(*)::int AS je_lines
  FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id
  WHERE je.company_id = i.company_id AND t.reference IN (i.invoice_number, i.invoice_number || '-COGS')) jt ON true;--> statement-breakpoint
COMMENT ON VIEW v_sales_invoices_full IS 'فواتير المبيعات كاملة ببيانات العميل والصندوق وحالة الدفع والاستحقاق ومجاميع القيد المرتبط (الربط بالقيد نصي عبر reference=رقم الفاتورة). تشمل المحذوف/الملغي موسومة is_deleted/is_cancelled.';--> statement-breakpoint
COMMENT ON COLUMN v_sales_invoices_full.outstanding_amount IS 'المستحق بعملة الفاتورة = الإجمالي - المدفوع.';--> statement-breakpoint
COMMENT ON COLUMN v_sales_invoices_full.base_outstanding_amount IS 'المستحق بالعملة الأساسية (COALESCE NULLIF base).';--> statement-breakpoint

CREATE OR REPLACE VIEW v_sales_invoice_lines_full AS
SELECT l.id, i.company_id, l.invoice_id, i.invoice_number, i.reference AS paper_reference,
  i.customer_id, c.name AS customer_name, i.date AS doc_date, i.due_date, i.status AS invoice_status,
  (i.deleted_at IS NOT NULL) AS is_deleted, (i.status = 'cancelled') AS is_cancelled,
  i.currency_code AS invoice_currency_code,
  l.product_id, p.code AS product_code, p.barcode, p.sku, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  pc.name AS category_name, pt.name_ar AS product_type_name,
  l.unit_id, un.name_ar AS unit_name, un.name_en AS unit_name_en, l.unit_factor,
  l.quantity, COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)) AS base_quantity,
  l.unit_price, l.line_total, l.unit_cost AS unit_cost_snapshot,
  p.cost_price AS product_cost_price, p.sale_price AS product_sale_price,
  CASE WHEN l.unit_cost > 0 THEN l.unit_cost ELSE p.cost_price END AS effective_unit_cost,
  (l.line_total - (CASE WHEN l.unit_cost > 0 THEN l.unit_cost ELSE p.cost_price END)
    * COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1))) AS gross_profit_line,
  CASE WHEN l.line_total <> 0 THEN ((l.line_total - (CASE WHEN l.unit_cost > 0 THEN l.unit_cost ELSE p.cost_price END)
    * COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1))) / l.line_total * 100) ELSE 0 END AS margin_pct,
  CASE WHEN i.subtotal > 0 THEN COALESCE(i.discount_amount,0) * l.line_total / i.subtotal ELSE 0 END AS allocated_discount,
  (l.line_total - CASE WHEN i.subtotal > 0 THEN COALESCE(i.discount_amount,0) * l.line_total / i.subtotal ELSE 0 END) AS net_line_revenue,
  l.currency_code, l.exchange_rate, l.base_currency_line_total,
  i.is_pos, i.payment_type, u.full_name AS created_by_name, i.created_by
FROM sales_invoice_lines l
JOIN sales_invoices i ON i.id = l.invoice_id
LEFT JOIN customers c ON c.id = i.customer_id AND c.company_id = i.company_id
LEFT JOIN products p ON p.id = l.product_id
LEFT JOIN product_categories pc ON pc.id = p.category_id
LEFT JOIN product_types pt ON pt.id = p.product_type_id
LEFT JOIN units un ON un.id = l.unit_id
LEFT JOIN users u ON u.id = i.created_by;--> statement-breakpoint
COMMENT ON VIEW v_sales_invoice_lines_full IS 'بنود فواتير المبيعات بسطر كامل: المنتج والتصنيف والوحدة وربحية السطر من لقطة التكلفة unit_cost (احتياطي: سعر تكلفة المنتج الحالي) وخصم الرأس الموزع تناسبياً (تحليلي).';--> statement-breakpoint

CREATE OR REPLACE VIEW v_sales_returns_full AS
SELECT r.id, r.company_id, r.return_number, r.reference, r.invoice_id, oi.invoice_number AS original_invoice_number,
  r.customer_id, c.code AS customer_code, c.name AS customer_name, c.tax_number AS customer_tax_number,
  r.date AS doc_date, r.subtotal, COALESCE(r.vat_amount,0) AS vat_amount, r.total_amount,
  r.currency_code, r.exchange_rate, COALESCE(NULLIF(r.base_currency_amount,0), r.total_amount) AS base_currency_amount,
  r.reason, r.status, COALESCE(r.payment_type,'credit') AS payment_type, r.cash_box_id, cb.name AS cash_box_name, r.notes,
  (r.deleted_at IS NOT NULL) AS is_deleted, r.deleted_at, r.deleted_by, r.deleted_reason,
  (r.status = 'cancelled') AS is_cancelled, (r.status = 'draft') AS is_draft, (r.status = 'posted') AS is_posted,
  u.full_name AS created_by_name, r.created_by, r.updated_by, r.doc_version,
  COALESCE(lc.line_count,0) AS line_count
FROM sales_returns r
LEFT JOIN sales_invoices oi ON oi.id = r.invoice_id
LEFT JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
LEFT JOIN cash_boxes cb ON cb.id = r.cash_box_id AND cb.company_id = r.company_id
LEFT JOIN users u ON u.id = r.created_by
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count FROM sales_return_lines WHERE return_id = r.id) lc ON true;--> statement-breakpoint
COMMENT ON VIEW v_sales_returns_full IS 'مردودات المبيعات مع الفاتورة الأصلية وبيانات العميل وأعلام الحذف/الإلغاء/الترحيل.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_sales_return_lines_full AS
SELECT l.id, r.company_id, l.return_id, r.return_number, r.invoice_id, oi.invoice_number AS original_invoice_number,
  r.customer_id, c.name AS customer_name, r.date AS doc_date, r.status AS return_status,
  (r.deleted_at IS NOT NULL) AS is_deleted, (r.status = 'cancelled') AS is_cancelled,
  l.product_id, p.code AS product_code, p.barcode, p.sku, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  pc.name AS category_name, pt.name_ar AS product_type_name,
  l.unit_id, un.name_ar AS unit_name, l.unit_factor,
  l.quantity, COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)) AS base_quantity,
  l.unit_price, l.line_total, p.cost_price AS product_cost_price,
  (l.line_total - COALESCE(p.cost_price,0) * COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1))) AS estimated_gross_line,
  r.currency_code, r.exchange_rate, r.reason
FROM sales_return_lines l
JOIN sales_returns r ON r.id = l.return_id
LEFT JOIN sales_invoices oi ON oi.id = r.invoice_id
LEFT JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
LEFT JOIN products p ON p.id = l.product_id
LEFT JOIN product_categories pc ON pc.id = p.category_id
LEFT JOIN product_types pt ON pt.id = p.product_type_id
LEFT JOIN units un ON un.id = l.unit_id;--> statement-breakpoint
COMMENT ON VIEW v_sales_return_lines_full IS 'بنود مردودات المبيعات مع المنتج والفاتورة الأصلية؛ estimated_gross تقديري بسعر تكلفة المنتج الحالي (لا لقطة تكلفة في هذا الجدول).';--> statement-breakpoint

CREATE OR REPLACE VIEW v_quotations_full AS
SELECT q.id, q.company_id, q.quotation_number, q.reference, q.customer_id,
  c.code AS customer_code, c.name AS customer_name, c.phone AS customer_phone, c.tax_number AS customer_tax_number,
  q.date AS doc_date, q.expiry_date, q.created_at, q.updated_at, q.total_amount,
  q.status, COALESCE(q.payment_type,'credit') AS payment_type, q.cash_box_id, cb.name AS cash_box_name, q.notes,
  CASE WHEN q.expiry_date IS NOT NULL THEN q.expiry_date - CURRENT_DATE ELSE NULL END AS days_to_expiry,
  CASE WHEN q.expiry_date IS NOT NULL AND q.expiry_date < CURRENT_DATE AND COALESCE(q.status,'') NOT IN ('converted','rejected','cancelled') THEN true ELSE false END AS is_expired,
  (q.status = 'cancelled') AS is_cancelled, (q.status = 'draft') AS is_draft,
  u.full_name AS created_by_name, q.created_by, q.updated_by, q.doc_version,
  COALESCE(lc.line_count,0) AS line_count
FROM quotations q
LEFT JOIN customers c ON c.id = q.customer_id AND c.company_id = q.company_id
LEFT JOIN cash_boxes cb ON cb.id = q.cash_box_id AND cb.company_id = q.company_id
LEFT JOIN users u ON u.id = q.created_by
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count FROM quotation_lines WHERE quotation_id = q.id) lc ON true;--> statement-breakpoint
COMMENT ON VIEW v_quotations_full IS 'عروض الأسعار مع العميل وأيام الصلاحية المتبقية وعلم الانتهاء.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_quotation_lines_full AS
SELECT l.id, q.company_id, l.quotation_id, q.quotation_number, q.customer_id, c.name AS customer_name,
  q.date AS doc_date, q.expiry_date, q.status AS quotation_status,
  l.product_id, p.code AS product_code, p.barcode, p.sku, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  pc.name AS category_name, pt.name_ar AS product_type_name,
  l.unit_id, un.name_ar AS unit_name, l.unit_factor,
  l.quantity, COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)) AS base_quantity,
  l.unit_price, COALESCE(l.discount_percent,0) AS discount_percent, l.line_total
FROM quotation_lines l
JOIN quotations q ON q.id = l.quotation_id
LEFT JOIN customers c ON c.id = q.customer_id AND c.company_id = q.company_id
LEFT JOIN products p ON p.id = l.product_id
LEFT JOIN product_categories pc ON pc.id = p.category_id
LEFT JOIN product_types pt ON pt.id = p.product_type_id
LEFT JOIN units un ON un.id = l.unit_id;--> statement-breakpoint
COMMENT ON VIEW v_quotation_lines_full IS 'بنود عروض الأسعار مع المنتج ونسبة خصم السطر.';--> statement-breakpoint

-- ═══ PURCHASES ═══════════════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_purchase_invoices_full AS
SELECT i.id, i.company_id, i.invoice_number, i.reference, i.supplier_id,
  s.code AS supplier_code, s.name AS supplier_name, s.phone AS supplier_phone, s.tax_number AS supplier_tax_number,
  i.purchase_order_id, po.order_number AS purchase_order_number,
  i.date AS doc_date, i.due_date, i.created_at, i.updated_at,
  i.subtotal, COALESCE(i.discount_amount,0) AS discount_amount, COALESCE(i.vat_amount,0) AS vat_amount,
  i.total_amount, COALESCE(i.paid_amount,0) AS paid_amount,
  i.total_amount - COALESCE(i.paid_amount,0) AS outstanding_amount,
  i.currency_code, i.exchange_rate,
  COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) AS base_currency_amount,
  COALESCE(i.base_currency_paid,0) AS base_currency_paid,
  COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) - COALESCE(i.base_currency_paid,0) AS base_outstanding_amount,
  i.status, COALESCE(i.payment_type,'credit') AS payment_type, i.cash_box_id, cb.name AS cash_box_name, i.notes,
  CASE WHEN COALESCE(i.paid_amount,0) >= i.total_amount AND i.total_amount > 0 THEN 'paid'
       WHEN COALESCE(i.paid_amount,0) > 0 THEN 'partially_paid' ELSE 'unpaid' END AS payment_state,
  (i.deleted_at IS NOT NULL) AS is_deleted, i.deleted_at, i.deleted_by, i.deleted_reason,
  (i.status = 'cancelled') AS is_cancelled, (i.status = 'draft') AS is_draft, (i.status = 'posted') AS is_posted,
  CASE WHEN i.due_date IS NOT NULL AND (i.total_amount - COALESCE(i.paid_amount,0)) > 0 AND COALESCE(i.status,'') <> 'cancelled'
       THEN GREATEST(0, CURRENT_DATE - i.due_date) ELSE 0 END AS days_overdue,
  CASE WHEN i.due_date IS NOT NULL AND (i.total_amount - COALESCE(i.paid_amount,0)) > 0 AND COALESCE(i.status,'') <> 'cancelled' AND i.due_date < CURRENT_DATE
       THEN true ELSE false END AS is_overdue,
  u.full_name AS created_by_name, i.created_by, i.updated_by, i.doc_version,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.total_qty,0) AS total_qty,
  COALESCE(jt.je_debit,0) AS journal_debit_total, COALESCE(jt.je_credit,0) AS journal_credit_total, COALESCE(jt.je_lines,0) AS journal_line_count
FROM purchase_invoices i
LEFT JOIN suppliers s ON s.id = i.supplier_id AND s.company_id = i.company_id
LEFT JOIN purchase_orders po ON po.id = i.purchase_order_id
LEFT JOIN users u ON u.id = i.created_by
LEFT JOIN cash_boxes cb ON cb.id = i.cash_box_id AND cb.company_id = i.company_id
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(quantity),0) AS total_qty FROM purchase_invoice_lines WHERE invoice_id = i.id) lc ON true
LEFT JOIN LATERAL (SELECT COALESCE(SUM(je.debit),0) AS je_debit, COALESCE(SUM(je.credit),0) AS je_credit, COUNT(*)::int AS je_lines
  FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id
  WHERE je.company_id = i.company_id AND t.reference IN (i.invoice_number, i.invoice_number || '-COGS')) jt ON true;--> statement-breakpoint
COMMENT ON VIEW v_purchase_invoices_full IS 'فواتير المشتريات كاملة ببيانات المورد وأمر الشراء المرتبط وحالة الدفع والاستحقاق ومجاميع القيد (ربط نصي عبر reference).';--> statement-breakpoint

CREATE OR REPLACE VIEW v_purchase_invoice_lines_full AS
SELECT l.id, i.company_id, l.invoice_id, i.invoice_number, i.reference AS paper_reference, i.purchase_order_id,
  po.order_number AS purchase_order_number, i.supplier_id, s.name AS supplier_name,
  i.date AS doc_date, i.due_date, i.status AS invoice_status,
  (i.deleted_at IS NOT NULL) AS is_deleted, (i.status = 'cancelled') AS is_cancelled,
  i.currency_code AS invoice_currency_code,
  l.product_id, p.code AS product_code, p.barcode, p.sku, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  pc.name AS category_name, pt.name_ar AS product_type_name,
  l.description, l.unit_id, un.name_ar AS unit_name, un.name_en AS unit_name_en, l.unit_factor,
  l.quantity, COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)) AS base_quantity,
  l.unit_price, l.line_total, p.cost_price AS product_cost_price,
  CASE WHEN l.unit_price > 0 AND p.cost_price > 0 THEN (l.unit_price - p.cost_price) ELSE NULL END AS price_variance_vs_product_cost,
  l.currency_code, l.exchange_rate, l.base_currency_line_total,
  i.payment_type, u.full_name AS created_by_name, i.created_by
FROM purchase_invoice_lines l
JOIN purchase_invoices i ON i.id = l.invoice_id
LEFT JOIN suppliers s ON s.id = i.supplier_id AND s.company_id = i.company_id
LEFT JOIN purchase_orders po ON po.id = i.purchase_order_id
LEFT JOIN products p ON p.id = l.product_id
LEFT JOIN product_categories pc ON pc.id = p.category_id
LEFT JOIN product_types pt ON pt.id = p.product_type_id
LEFT JOIN units un ON un.id = l.unit_id
LEFT JOIN users u ON u.id = i.created_by;--> statement-breakpoint
COMMENT ON VIEW v_purchase_invoice_lines_full IS 'بنود فواتير المشتريات؛ product_id قد يكون NULL لبنود المصروفات الحرة (عندها description هو البند). price_variance_vs_product_cost = سعر الشراء - تكلفة المنتج الحالية.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_purchase_returns_full AS
SELECT r.id, r.company_id, r.return_number, r.reference, r.invoice_id, oi.invoice_number AS original_invoice_number,
  r.supplier_id, s.code AS supplier_code, s.name AS supplier_name, s.tax_number AS supplier_tax_number,
  r.date AS doc_date, r.subtotal, COALESCE(r.vat_amount,0) AS vat_amount, r.total_amount,
  r.currency_code, r.exchange_rate, COALESCE(NULLIF(r.base_currency_amount,0), r.total_amount) AS base_currency_amount,
  r.reason, r.status, COALESCE(r.payment_type,'credit') AS payment_type, r.cash_box_id, cb.name AS cash_box_name, r.notes,
  (r.deleted_at IS NOT NULL) AS is_deleted, r.deleted_at, r.deleted_by, r.deleted_reason,
  (r.status = 'cancelled') AS is_cancelled, (r.status = 'draft') AS is_draft, (r.status = 'posted') AS is_posted,
  u.full_name AS created_by_name, r.created_by, r.updated_by, r.doc_version,
  COALESCE(lc.line_count,0) AS line_count
FROM purchase_returns r
LEFT JOIN purchase_invoices oi ON oi.id = r.invoice_id
LEFT JOIN suppliers s ON s.id = r.supplier_id AND s.company_id = r.company_id
LEFT JOIN cash_boxes cb ON cb.id = r.cash_box_id AND cb.company_id = r.company_id
LEFT JOIN users u ON u.id = r.created_by
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count FROM purchase_return_lines WHERE return_id = r.id) lc ON true;--> statement-breakpoint
COMMENT ON VIEW v_purchase_returns_full IS 'مردودات المشتريات مع الفاتورة الأصلية وبيانات المورد وأعلام الحذف/الإلغاء/الترحيل.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_purchase_return_lines_full AS
SELECT l.id, r.company_id, l.return_id, r.return_number, r.invoice_id, oi.invoice_number AS original_invoice_number,
  r.supplier_id, s.name AS supplier_name, r.date AS doc_date, r.status AS return_status,
  (r.deleted_at IS NOT NULL) AS is_deleted, (r.status = 'cancelled') AS is_cancelled,
  l.product_id, p.code AS product_code, p.barcode, p.sku, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  pc.name AS category_name, pt.name_ar AS product_type_name,
  l.description, l.unit_id, un.name_ar AS unit_name, l.unit_factor,
  l.quantity, COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)) AS base_quantity,
  l.unit_price, l.line_total, r.currency_code, r.exchange_rate, r.reason
FROM purchase_return_lines l
JOIN purchase_returns r ON r.id = l.return_id
LEFT JOIN purchase_invoices oi ON oi.id = r.invoice_id
LEFT JOIN suppliers s ON s.id = r.supplier_id AND s.company_id = r.company_id
LEFT JOIN products p ON p.id = l.product_id
LEFT JOIN product_categories pc ON pc.id = p.category_id
LEFT JOIN product_types pt ON pt.id = p.product_type_id
LEFT JOIN units un ON un.id = l.unit_id;--> statement-breakpoint
COMMENT ON VIEW v_purchase_return_lines_full IS 'بنود مردودات المشتريات مع المنتج والفاتورة الأصلية.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_purchase_orders_full AS
SELECT o.id, o.company_id, o.order_number, o.reference, o.supplier_id,
  s.code AS supplier_code, s.name AS supplier_name, s.phone AS supplier_phone, s.tax_number AS supplier_tax_number,
  o.date AS doc_date, o.expected_date, o.total_amount, o.status,
  COALESCE(o.payment_type,'credit') AS payment_type, o.cash_box_id, cb.name AS cash_box_name, o.notes,
  CASE WHEN o.expected_date IS NOT NULL THEN o.expected_date - CURRENT_DATE ELSE NULL END AS days_to_expected,
  CASE WHEN o.expected_date IS NOT NULL AND o.expected_date < CURRENT_DATE AND COALESCE(o.status,'') NOT IN ('invoiced','cancelled') THEN true ELSE false END AS is_overdue_expected,
  (o.status = 'cancelled') AS is_cancelled, (o.status = 'draft') AS is_draft,
  u.full_name AS created_by_name, o.created_by, o.updated_by, o.doc_version,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.ordered_qty,0) AS ordered_qty, COALESCE(lc.received_qty,0) AS received_qty,
  CASE WHEN COALESCE(lc.ordered_qty,0) > 0 THEN (COALESCE(lc.received_qty,0) / lc.ordered_qty * 100) ELSE 0 END AS received_pct,
  CASE WHEN COALESCE(lc.ordered_qty,0) > 0 THEN (lc.ordered_qty - COALESCE(lc.received_qty,0)) ELSE 0 END AS remaining_qty
FROM purchase_orders o
LEFT JOIN suppliers s ON s.id = o.supplier_id AND s.company_id = o.company_id
LEFT JOIN cash_boxes cb ON cb.id = o.cash_box_id AND cb.company_id = o.company_id
LEFT JOIN users u ON u.id = o.created_by
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(quantity),0) AS ordered_qty, COALESCE(SUM(received_quantity),0) AS received_qty FROM purchase_order_lines WHERE order_id = o.id) lc ON true;--> statement-breakpoint
COMMENT ON VIEW v_purchase_orders_full IS 'أوامر الشراء مع المورد ونسبة الاستلام والكمية المتبقية وتجاوز تاريخ التوقع.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_purchase_order_lines_full AS
SELECT l.id, o.company_id, l.order_id, o.order_number, o.supplier_id, s.name AS supplier_name,
  o.date AS doc_date, o.expected_date, o.status AS order_status, (o.status = 'cancelled') AS is_cancelled,
  l.product_id, p.code AS product_code, p.barcode, p.sku, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  pc.name AS category_name, pt.name_ar AS product_type_name,
  l.description, l.unit_id, un.name_ar AS unit_name, l.unit_factor,
  l.quantity, COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)) AS base_quantity,
  l.unit_price, l.line_total, COALESCE(l.received_quantity,0) AS received_quantity,
  (l.quantity - COALESCE(l.received_quantity,0)) AS remaining_quantity,
  CASE WHEN l.quantity > 0 THEN (COALESCE(l.received_quantity,0) / l.quantity * 100) ELSE 0 END AS received_pct
FROM purchase_order_lines l
JOIN purchase_orders o ON o.id = l.order_id
LEFT JOIN suppliers s ON s.id = o.supplier_id AND s.company_id = o.company_id
LEFT JOIN products p ON p.id = l.product_id
LEFT JOIN product_categories pc ON pc.id = p.category_id
LEFT JOIN product_types pt ON pt.id = p.product_type_id
LEFT JOIN units un ON un.id = l.unit_id;--> statement-breakpoint
COMMENT ON VIEW v_purchase_order_lines_full IS 'بنود أوامر الشراء مع الكمية المستلمة والمتبقية ونسبة الاستلام لكل سطر.';--> statement-breakpoint

-- ═══ PARTIES / PRODUCTS / INVENTORY ══════════════════════════════════════════
CREATE OR REPLACE VIEW v_customers_full AS
SELECT c.id, c.company_id, c.code, c.name, c.phone, c.email, c.address, c.tax_number,
  c.credit_limit, c.balance AS stored_balance, c.opening_balance, c.opening_balance_posted, c.opening_date,
  c.is_active, c.created_at, c.updated_at,
  COALESCE(a.invoice_count,0) AS invoice_count, COALESCE(a.invoiced_total_base,0) AS invoiced_total_base,
  COALESCE(a.open_ar_base,0) AS open_ar_base, a.last_invoice_date,
  COALESCE(r.returns_total_base,0) AS returns_total_base, COALESCE(rv.receipts_total_base,0) AS receipts_total_base,
  CASE WHEN c.credit_limit IS NOT NULL AND c.credit_limit > 0 THEN (COALESCE(a.open_ar_base,0) / c.credit_limit * 100) ELSE NULL END AS credit_utilization_pct
FROM customers c
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS invoice_count,
    COALESCE(SUM(COALESCE(NULLIF(base_currency_amount,0), total_amount)),0) AS invoiced_total_base,
    COALESCE(SUM(COALESCE(NULLIF(base_currency_amount,0), total_amount) - COALESCE(base_currency_paid,0)) FILTER (WHERE status IN ('posted','partially_paid','paid') AND COALESCE(payment_type,'credit') <> 'cash'),0) AS open_ar_base,
    MAX(date) AS last_invoice_date
  FROM sales_invoices WHERE customer_id = c.id AND company_id = c.company_id AND status IN ('posted','partially_paid','paid') AND deleted_at IS NULL) a ON true
LEFT JOIN LATERAL (SELECT COALESCE(SUM(COALESCE(NULLIF(base_currency_amount,0), total_amount)),0) AS returns_total_base
  FROM sales_returns WHERE customer_id = c.id AND company_id = c.company_id AND status = 'posted' AND deleted_at IS NULL) r ON true
LEFT JOIN LATERAL (SELECT COALESCE(SUM(COALESCE(NULLIF(base_currency_amount,0), amount)),0) AS receipts_total_base
  FROM receipt_vouchers WHERE customer_id = c.id AND company_id = c.company_id AND status = 'posted' AND deleted_at IS NULL) rv ON true;--> statement-breakpoint
COMMENT ON VIEW v_customers_full IS 'العملاء مع الرصيد المخزن وإجماليات مرجّعة (فواتير/مردودات/سندات مرحّلة فقط) والمستحق الآجل المفتوح ونسبة استغلال الحد الائتماني. stored_balance قد يختلف عن المحسوب لأنه يُدار تشغيلياً.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_suppliers_full AS
SELECT s.id, s.company_id, s.code, s.name, s.phone, s.email, s.address, s.tax_number,
  s.balance AS stored_balance, s.opening_balance, s.opening_balance_posted, s.opening_date,
  s.is_active, s.created_at, s.updated_at,
  COALESCE(a.invoice_count,0) AS invoice_count, COALESCE(a.invoiced_total_base,0) AS invoiced_total_base,
  COALESCE(a.open_ap_base,0) AS open_ap_base, a.last_invoice_date,
  COALESCE(r.returns_total_base,0) AS returns_total_base, COALESCE(pv.payments_total_base,0) AS payments_total_base
FROM suppliers s
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS invoice_count,
    COALESCE(SUM(COALESCE(NULLIF(base_currency_amount,0), total_amount)),0) AS invoiced_total_base,
    COALESCE(SUM(COALESCE(NULLIF(base_currency_amount,0), total_amount) - COALESCE(base_currency_paid,0)) FILTER (WHERE status IN ('posted','partially_paid','paid') AND COALESCE(payment_type,'credit') <> 'cash'),0) AS open_ap_base,
    MAX(date) AS last_invoice_date
  FROM purchase_invoices WHERE supplier_id = s.id AND company_id = s.company_id AND status IN ('posted','partially_paid','paid') AND deleted_at IS NULL) a ON true
LEFT JOIN LATERAL (SELECT COALESCE(SUM(COALESCE(NULLIF(base_currency_amount,0), total_amount)),0) AS returns_total_base
  FROM purchase_returns WHERE supplier_id = s.id AND company_id = s.company_id AND status = 'posted' AND deleted_at IS NULL) r ON true
LEFT JOIN LATERAL (SELECT COALESCE(SUM(COALESCE(NULLIF(base_currency_amount,0), amount)),0) AS payments_total_base
  FROM payment_vouchers WHERE supplier_id = s.id AND company_id = s.company_id AND status = 'posted' AND deleted_at IS NULL) pv ON true;--> statement-breakpoint
COMMENT ON VIEW v_suppliers_full IS 'الموردون مع الرصيد المخزن وإجماليات مرجّعة (فواتير/مردودات/سندات مرحّلة فقط) والمستحق الآجل المفتوح.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_product_categories_full AS
WITH RECURSIVE cat AS (
  SELECT pc.id, pc.company_id, pc.name, pc.parent_id, 0 AS depth, pc.id AS root_id
  FROM product_categories pc WHERE pc.parent_id IS NULL
  UNION ALL
  SELECT ch.id, ch.company_id, ch.name, ch.parent_id, cat.depth + 1, cat.root_id
  FROM product_categories ch JOIN cat ON ch.parent_id = cat.id
)
SELECT cat.id, cat.company_id, cat.name, cat.parent_id, p.name AS parent_name, cat.depth, cat.root_id, r.name AS root_name,
  (SELECT COUNT(*)::int FROM products pr WHERE pr.category_id = cat.id AND pr.company_id = cat.company_id) AS product_count
FROM cat
LEFT JOIN product_categories p ON p.id = cat.parent_id
LEFT JOIN product_categories r ON r.id = cat.root_id;--> statement-breakpoint
COMMENT ON VIEW v_product_categories_full IS 'تصنيفات المنتجات شجرياً مع العمق والجذر وعدد منتجات كل تصنيف (الرئيسي).';--> statement-breakpoint

CREATE OR REPLACE VIEW v_products_full AS
SELECT p.id, p.company_id, p.code, p.name_ar, p.name_en, p.barcode, p.sku, p.unit, p.category_id,
  pc.name AS category_name, p.product_type_id, pt.name_ar AS product_type_name, pt.usage AS product_type_usage,
  cats.all_category_names,
  p.cost_price, p.standard_cost, COALESCE(p.standard_cost, p.cost_price) AS effective_cost_price, p.sale_price,
  p.is_active, p.min_stock, p.max_stock, p.reorder_point,
  p.opening_stock_qty, p.opening_stock_posted, p.opening_date,
  COALESCE(st.total_qty,0) AS current_stock_qty, COALESCE(st.warehouse_count,0) AS warehouse_count,
  (COALESCE(st.total_qty,0) * p.cost_price) AS stock_value_at_cost,
  CASE WHEN p.reorder_point IS NOT NULL AND COALESCE(st.total_qty,0) <= p.reorder_point THEN true ELSE false END AS is_low_stock,
  CASE WHEN p.min_stock IS NOT NULL AND COALESCE(st.total_qty,0) <= p.min_stock THEN true ELSE false END AS is_below_min,
  u.full_name AS created_by_name, p.created_by, p.updated_by, p.created_at, p.updated_at
FROM products p
LEFT JOIN product_categories pc ON pc.id = p.category_id
LEFT JOIN product_types pt ON pt.id = p.product_type_id
LEFT JOIN users u ON u.id = p.created_by
LEFT JOIN LATERAL (SELECT COALESCE(SUM(quantity),0) AS total_qty, COUNT(DISTINCT warehouse_id)::int AS warehouse_count FROM stock WHERE product_id = p.id AND company_id = p.company_id) st ON true
LEFT JOIN LATERAL (SELECT string_agg(pc2.name, '، ') AS all_category_names FROM product_product_categories ppc JOIN product_categories pc2 ON pc2.id = ppc.category_id WHERE ppc.product_id = p.id) cats ON true;--> statement-breakpoint
COMMENT ON VIEW v_products_full IS 'الأصناف مع التصنيف الرئيسي وكل التصنيفات المرتبطة ونوع الصنف وإجمالي المخزون الحالي وقيمته وأعلام انخفاض المخزون.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_stock_by_warehouse AS
SELECT s.id, s.company_id, s.product_id, p.code AS product_code, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  s.warehouse_id, w.name AS warehouse_name, w.code AS warehouse_code, w.branch_id, b.name AS branch_name,
  s.quantity, s.min_stock_alert, p.cost_price, (s.quantity * p.cost_price) AS stock_value_at_cost,
  CASE WHEN s.min_stock_alert IS NOT NULL AND s.quantity <= s.min_stock_alert THEN true ELSE false END AS is_below_alert,
  s.updated_at
FROM stock s
LEFT JOIN products p ON p.id = s.product_id
LEFT JOIN warehouses w ON w.id = s.warehouse_id
LEFT JOIN branches b ON b.id = w.branch_id;--> statement-breakpoint
COMMENT ON VIEW v_stock_by_warehouse IS 'المخزون الحالي لكل صنف/مستودع مع الفرع وقيمة التكلفة وعلم تنبيه الحد الأدنى.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_stock_movements_full AS
SELECT sm.id, sm.company_id, sm.product_id, p.code AS product_code, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  pc.name AS category_name, sm.warehouse_id, w.name AS warehouse_name, w.branch_id, b.name AS branch_name,
  sm.type, sm.quantity,
  CASE WHEN sm.type IN ('in','adjustment_in') THEN sm.quantity WHEN sm.type = 'out' THEN -sm.quantity ELSE sm.quantity END AS signed_quantity,
  sm.reference, sm.notes, sm.created_at,
  CASE WHEN sm.type = 'out' THEN si.customer_id WHEN sm.type = 'in' THEN pi.supplier_id ELSE NULL END AS party_id,
  CASE WHEN sm.type = 'out' THEN c.name WHEN sm.type = 'in' THEN s.name ELSE NULL END AS party_name,
  si.invoice_number AS matched_sales_invoice_number, pi.invoice_number AS matched_purchase_invoice_number,
  u.full_name AS created_by_name, sm.created_by
FROM stock_movements sm
LEFT JOIN products p ON p.id = sm.product_id
LEFT JOIN product_categories pc ON pc.id = p.category_id
LEFT JOIN warehouses w ON w.id = sm.warehouse_id
LEFT JOIN branches b ON b.id = w.branch_id
LEFT JOIN users u ON u.id = sm.created_by
LEFT JOIN sales_invoices si ON si.company_id = sm.company_id AND si.invoice_number = sm.reference
LEFT JOIN customers c ON c.id = si.customer_id
LEFT JOIN purchase_invoices pi ON pi.company_id = sm.company_id AND pi.invoice_number = sm.reference
LEFT JOIN suppliers s ON s.id = pi.supplier_id;--> statement-breakpoint
COMMENT ON VIEW v_stock_movements_full IS 'حركات المخزون مع الصنف والمستودع/الفرع والجهة الطرفية المستنتجة بمطابقة رقم الفاتورة في reference (مطابقة نصية كما في الأدوات الحالية). signed_quantity: دخول موجب وخروج سالب.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_inventory_layers_full AS
SELECT il.id, il.company_id, il.product_id, p.code AS product_code, p.name_ar AS product_name_ar,
  il.warehouse_id, w.name AS warehouse_name, il.qty_remaining, il.unit_cost,
  (il.qty_remaining * il.unit_cost) AS remaining_value, il.received_date, il.source_ref, il.created_at
FROM inventory_layers il
LEFT JOIN products p ON p.id = il.product_id
LEFT JOIN warehouses w ON w.id = il.warehouse_id;--> statement-breakpoint
COMMENT ON VIEW v_inventory_layers_full IS 'طبقات تكلفة FIFO المتبقية لكل استلام مع قيمتها.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_stock_adjustments_full AS
SELECT sa.id, sa.company_id, sa.adjustment_number, sa.date AS doc_date, sa.product_id,
  p.code AS product_code, p.name_ar AS product_name_ar, sa.warehouse_id, w.name AS warehouse_name,
  sa.system_qty, sa.actual_qty, sa.difference, sa.unit_cost,
  CASE WHEN sa.unit_cost IS NOT NULL THEN (sa.difference * sa.unit_cost) ELSE NULL END AS difference_value,
  sa.reason, sa.status, (sa.status = 'cancelled') AS is_cancelled,
  sa.approved_by, au.full_name AS approved_by_name, sa.approved_at, sa.posted_at,
  u.full_name AS created_by_name, sa.created_by, sa.created_at
FROM stock_adjustments sa
LEFT JOIN products p ON p.id = sa.product_id
LEFT JOIN warehouses w ON w.id = sa.warehouse_id
LEFT JOIN users u ON u.id = sa.created_by
LEFT JOIN users au ON au.id = sa.approved_by;--> statement-breakpoint
COMMENT ON VIEW v_stock_adjustments_full IS 'تسويات المخزون على مستوى الرأس مع قيمة الفرق ومعلومات الاعتماد والترحيل.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_stock_adjustment_lines_full AS
SELECT l.id, l.company_id, l.adjustment_id, sa.adjustment_number, sa.date AS doc_date, sa.status AS adjustment_status,
  l.product_id, p.code AS product_code, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  l.warehouse_id, w.name AS warehouse_name, l.system_qty, l.actual_qty, l.difference, l.unit_cost,
  CASE WHEN l.unit_cost IS NOT NULL THEN (l.difference * l.unit_cost) ELSE NULL END AS difference_value, l.reason
FROM stock_adjustment_lines l
JOIN stock_adjustments sa ON sa.id = l.adjustment_id
LEFT JOIN products p ON p.id = l.product_id
LEFT JOIN warehouses w ON w.id = l.warehouse_id;--> statement-breakpoint
COMMENT ON VIEW v_stock_adjustment_lines_full IS 'بنود التسويات المخزنية متعددة الأصناف مع قيمة فرق كل سطر.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_warehouse_transfers_full AS
SELECT t.id, t.company_id, t.transfer_number, t.date AS doc_date, t.reference,
  t.from_warehouse_id, fw.name AS from_warehouse_name, t.to_warehouse_id, tw.name AS to_warehouse_name,
  t.status, (t.status = 'cancelled') AS is_cancelled, (t.status = 'completed') AS is_posted, t.notes, t.created_at,
  u.full_name AS created_by_name, t.created_by,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.total_qty,0) AS total_qty
FROM warehouse_transfers t
LEFT JOIN warehouses fw ON fw.id = t.from_warehouse_id
LEFT JOIN warehouses tw ON tw.id = t.to_warehouse_id
LEFT JOIN users u ON u.id = t.created_by
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(quantity),0) AS total_qty FROM warehouse_transfer_lines WHERE transfer_id = t.id) lc ON true;--> statement-breakpoint
COMMENT ON VIEW v_warehouse_transfers_full IS 'تحويلات المخازن بين مستودعين مع عدد البنود والكميات.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_warehouse_transfer_lines_full AS
SELECT l.id, t.company_id, l.transfer_id, t.transfer_number, t.date AS doc_date, t.status AS transfer_status,
  t.from_warehouse_id, fw.name AS from_warehouse_name, t.to_warehouse_id, tw.name AS to_warehouse_name,
  l.product_id, p.code AS product_code, p.name_ar AS product_name_ar, p.name_en AS product_name_en, l.quantity
FROM warehouse_transfer_lines l
JOIN warehouse_transfers t ON t.id = l.transfer_id
LEFT JOIN warehouses fw ON fw.id = t.from_warehouse_id
LEFT JOIN warehouses tw ON tw.id = t.to_warehouse_id
LEFT JOIN products p ON p.id = l.product_id;--> statement-breakpoint
COMMENT ON VIEW v_warehouse_transfer_lines_full IS 'بنود تحويلات المخازن مع الصنف والمستودعين.';--> statement-breakpoint

-- ═══ ACCOUNTING / CASH ═══════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_accounts_full AS
WITH RECURSIVE acc AS (
  SELECT a.id, a.company_id, a.code, a.name_ar, a.name_en, a.parent_id, a.type, a.nature, a.is_group,
    a.balance, a.opening_amount, a.opening_direction, a.opening_balance_posted, a.opening_date, a.is_active,
    a.created_by, a.updated_by, a.created_at, a.updated_at, 0 AS depth, a.id AS root_id
  FROM accounts a WHERE a.parent_id IS NULL
  UNION ALL
  SELECT c.id, c.company_id, c.code, c.name_ar, c.name_en, c.parent_id, c.type, c.nature, c.is_group,
    c.balance, c.opening_amount, c.opening_direction, c.opening_balance_posted, c.opening_date, c.is_active,
    c.created_by, c.updated_by, c.created_at, c.updated_at, acc.depth + 1, acc.root_id
  FROM accounts c JOIN acc ON c.parent_id = acc.id
)
SELECT acc.id, acc.company_id, acc.code, acc.name_ar, acc.name_en, acc.parent_id,
  pa.code AS parent_code, pa.name_ar AS parent_name_ar,
  acc.type, acc.nature, acc.is_group, acc.balance AS stored_balance,
  acc.opening_amount, acc.opening_direction, acc.opening_balance_posted, acc.opening_date, acc.is_active,
  acc.depth, acc.root_id, ra.code AS root_code, ra.name_ar AS root_name_ar,
  acc.created_by, acc.updated_by, acc.created_at, acc.updated_at
FROM acc
LEFT JOIN accounts pa ON pa.id = acc.parent_id
LEFT JOIN accounts ra ON ra.id = acc.root_id;--> statement-breakpoint
COMMENT ON VIEW v_accounts_full IS 'شجرة الحسابات مع الحساب الأب والعمق والجذر؛ stored_balance رصيد لحظي مخزن لا يصلح كحركة فترة (للفترة استخدم التجميعات الشهرية في 0020).';--> statement-breakpoint

CREATE OR REPLACE VIEW v_transactions_full AS
SELECT t.id, t.company_id, t.date AS doc_datetime, t.date::date AS doc_date, t.reference, t.description,
  t.total_amount, t.status, (t.status = 'cancelled') AS is_cancelled, (t.status = 'draft') AS is_draft, (t.status = 'posted') AS is_posted,
  (t.deleted_at IS NOT NULL) AS is_deleted, t.deleted_at, t.deleted_by, t.deleted_reason,
  u.full_name AS created_by_name, t.created_by, t.updated_by, t.created_at, t.updated_at,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.total_debit,0) AS total_debit, COALESCE(lc.total_credit,0) AS total_credit
FROM transactions t
LEFT JOIN users u ON u.id = t.created_by
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(debit),0) AS total_debit, COALESCE(SUM(credit),0) AS total_credit FROM journal_entries WHERE transaction_id = t.id) lc ON true;--> statement-breakpoint
COMMENT ON VIEW v_transactions_full IS 'القيود المحاسبية (الترويسة) مع المنشئ ومجاميع المدين/الدائن وأعلام الحالة والحذف.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_journal_entries_full AS
SELECT je.id, je.company_id, je.transaction_id, t.date::date AS doc_date, t.date AS doc_datetime,
  t.reference, t.description AS transaction_description, t.status AS transaction_status,
  (t.status = 'cancelled') AS is_cancelled, (t.status = 'draft') AS is_draft, (t.status = 'posted') AS is_posted,
  (t.deleted_at IS NOT NULL) AS is_deleted,
  je.account_id, a.code AS account_code, a.name_ar AS account_name_ar, a.name_en AS account_name_en,
  a.type AS account_type, a.nature AS account_nature, pa.code AS parent_account_code, pa.name_ar AS parent_account_name_ar,
  je.debit, je.credit, (je.debit - je.credit) AS signed_amount, je.memo,
  u.full_name AS created_by_name, je.created_by, je.created_at
FROM journal_entries je
JOIN transactions t ON t.id = je.transaction_id
LEFT JOIN accounts a ON a.id = je.account_id
LEFT JOIN accounts pa ON pa.id = a.parent_id
LEFT JOIN users u ON u.id = t.created_by;--> statement-breakpoint
COMMENT ON VIEW v_journal_entries_full IS 'أسطر القيود كاملة: قيد التاريخ/المرجع/الحالة وحساب الكود والاسم والنوع والأب، signed_amount = مدين - دائن.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_receipts_full AS
SELECT r.id, r.company_id, r.voucher_number, r.reference, r.date AS doc_date, r.customer_id,
  c.code AS customer_code, c.name AS customer_name, r.invoice_id, i.invoice_number AS invoice_number,
  r.amount, COALESCE(r.amount_applied,0) AS amount_applied, (r.amount - COALESCE(r.amount_applied,0)) AS unapplied_amount,
  r.currency_code, r.exchange_rate, COALESCE(NULLIF(r.base_currency_amount,0), r.amount) AS base_currency_amount,
  COALESCE(r.base_currency_applied,0) AS base_currency_applied,
  r.payment_method, r.cash_box_id, cb.name AS cash_box_name, cb.account_id AS cash_gl_account_id,
  ca.code AS cash_gl_account_code, ca.name_ar AS cash_gl_account_name,
  r.check_number, r.check_date, r.notes, r.status,
  (r.deleted_at IS NOT NULL) AS is_deleted, r.deleted_at, r.deleted_by, r.deleted_reason,
  (r.status = 'cancelled') AS is_cancelled, (r.status = 'draft') AS is_draft, (r.status = 'posted') AS is_posted,
  u.full_name AS created_by_name, r.created_by, r.updated_by, r.created_at, r.updated_at
FROM receipt_vouchers r
LEFT JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
LEFT JOIN sales_invoices i ON i.id = r.invoice_id
LEFT JOIN cash_boxes cb ON cb.id = r.cash_box_id AND cb.company_id = r.company_id
LEFT JOIN accounts ca ON ca.id = cb.account_id
LEFT JOIN users u ON u.id = r.created_by;--> statement-breakpoint
COMMENT ON VIEW v_receipts_full IS 'سندات القبض مع العميل والفاتورة المسددة والصندوق وحسابه الدفتري والمبلغ غير المطبق.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_payments_full AS
SELECT p.id, p.company_id, p.voucher_number, p.reference, p.date AS doc_date, p.supplier_id,
  s.code AS supplier_code, s.name AS supplier_name, p.invoice_id, i.invoice_number AS invoice_number,
  p.expense_account_id, ea.code AS expense_account_code, ea.name_ar AS expense_account_name_ar,
  p.amount, COALESCE(p.amount_applied,0) AS amount_applied, (p.amount - COALESCE(p.amount_applied,0)) AS unapplied_amount,
  p.currency_code, p.exchange_rate, COALESCE(NULLIF(p.base_currency_amount,0), p.amount) AS base_currency_amount,
  COALESCE(p.base_currency_applied,0) AS base_currency_applied,
  p.payment_method, p.cash_box_id, cb.name AS cash_box_name, cb.account_id AS cash_gl_account_id,
  ca.code AS cash_gl_account_code, ca.name_ar AS cash_gl_account_name,
  p.check_number, p.check_date, p.notes, p.status,
  (p.deleted_at IS NOT NULL) AS is_deleted, p.deleted_at, p.deleted_by, p.deleted_reason,
  (p.status = 'cancelled') AS is_cancelled, (p.status = 'draft') AS is_draft, (p.status = 'posted') AS is_posted,
  u.full_name AS created_by_name, p.created_by, p.updated_by, p.created_at, p.updated_at
FROM payment_vouchers p
LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.company_id = p.company_id
LEFT JOIN purchase_invoices i ON i.id = p.invoice_id
LEFT JOIN accounts ea ON ea.id = p.expense_account_id
LEFT JOIN cash_boxes cb ON cb.id = p.cash_box_id AND cb.company_id = p.company_id
LEFT JOIN accounts ca ON ca.id = cb.account_id
LEFT JOIN users u ON u.id = p.created_by;--> statement-breakpoint
COMMENT ON VIEW v_payments_full IS 'سندات الصرف مع المورد والفاتورة المسددة وحساب المصروف والصندوق وحسابه الدفتري.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_cash_boxes_full AS
SELECT cb.id, cb.company_id, cb.name, cb.code, cb.account_id, a.code AS account_code, a.name_ar AS account_name_ar,
  cb.branch_id, b.name AS branch_name, cb.responsible_user_id, u.full_name AS responsible_user_name,
  cb.is_active, cb.current_balance AS stored_balance, cb.created_at, cb.updated_at
FROM cash_boxes cb
LEFT JOIN accounts a ON a.id = cb.account_id
LEFT JOIN branches b ON b.id = cb.branch_id
LEFT JOIN users u ON u.id = cb.responsible_user_id;--> statement-breakpoint
COMMENT ON VIEW v_cash_boxes_full IS 'الصناديق مع حسابها الدفتري وفرعها ومسؤولها؛ stored_balance يُدار يدوياً من الإعدادات ولا يتحدث تلقائياً مع السندات (تدقيق المرحلة 0 §4).';--> statement-breakpoint

CREATE OR REPLACE VIEW v_cash_box_movements AS
SELECT r.company_id, r.id AS movement_id, 'receipt_voucher' AS source_type, r.voucher_number AS source_number,
  r.date AS doc_date, r.cash_box_id, cb.name AS cash_box_name, cb.account_id AS cash_gl_account_id,
  'customer' AS party_type, r.customer_id AS party_id, c.name AS party_name,
  r.invoice_id, i.invoice_number AS invoice_number, r.payment_method,
  r.amount AS amount_txn, COALESCE(NULLIF(r.base_currency_amount,0), r.amount) AS amount_base,
  COALESCE(NULLIF(r.base_currency_amount,0), r.amount) AS signed_amount_base,
  r.currency_code, r.status, u.full_name AS created_by_name, r.created_at
FROM receipt_vouchers r
LEFT JOIN cash_boxes cb ON cb.id = r.cash_box_id AND cb.company_id = r.company_id
LEFT JOIN customers c ON c.id = r.customer_id
LEFT JOIN sales_invoices i ON i.id = r.invoice_id
LEFT JOIN users u ON u.id = r.created_by
WHERE r.status = 'posted' AND r.deleted_at IS NULL AND r.cash_box_id IS NOT NULL
UNION ALL
SELECT p.company_id, p.id, 'payment_voucher', p.voucher_number,
  p.date, p.cash_box_id, cb.name, cb.account_id,
  CASE WHEN p.supplier_id IS NOT NULL THEN 'supplier' WHEN p.expense_account_id IS NOT NULL THEN 'expense' ELSE 'other' END,
  COALESCE(p.supplier_id, p.expense_account_id), COALESCE(s.name, ea.name_ar),
  p.invoice_id, i.invoice_number, p.payment_method,
  p.amount, COALESCE(NULLIF(p.base_currency_amount,0), p.amount),
  -COALESCE(NULLIF(p.base_currency_amount,0), p.amount),
  p.currency_code, p.status, u.full_name, p.created_at
FROM payment_vouchers p
LEFT JOIN cash_boxes cb ON cb.id = p.cash_box_id AND cb.company_id = p.company_id
LEFT JOIN suppliers s ON s.id = p.supplier_id
LEFT JOIN accounts ea ON ea.id = p.expense_account_id
LEFT JOIN purchase_invoices i ON i.id = p.invoice_id
LEFT JOIN users u ON u.id = p.created_by
WHERE p.status = 'posted' AND p.deleted_at IS NULL AND p.cash_box_id IS NOT NULL
UNION ALL
SELECT pp.company_id, pp.id, 'pos_payment', pp.reference,
  pp.created_at::date, pp.cash_box_id, cb.name, cb.account_id,
  'customer', i.customer_id, c.name,
  pp.invoice_id, i.invoice_number, pp.method,
  pp.amount, pp.amount, pp.amount,
  'BASE', 'posted', u.full_name, pp.created_at
FROM pos_payments pp
JOIN sales_invoices i ON i.id = pp.invoice_id
LEFT JOIN cash_boxes cb ON cb.id = pp.cash_box_id AND cb.company_id = pp.company_id
LEFT JOIN customers c ON c.id = i.customer_id
LEFT JOIN users u ON u.id = pp.created_by
WHERE pp.method = 'cash' AND pp.cash_box_id IS NOT NULL;--> statement-breakpoint
COMMENT ON VIEW v_cash_box_movements IS 'تدفقات الصناديق المرحّلة فقط: سندات قبض (+)/صرف (-) مرحّلة غير محذوفة + دفعات POS النقدية. signed_amount_base بإشارة الحركة. لا يشمل تحديث الرصيد المخزن اليدوي.';--> statement-breakpoint

-- ═══ HR ══════════════════════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_departments_full AS
SELECT d.id, d.company_id, d.name, d.manager_id, e.full_name AS manager_name, d.created_at,
  (SELECT COUNT(*)::int FROM employees emp WHERE emp.department_id = d.id AND emp.company_id = d.company_id) AS employee_count
FROM departments d
LEFT JOIN employees e ON e.id = d.manager_id;--> statement-breakpoint
COMMENT ON VIEW v_departments_full IS 'الإدارات مع المدير وعدد الموظفين.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_employees_full AS
SELECT e.id, e.company_id, e.employee_number, e.full_name, e.phone, e.email, e.address,
  e.department_id, d.name AS department_name, e.position, e.grade,
  e.hire_date, e.termination_date, e.base_salary, e.opening_balance, e.opening_balance_posted, e.opening_date, e.is_active,
  CASE WHEN e.termination_date IS NOT NULL THEN 'terminated' WHEN e.is_active THEN 'active' ELSE 'inactive' END AS employment_state,
  ROUND((COALESCE(e.termination_date, CURRENT_DATE) - e.hire_date) / 365.0, 2) AS service_years,
  u.full_name AS created_by_name, e.created_by, e.created_at, e.updated_at
FROM employees e
LEFT JOIN departments d ON d.id = e.department_id AND d.company_id = e.company_id
LEFT JOIN users u ON u.id = e.created_by;--> statement-breakpoint
COMMENT ON VIEW v_employees_full IS 'الموظفون مع القسم وحالة التوظيف وسنوات الخدمة المحسوبة. لا يعرض الرقم الوطني/الوطني أو المرفقات (بيانات حساسة).';--> statement-breakpoint
COMMENT ON COLUMN v_employees_full.service_years IS '(COALESCE(termination_date, اليوم) - hire_date)/365.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_attendance_full AS
SELECT a.id, a.company_id, a.employee_id, e.employee_number, e.full_name AS employee_name, e.department_id, d.name AS department_name,
  a.date AS doc_date, a.check_in, a.check_out,
  CASE WHEN a.check_in IS NOT NULL AND a.check_out IS NOT NULL AND a.check_out > a.check_in
       THEN ROUND((EXTRACT(EPOCH FROM (a.check_out - a.check_in)) / 3600.0)::numeric, 2) ELSE NULL END AS worked_hours,
  COALESCE(a.overtime_hours,0) AS overtime_hours, a.status, a.notes
FROM attendance a
LEFT JOIN employees e ON e.id = a.employee_id
LEFT JOIN departments d ON d.id = e.department_id;--> statement-breakpoint
COMMENT ON VIEW v_attendance_full IS 'الحضور اليومي مع القسم وساعات العمل المحسوبة من الدخول/الخروج.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_leaves_full AS
SELECT l.id, l.company_id, l.employee_id, e.employee_number, e.full_name AS employee_name, e.department_id, d.name AS department_name,
  l.type, l.start_date, l.end_date, l.days, l.status, (l.status = 'cancelled') AS is_cancelled, l.reason,
  l.approved_by, u.full_name AS approved_by_name, l.approved_at, l.created_at
FROM leaves l
LEFT JOIN employees e ON e.id = l.employee_id
LEFT JOIN departments d ON d.id = e.department_id
LEFT JOIN users u ON u.id = l.approved_by;--> statement-breakpoint
COMMENT ON VIEW v_leaves_full IS 'إجازات الموظفين مع القسم والمعتمِد.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_payroll_runs_full AS
SELECT pr.id, pr.company_id, pr.run_number, pr.month, pr.year, pr.total_amount, pr.status,
  (pr.status = 'draft') AS is_draft, (pr.status = 'posted') AS is_posted, (pr.status = 'cancelled') AS is_cancelled,
  pr.notes, pr.created_by, u.full_name AS created_by_name, pr.created_at,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.net_total,0) AS computed_net_total
FROM payroll_runs pr
LEFT JOIN users u ON u.id = pr.created_by
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(net_salary),0) AS net_total FROM payroll_lines WHERE payroll_run_id = pr.id) lc ON true;--> statement-breakpoint
COMMENT ON VIEW v_payroll_runs_full IS 'مسيرات الرواتب الشهرية مع عدد بنودها وصافيها المحسوب من البنود.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_payroll_lines_full AS
SELECT pl.id, pl.payroll_run_id, pr.company_id, pr.run_number, pr.month, pr.year, pr.status AS run_status,
  pl.employee_id, e.employee_number, e.full_name AS employee_name, e.department_id, d.name AS department_name,
  pl.base_salary, COALESCE(pl.allowances,0) AS allowances, COALESCE(pl.deductions,0) AS deductions,
  COALESCE(pl.overtime,0) AS overtime, pl.net_salary, pl.created_at
FROM payroll_lines pl
JOIN payroll_runs pr ON pr.id = pl.payroll_run_id
LEFT JOIN employees e ON e.id = pl.employee_id
LEFT JOIN departments d ON d.id = e.department_id;--> statement-breakpoint
COMMENT ON VIEW v_payroll_lines_full IS 'بنود الرواتب لكل موظف مع القسم ومكونات الراتب. صلاحية الوصول: hr.view.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_end_of_service_full AS
SELECT eos.id, eos.company_id, eos.employee_id, e.employee_number, e.full_name AS employee_name, e.department_id, d.name AS department_name,
  eos.termination_date, eos.service_years, eos.last_salary, eos.eos_amount, eos.reason, eos.status,
  (eos.status = 'paid') AS is_posted, eos.cash_box_id, cb.name AS cash_box_name, eos.paid_at, eos.notes, eos.created_at
FROM end_of_service eos
LEFT JOIN employees e ON e.id = eos.employee_id
LEFT JOIN departments d ON d.id = e.department_id
LEFT JOIN cash_boxes cb ON cb.id = eos.cash_box_id;--> statement-breakpoint
COMMENT ON VIEW v_end_of_service_full IS 'مكافآت نهاية الخدمة مع الموظف والقسم وصندوق الصرف.';--> statement-breakpoint

-- ═══ POS ═════════════════════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_pos_shifts_full AS
SELECT s.id, s.company_id, s.cash_box_id, cb.name AS cash_box_name, s.user_id, u.full_name AS cashier_name,
  s.opening_amount, s.closing_amount, s.expected_amount, s.difference, s.status,
  (s.status = 'open') AS is_open, (s.status = 'cancelled') AS is_cancelled,
  s.opened_at, s.closed_at,
  COALESCE(p.cash_total,0) AS cash_payments_total, COALESCE(p.payment_count,0) AS payment_count,
  COALESCE(p.credit_total,0) AS credit_payments_total
FROM pos_shifts s
LEFT JOIN cash_boxes cb ON cb.id = s.cash_box_id AND cb.company_id = s.company_id
LEFT JOIN users u ON u.id = s.user_id
LEFT JOIN LATERAL (SELECT COALESCE(SUM(amount) FILTER (WHERE method = 'cash'),0) AS cash_total,
    COALESCE(SUM(amount) FILTER (WHERE method <> 'cash'),0) AS credit_total, COUNT(*)::int AS payment_count
  FROM pos_payments WHERE shift_id = s.id AND company_id = s.company_id) p ON true;--> statement-breakpoint
COMMENT ON VIEW v_pos_shifts_full IS 'ورديات الكاشير مع الصندوق والكاشير ومجاميع دفعات الوردية نقداً وآجلاً.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_pos_payments_full AS
SELECT pp.id, pp.company_id, pp.shift_id, pp.invoice_id, i.invoice_number, i.customer_id, c.name AS customer_name,
  i.date AS doc_date, pp.method, pp.amount, pp.cash_box_id, cb.name AS cash_box_name, pp.reference, pp.notes,
  (pp.method = 'cash') AS is_cash, u.full_name AS created_by_name, pp.created_by, pp.created_at
FROM pos_payments pp
LEFT JOIN sales_invoices i ON i.id = pp.invoice_id
LEFT JOIN customers c ON c.id = i.customer_id
LEFT JOIN cash_boxes cb ON cb.id = pp.cash_box_id AND cb.company_id = pp.company_id
LEFT JOIN users u ON u.id = pp.created_by;--> statement-breakpoint
COMMENT ON VIEW v_pos_payments_full IS 'دفعات فواتير نقطة البيع مع الوردية والفاتورة والعميل وطريقة الدفع.';--> statement-breakpoint

-- ═══ MANUFACTURING ═══════════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_boms_full AS
SELECT b.id, b.company_id, b.product_id, p.code AS product_code, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  b.version, b.is_active, b.output_quantity, b.total_cost, b.notes, b.created_at, b.updated_at,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.material_cost_total,0) AS computed_cost_total
FROM boms b
LEFT JOIN products p ON p.id = b.product_id
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(total_cost),0) AS material_cost_total FROM bom_lines WHERE bom_id = b.id) lc ON true;--> statement-breakpoint
COMMENT ON VIEW v_boms_full IS 'قوائم المواد BOM للمنتج النهائي مع تكلفتها المخزنة والمحسوبة من البنود.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_bom_lines_full AS
SELECT l.id, l.bom_id, b.company_id, b.product_id AS finished_product_id, fp.name_ar AS finished_product_name_ar,
  b.version AS bom_version, l.material_id, m.code AS material_code, m.name_ar AS material_name_ar, m.name_en AS material_name_en,
  l.quantity, l.unit_cost, l.total_cost, l.updated_at
FROM bom_lines l
JOIN boms b ON b.id = l.bom_id
LEFT JOIN products fp ON fp.id = b.product_id
LEFT JOIN products m ON m.id = l.material_id;--> statement-breakpoint
COMMENT ON VIEW v_bom_lines_full IS 'بنود قوائم المواد: المادة الخام وكميتها وتكلفة الوحدة والإجمالي.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_work_orders_full AS
SELECT wo.id, wo.company_id, wo.order_number, wo.product_id, p.code AS product_code, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  wo.bom_id, b.version AS bom_version, wo.quantity, COALESCE(wo.produced_quantity,0) AS produced_quantity, wo.status,
  (wo.status = 'cancelled') AS is_cancelled, (wo.status = 'completed') AS is_posted,
  (wo.deleted_at IS NOT NULL) AS is_deleted, wo.deleted_at, wo.deleted_by, wo.deleted_reason,
  wo.planned_start_date, wo.planned_end_date, wo.actual_start_date, wo.actual_end_date, wo.total_cost, wo.wip_materials_cost,
  CASE WHEN wo.quantity > 0 THEN (COALESCE(wo.produced_quantity,0) / wo.quantity * 100) ELSE 0 END AS completion_pct,
  wo.output_warehouse_id, w.name AS output_warehouse_name, wo.batch_number,
  wo.supervisor_id, e.full_name AS supervisor_name, wo.notes, wo.created_at, wo.updated_at,
  u.full_name AS created_by_name, wo.created_by
FROM work_orders wo
LEFT JOIN products p ON p.id = wo.product_id
LEFT JOIN boms b ON b.id = wo.bom_id
LEFT JOIN warehouses w ON w.id = wo.output_warehouse_id
LEFT JOIN employees e ON e.id = wo.supervisor_id
LEFT JOIN users u ON u.id = wo.created_by;--> statement-breakpoint
COMMENT ON VIEW v_work_orders_full IS 'أوامر التشغيل مع المنتج وقائمة المواد والمشرف ونسبة الإنجاز والتكلفة.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_work_order_consumptions_full AS
SELECT c.id, wo.company_id, c.work_order_id, wo.order_number, c.material_id, m.code AS material_code, m.name_ar AS material_name_ar,
  c.planned_quantity, c.actual_quantity, (c.actual_quantity - c.planned_quantity) AS quantity_variance,
  c.unit_cost, c.actual_unit_cost, c.updated_at
FROM work_order_consumptions c
JOIN work_orders wo ON wo.id = c.work_order_id
LEFT JOIN products m ON m.id = c.material_id;--> statement-breakpoint
COMMENT ON VIEW v_work_order_consumptions_full IS 'استهلاكات أوامر التشغيل: المخطط مقابل الفعلي وفرق الكمية وتكلفة الوحدة.';--> statement-breakpoint

-- ═══ CRM / SETTINGS / TAX ════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_leads_full AS
SELECT l.id, l.company_id, l.name, l.phone, l.email, l.company, l.source, l.status, l.rating, l.estimated_value,
  l.assigned_to, u.full_name AS assigned_to_name, l.notes, l.last_contacted_at, l.created_at, l.updated_at,
  (l.status = 'converted') AS is_converted, (l.status = 'lost') AS is_lost
FROM leads l
LEFT JOIN users u ON u.id = l.assigned_to;--> statement-breakpoint
COMMENT ON VIEW v_leads_full IS 'العملاء المحتملون مع المصدر والحالة والتقييم والمسؤول.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_opportunities_full AS
SELECT o.id, o.company_id, o.lead_id, o.customer_id, c.name AS customer_name, o.name, o.value, o.stage,
  COALESCE(o.probability,50) AS probability, o.expected_close_date, o.close_date,
  (o.stage = 'won') AS is_won, (o.stage = 'lost') AS is_lost, (o.stage IN ('won','lost')) AS is_closed,
  CASE WHEN o.expected_close_date IS NOT NULL THEN o.expected_close_date - CURRENT_DATE ELSE NULL END AS days_to_close,
  o.assigned_to, u.full_name AS assigned_to_name, o.created_at, o.updated_at
FROM opportunities o
LEFT JOIN customers c ON c.id = o.customer_id
LEFT JOIN users u ON u.id = o.assigned_to;--> statement-breakpoint
COMMENT ON VIEW v_opportunities_full IS 'الفرص التجارية مع العميل والقيمة والمرحلة والاحتمالية وأيام الإغلاق المتوقعة.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_tasks_full AS
SELECT t.id, t.company_id, t.title, t.description, t.due_date, t.priority, t.status,
  (t.status = 'done') AS is_done, (t.status <> 'done' AND t.due_date < CURRENT_DATE) AS is_overdue,
  t.opportunity_id, t.lead_id, t.customer_id, c.name AS customer_name,
  t.assigned_to, u.full_name AS assigned_to_name, t.created_at, t.updated_at
FROM tasks t
LEFT JOIN customers c ON c.id = t.customer_id
LEFT JOIN users u ON u.id = t.assigned_to;--> statement-breakpoint
COMMENT ON VIEW v_tasks_full IS 'مهام CRM مع العميل والمسؤول وعلم التأخير.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_activities_full AS
SELECT a.id, a.company_id, a.type, a.subject, a.description, a.activity_date, a.duration_minutes,
  a.lead_id, a.opportunity_id, a.customer_id, c.name AS customer_name,
  a.assigned_to, u.full_name AS assigned_to_name, a.created_at
FROM activities a
LEFT JOIN customers c ON c.id = a.customer_id
LEFT JOIN users u ON u.id = a.assigned_to;--> statement-breakpoint
COMMENT ON VIEW v_activities_full IS 'أنشطة CRM (مكالمات/اجتماعات/ملاحظات) مع العميل والمسؤول.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_units_full AS
SELECT un.id, un.company_id, un.name_ar, un.name_en, un.code, un.conversion_factor, un.base_unit_id,
  bu.name_ar AS base_unit_name_ar, un.is_active, un.created_at
FROM units un
LEFT JOIN units bu ON bu.id = un.base_unit_id;--> statement-breakpoint
COMMENT ON VIEW v_units_full IS 'كتالوج وحدات القياس مع الوحدة الأساسية المرتبطة.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_product_types_full AS
SELECT pt.id, pt.company_id, pt.name_ar, pt.name_en, pt.code, pt.usage,
  pt.appears_in_sales, pt.appears_in_purchases, pt.appears_in_inventory, pt.appears_in_manufacturing,
  pt.has_stock_tracking, pt.has_bom, pt.is_active, pt.created_at, pt.updated_at,
  sa.code AS default_sales_account_code, ca.code AS default_cogs_account_code, ia.code AS default_inventory_account_code
FROM product_types pt
LEFT JOIN accounts sa ON sa.id = pt.default_sales_account_id
LEFT JOIN accounts ca ON ca.id = pt.default_cogs_account_id
LEFT JOIN accounts ia ON ia.id = pt.default_inventory_account_id;--> statement-breakpoint
COMMENT ON VIEW v_product_types_full IS 'أنواع المنتجات مع ظهورها في الوحدات وحساباتها الافتراضية (مبيعات/تكلفة/مخزون).';--> statement-breakpoint

CREATE OR REPLACE VIEW v_branches_full AS
SELECT b.id, b.company_id, b.name, b.code, b.address, b.city, b.phone, b.is_active, b.created_at, b.updated_at,
  (SELECT COUNT(*)::int FROM warehouses w WHERE w.branch_id = b.id AND w.company_id = b.company_id) AS warehouse_count,
  (SELECT COUNT(*)::int FROM cash_boxes cb WHERE cb.branch_id = b.id AND cb.company_id = b.company_id) AS cash_box_count
FROM branches b;--> statement-breakpoint
COMMENT ON VIEW v_branches_full IS 'الفروع مع عدد مستودعاتها وصناديقها.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_tax_periods_full AS
SELECT tp.id, tp.company_id, tp.country_code, tp.period_type, tp.start_date, tp.end_date,
  (tp.end_date - tp.start_date) AS period_days, tp.status, tp.filed_at,
  (CURRENT_DATE BETWEEN tp.start_date AND tp.end_date) AS is_current_period,
  tp.created_at, tp.updated_at
FROM tax_periods tp;--> statement-breakpoint
COMMENT ON VIEW v_tax_periods_full IS 'فترات الضريبة المجزأة (open/closed/filed) مع علم الفترة الحالية — الجدول موجود في الأساس 0000 ويُقرأ تاريخياً بـ SQL خام.';--> statement-breakpoint
