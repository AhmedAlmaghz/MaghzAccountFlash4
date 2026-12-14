-- 0021_journal_source_link.sql
-- Proper journal -> source-document link (Phase 5). Until now the link was
-- textual (transactions.reference = invoice_number / voucher_number), which
-- the analytics views in 0019 had to join on. This adds typed columns,
-- backfills them from the reference text, and re-points the invoice views
-- to source-first matching (reference fallback kept for rows stamped by
-- main-process posting paths that do not set the source yet).
-- Idempotent: ADD COLUMN IF NOT EXISTS / guarded UPDATEs / CREATE OR REPLACE.

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS source_type varchar(40);--> statement-breakpoint
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS source_id uuid;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_transactions_source ON transactions (company_id, source_type, source_id) WHERE source_id IS NOT NULL;--> statement-breakpoint
COMMENT ON COLUMN transactions.source_type IS 'نوع المستند مصدر القيد: sales_invoice|sales_invoice_cogs|purchase_invoice|sales_return|purchase_return|receipt_voucher|payment_voucher — أو NULL لقيد يدوي.';--> statement-breakpoint
COMMENT ON COLUMN transactions.source_id IS 'معرّف المستند المصدر (uuid) — الربط الرسمي مع المستند بدل مطابقة reference النصية.';--> statement-breakpoint

-- ─── Backfill from reference text (only rows not yet linked) ─────────────────
UPDATE transactions t SET source_type = 'sales_invoice', source_id = si.id
FROM sales_invoices si
WHERE t.source_id IS NULL AND t.company_id = si.company_id
  AND t.reference IN (si.invoice_number, si.invoice_number || '-COGS');--> statement-breakpoint
UPDATE transactions t SET source_type = 'purchase_invoice', source_id = pi.id
FROM purchase_invoices pi
WHERE t.source_id IS NULL AND t.company_id = pi.company_id
  AND t.reference = pi.invoice_number;--> statement-breakpoint
UPDATE transactions t SET source_type = 'sales_return', source_id = sr.id
FROM sales_returns sr
WHERE t.source_id IS NULL AND t.company_id = sr.company_id
  AND t.reference = sr.return_number;--> statement-breakpoint
UPDATE transactions t SET source_type = 'purchase_return', source_id = pr.id
FROM purchase_returns pr
WHERE t.source_id IS NULL AND t.company_id = pr.company_id
  AND t.reference = pr.return_number;--> statement-breakpoint
UPDATE transactions t SET source_type = 'receipt_voucher', source_id = rv.id
FROM receipt_vouchers rv
WHERE t.source_id IS NULL AND t.company_id = rv.company_id
  AND t.reference = rv.voucher_number;--> statement-breakpoint
UPDATE transactions t SET source_type = 'payment_voucher', source_id = pv.id
FROM payment_vouchers pv
WHERE t.source_id IS NULL AND t.company_id = pv.company_id
  AND t.reference = pv.voucher_number;--> statement-breakpoint

-- ─── Views: source-first journal linkage (reference fallback for unstamped rows) ──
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
  WHERE je.company_id = i.company_id
    AND ((t.source_id = i.id AND t.source_type IN ('sales_invoice','sales_invoice_cogs'))
         OR (t.source_id IS NULL AND t.reference IN (i.invoice_number, i.invoice_number || '-COGS')))) jt ON true;--> statement-breakpoint
COMMENT ON VIEW v_sales_invoices_full IS 'فواتير المبيعات كاملة؛ مجاميع القيد مرتبطة بالمصدر (source_id) أولاً مع احتياطي نصي reference للقيود غير المختمة (0021).';--> statement-breakpoint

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
  WHERE je.company_id = i.company_id
    AND ((t.source_id = i.id AND t.source_type = 'purchase_invoice')
         OR (t.source_id IS NULL AND t.reference IN (i.invoice_number, i.invoice_number || '-COGS')))) jt ON true;--> statement-breakpoint
COMMENT ON VIEW v_purchase_invoices_full IS 'فواتير المشتريات كاملة؛ مجاميع القيد مرتبطة بالمصدر (source_id) أولاً مع احتياطي نصي (0021).';--> statement-breakpoint

CREATE OR REPLACE VIEW v_transactions_full AS
SELECT t.id, t.company_id, t.date AS doc_datetime, t.date::date AS doc_date, t.reference, t.description,
  t.total_amount, t.status, (t.status = 'cancelled') AS is_cancelled, (t.status = 'draft') AS is_draft, (t.status = 'posted') AS is_posted,
  (t.deleted_at IS NOT NULL) AS is_deleted, t.deleted_at, t.deleted_by, t.deleted_reason,
  u.full_name AS created_by_name, t.created_by, t.updated_by, t.created_at, t.updated_at,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.total_debit,0) AS total_debit, COALESCE(lc.total_credit,0) AS total_credit,
  t.source_type, t.source_id
FROM transactions t
LEFT JOIN users u ON u.id = t.created_by
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(debit),0) AS total_debit, COALESCE(SUM(credit),0) AS total_credit FROM journal_entries WHERE transaction_id = t.id) lc ON true;--> statement-breakpoint
COMMENT ON VIEW v_transactions_full IS 'القيود المحاسبية مع المنشئ ومجاميع الأسطر ورابط المصدر الرسمي source_type/source_id (0021).';--> statement-breakpoint

CREATE OR REPLACE VIEW v_journal_entries_full AS
SELECT je.id, je.company_id, je.transaction_id, t.date::date AS doc_date, t.date AS doc_datetime,
  t.reference, t.description AS transaction_description, t.status AS transaction_status,
  (t.status = 'cancelled') AS is_cancelled, (t.status = 'draft') AS is_draft, (t.status = 'posted') AS is_posted,
  (t.deleted_at IS NOT NULL) AS is_deleted,
  je.account_id, a.code AS account_code, a.name_ar AS account_name_ar, a.name_en AS account_name_en,
  a.type AS account_type, a.nature AS account_nature, pa.code AS parent_account_code, pa.name_ar AS parent_account_name_ar,
  je.debit, je.credit, (je.debit - je.credit) AS signed_amount, je.memo,
  u.full_name AS created_by_name, je.created_by, je.created_at, t.source_type, t.source_id
FROM journal_entries je
JOIN transactions t ON t.id = je.transaction_id
LEFT JOIN accounts a ON a.id = je.account_id
LEFT JOIN accounts pa ON pa.id = a.parent_id
LEFT JOIN users u ON u.id = t.created_by;--> statement-breakpoint
COMMENT ON VIEW v_journal_entries_full IS 'أسطر القيود كاملة مع رابط مصدر القيد source_type/source_id (0021).';--> statement-breakpoint
