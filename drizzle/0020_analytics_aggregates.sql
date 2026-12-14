-- 0020_analytics_aggregates.sql
-- Analytics aggregate layer (Phase 2): operational summaries built ONLY from
-- financially-effective rows (posted sets per Phase-0 audit §2; deleted and
-- cancelled rows are excluded here — audit detail lives in 0019 views).
-- Plus saved_analytics_queries (multi-user saved explorer specs).
-- Idempotent: CREATE OR REPLACE VIEW / CREATE TABLE+INDEX IF NOT EXISTS.

-- ═══ SAVED QUERIES (multi-user) ══════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS saved_analytics_queries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  company_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  name varchar(150) NOT NULL,
  description text,
  view_name varchar(100) NOT NULL,
  spec jsonb NOT NULL,
  is_shared boolean NOT NULL DEFAULT false,
  is_favorite boolean NOT NULL DEFAULT false,
  run_count integer NOT NULL DEFAULT 0,
  last_run_at timestamp with time zone,
  version integer NOT NULL DEFAULT 1,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT saved_analytics_queries_company_fk FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE cascade,
  CONSTRAINT saved_analytics_queries_owner_fk FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE cascade
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_saved_queries_owner_name ON saved_analytics_queries (company_id, owner_user_id, lower(name));--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_saved_queries_company_owner ON saved_analytics_queries (company_id, owner_user_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_saved_queries_shared ON saved_analytics_queries (company_id, is_shared) WHERE is_shared;--> statement-breakpoint
COMMENT ON TABLE saved_analytics_queries IS 'استعلامات المستكشف التحليلي المحفوظة (لكل مستخدم، قابلة للمشاركة داخل الشركة عند is_shared). spec = مواصفة الاستعلام الكاملة JSONB وتُتحقق من الكتالوج عند الحفظ. الوصول: المالك كاملاً، وبجبقية مستخدمي الشركة قراءة/تشغيل المشتركة فقط (يُفرض في طبقة التطبيق).';--> statement-breakpoint

-- ═══ ACCOUNTING AGGREGATES ═══════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_account_monthly_movements AS
SELECT je.company_id, je.account_id, a.code AS account_code, a.name_ar AS account_name_ar, a.name_en AS account_name_en,
  a.type AS account_type, a.nature AS account_nature, pa.code AS parent_account_code, pa.name_ar AS parent_account_name_ar,
  date_trunc('month', t.date)::date AS period_month,
  EXTRACT(YEAR FROM t.date)::int AS period_year, EXTRACT(MONTH FROM t.date)::int AS period_month_num,
  COALESCE(SUM(je.debit),0) AS total_debit, COALESCE(SUM(je.credit),0) AS total_credit,
  COALESCE(SUM(je.debit - je.credit),0) AS net_movement, COUNT(*)::int AS line_count,
  COUNT(DISTINCT je.transaction_id)::int AS transaction_count
FROM journal_entries je
JOIN transactions t ON t.id = je.transaction_id AND t.status = 'posted' AND t.deleted_at IS NULL
LEFT JOIN accounts a ON a.id = je.account_id
LEFT JOIN accounts pa ON pa.id = a.parent_id
GROUP BY je.company_id, je.account_id, a.code, a.name_ar, a.name_en, a.type, a.nature, pa.code, pa.name_ar, date_trunc('month', t.date), EXTRACT(YEAR FROM t.date), EXTRACT(MONTH FROM t.date);--> statement-breakpoint
COMMENT ON VIEW v_account_monthly_movements IS 'حركة الحسابات الشهرية من القيود المرحّلة فقط (مدين/دائن/صافي) — المنبع الصحيح لميزان المراجعة وقوائم الفترة بدل الرصيد اللحظي المخزن.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_account_ledger AS
SELECT je.id AS journal_entry_id, je.company_id, je.account_id, a.code AS account_code, a.name_ar AS account_name_ar,
  a.type AS account_type, a.nature AS account_nature, je.transaction_id, t.date::date AS doc_date, t.date AS doc_datetime,
  t.reference, t.description AS transaction_description, je.debit, je.credit, (je.debit - je.credit) AS signed_amount, je.memo,
  COALESCE(SUM(je.debit - je.credit) OVER (PARTITION BY je.company_id, je.account_id ORDER BY t.date, je.transaction_id, je.id),0) AS running_balance,
  u.full_name AS created_by_name, je.created_at
FROM journal_entries je
JOIN transactions t ON t.id = je.transaction_id AND t.status = 'posted' AND t.deleted_at IS NULL
LEFT JOIN accounts a ON a.id = je.account_id
LEFT JOIN users u ON u.id = t.created_by;--> statement-breakpoint
COMMENT ON VIEW v_account_ledger IS 'دفتر أستاذ الحساب: أسطر القيود المرحّلة برصيد جارٍ تراكمي لكل حساب (مدين-دائن).';--> statement-breakpoint

CREATE OR REPLACE VIEW v_monthly_financial_summary AS
SELECT t.company_id, date_trunc('month', t.date)::date AS period_month,
  EXTRACT(YEAR FROM t.date)::int AS period_year, EXTRACT(MONTH FROM t.date)::int AS period_month_num,
  COALESCE(SUM(je.credit - je.debit) FILTER (WHERE a.type = 'revenue'),0) AS revenue_net,
  COALESCE(SUM(je.debit - je.credit) FILTER (WHERE a.type = 'expense'),0) AS expense_net,
  COALESCE(SUM(je.credit - je.debit) FILTER (WHERE a.type = 'revenue'),0)
    - COALESCE(SUM(je.debit - je.credit) FILTER (WHERE a.type = 'expense'),0) AS operating_result,
  COALESCE(SUM(je.debit - je.credit) FILTER (WHERE a.type = 'asset'),0) AS asset_movement_net,
  COALESCE(SUM(je.credit - je.debit) FILTER (WHERE a.type = 'liability'),0) AS liability_movement_net,
  COALESCE(SUM(je.credit - je.debit) FILTER (WHERE a.type = 'equity'),0) AS equity_movement_net,
  COUNT(DISTINCT je.transaction_id)::int AS transaction_count
FROM journal_entries je
JOIN transactions t ON t.id = je.transaction_id AND t.status = 'posted' AND t.deleted_at IS NULL
LEFT JOIN accounts a ON a.id = je.account_id
GROUP BY t.company_id, date_trunc('month', t.date), EXTRACT(YEAR FROM t.date), EXTRACT(MONTH FROM t.date);--> statement-breakpoint
COMMENT ON VIEW v_monthly_financial_summary IS 'ملخص مالي شهري من القيود المرحّلة: صافي الإيرادات والمصروفات ونتيجة التشغيل وحركات الأصول/الخصوم/حقوق الملكية.';--> statement-breakpoint

-- ═══ PARTY LEDGERS (running balance, base currency) ═════════════════════════
CREATE OR REPLACE VIEW v_customer_ledger AS
WITH movements AS (
  SELECT i.company_id, i.customer_id AS party_id, 'sales_invoice' AS doc_type, i.id AS doc_id, i.invoice_number AS doc_number,
    i.date AS doc_date, i.due_date, i.created_at AS doc_datetime,
    COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) AS debit_amount, 0::numeric AS credit_amount,
    i.currency_code, i.status, u.full_name AS created_by_name
  FROM sales_invoices i LEFT JOIN users u ON u.id = i.created_by
  WHERE i.status IN ('posted','partially_paid','paid') AND i.deleted_at IS NULL
  UNION ALL
  SELECT r.company_id, r.customer_id, 'sales_return', r.id, r.return_number, r.date, NULL, r.created_at,
    0::numeric, COALESCE(NULLIF(r.base_currency_amount,0), r.total_amount), r.currency_code, r.status, u.full_name
  FROM sales_returns r LEFT JOIN users u ON u.id = r.created_by
  WHERE r.status = 'posted' AND r.deleted_at IS NULL
  UNION ALL
  SELECT rv.company_id, rv.customer_id, 'receipt_voucher', rv.id, rv.voucher_number, rv.date, NULL, rv.created_at,
    0::numeric, COALESCE(NULLIF(rv.base_currency_amount,0), rv.amount), rv.currency_code, rv.status, u.full_name
  FROM receipt_vouchers rv LEFT JOIN users u ON u.id = rv.created_by
  WHERE rv.status = 'posted' AND rv.deleted_at IS NULL AND rv.customer_id IS NOT NULL
  UNION ALL
  SELECT c.company_id, c.id, 'opening_balance', c.id, c.code, COALESCE(c.opening_date, c.created_at::date), NULL, c.created_at,
    c.opening_balance, 0::numeric, 'BASE', 'posted', NULL
  FROM customers c WHERE c.opening_balance_posted AND COALESCE(c.opening_balance,0) <> 0
)
SELECT m.company_id, m.party_id AS customer_id, c.code AS customer_code, c.name AS customer_name,
  m.doc_type, m.doc_id, m.doc_number, m.doc_date, m.due_date, m.doc_datetime,
  m.debit_amount, m.credit_amount, (m.debit_amount - m.credit_amount) AS signed_amount,
  COALESCE(SUM(m.debit_amount - m.credit_amount) OVER (PARTITION BY m.company_id, m.party_id ORDER BY m.doc_date, m.doc_datetime, m.doc_type, m.doc_number),0) AS running_balance,
  m.currency_code, m.status, m.created_by_name
FROM movements m
LEFT JOIN customers c ON c.id = m.party_id;--> statement-breakpoint
COMMENT ON VIEW v_customer_ledger IS 'كشف حساب العميل الجاري بالعملة الأساسية: فواتير مرحّلة (+) ومردودات وسندات قبض مرحّلة بكامل مبلغ السند الأساسي (-) ورصيد افتتاحي مرحّل. مطابق لمنطق إعادة حساب رصيد العميل في وحدة المبيعات.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_supplier_ledger AS
WITH movements AS (
  SELECT i.company_id, i.supplier_id AS party_id, 'purchase_invoice' AS doc_type, i.id AS doc_id, i.invoice_number AS doc_number,
    i.date AS doc_date, i.due_date, i.created_at AS doc_datetime,
    COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) AS debit_amount, 0::numeric AS credit_amount,
    i.currency_code, i.status, u.full_name AS created_by_name
  FROM purchase_invoices i LEFT JOIN users u ON u.id = i.created_by
  WHERE i.status IN ('posted','partially_paid','paid') AND i.deleted_at IS NULL
  UNION ALL
  SELECT r.company_id, r.supplier_id, 'purchase_return', r.id, r.return_number, r.date, NULL, r.created_at,
    0::numeric, COALESCE(NULLIF(r.base_currency_amount,0), r.total_amount), r.currency_code, r.status, u.full_name
  FROM purchase_returns r LEFT JOIN users u ON u.id = r.created_by
  WHERE r.status = 'posted' AND r.deleted_at IS NULL
  UNION ALL
  SELECT pv.company_id, pv.supplier_id, 'payment_voucher', pv.id, pv.voucher_number, pv.date, NULL, pv.created_at,
    0::numeric, COALESCE(NULLIF(pv.base_currency_amount,0), pv.amount), pv.currency_code, pv.status, u.full_name
  FROM payment_vouchers pv LEFT JOIN users u ON u.id = pv.created_by
  WHERE pv.status = 'posted' AND pv.deleted_at IS NULL AND pv.supplier_id IS NOT NULL
  UNION ALL
  SELECT s.company_id, s.id, 'opening_balance', s.id, s.code, COALESCE(s.opening_date, s.created_at::date), NULL, s.created_at,
    s.opening_balance, 0::numeric, 'BASE', 'posted', NULL
  FROM suppliers s WHERE s.opening_balance_posted AND COALESCE(s.opening_balance,0) <> 0
)
SELECT m.company_id, m.party_id AS supplier_id, s.code AS supplier_code, s.name AS supplier_name,
  m.doc_type, m.doc_id, m.doc_number, m.doc_date, m.due_date, m.doc_datetime,
  m.debit_amount, m.credit_amount, (m.debit_amount - m.credit_amount) AS signed_amount,
  COALESCE(SUM(m.debit_amount - m.credit_amount) OVER (PARTITION BY m.company_id, m.party_id ORDER BY m.doc_date, m.doc_datetime, m.doc_type, m.doc_number),0) AS running_balance,
  m.currency_code, m.status, m.created_by_name
FROM movements m
LEFT JOIN suppliers s ON s.id = m.party_id;--> statement-breakpoint
COMMENT ON VIEW v_supplier_ledger IS 'كشف حساب المورد الجاري بالعملة الأساسية: فواتير مرحّلة (+) ومردودات وسندات صرف مرحّلة بكامل المبلغ (-) ورصيد افتتاحي مرحّل.';--> statement-breakpoint

-- ═══ AR / AP AGING ═══════════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_ar_aging AS
SELECT c.company_id, c.id AS customer_id, c.code AS customer_code, c.name AS customer_name,
  c.balance AS stored_balance, c.credit_limit,
  COALESCE(a.open_count,0) AS open_invoice_count, COALESCE(a.total_open_base,0) AS total_open_amount_base,
  COALESCE(a.current_amt,0) AS current_amount,
  COALESCE(a.b0_30,0) AS bucket_0_30, COALESCE(a.b31_60,0) AS bucket_31_60,
  COALESCE(a.b61_90,0) AS bucket_61_90, COALESCE(a.b91_180,0) AS bucket_91_180, COALESCE(a.b_over_180,0) AS bucket_over_180,
  COALESCE(a.overdue_amt,0) AS overdue_amount, a.oldest_due_date,
  CASE WHEN c.credit_limit IS NOT NULL AND c.credit_limit > 0 THEN (COALESCE(a.total_open_base,0) / c.credit_limit * 100) ELSE NULL END AS credit_utilization_pct
FROM customers c
LEFT JOIN LATERAL (
  SELECT COUNT(*)::int AS open_count, COALESCE(SUM(amt),0) AS total_open_base,
    COALESCE(SUM(amt) FILTER (WHERE od <= 0),0) AS current_amt,
    COALESCE(SUM(amt) FILTER (WHERE od BETWEEN 1 AND 30),0) AS b0_30,
    COALESCE(SUM(amt) FILTER (WHERE od BETWEEN 31 AND 60),0) AS b31_60,
    COALESCE(SUM(amt) FILTER (WHERE od BETWEEN 61 AND 90),0) AS b61_90,
    COALESCE(SUM(amt) FILTER (WHERE od BETWEEN 91 AND 180),0) AS b91_180,
    COALESCE(SUM(amt) FILTER (WHERE od > 180),0) AS b_over_180,
    COALESCE(SUM(amt) FILTER (WHERE od > 0),0) AS overdue_amt,
    MIN(due_date) AS oldest_due_date
  FROM (
    SELECT (COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) - COALESCE(i.base_currency_paid,0)) AS amt,
      CASE WHEN i.due_date IS NULL THEN 0 ELSE (CURRENT_DATE - i.due_date) END AS od, i.due_date
    FROM sales_invoices i
    WHERE i.customer_id = c.id AND i.company_id = c.company_id
      AND i.status IN ('posted','partially_paid') AND i.deleted_at IS NULL
      AND COALESCE(i.payment_type,'credit') <> 'cash'
      AND (COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) - COALESCE(i.base_currency_paid,0)) > 0
  ) open_inv
) a ON true;--> statement-breakpoint
COMMENT ON VIEW v_ar_aging IS 'أعمار ذمم العملاء (آجل فقط، مرحّلة، بالأساسي) بسلال الأيام المتأخرة عن الاستحقاق + نسبة استغلال الحد الائتماني. الفواتير بلا تاريخ استحقاق ت عدّ جارية.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_ap_aging AS
SELECT s.company_id, s.id AS supplier_id, s.code AS supplier_code, s.name AS supplier_name,
  s.balance AS stored_balance,
  COALESCE(a.open_count,0) AS open_invoice_count, COALESCE(a.total_open_base,0) AS total_open_amount_base,
  COALESCE(a.current_amt,0) AS current_amount,
  COALESCE(a.b0_30,0) AS bucket_0_30, COALESCE(a.b31_60,0) AS bucket_31_60,
  COALESCE(a.b61_90,0) AS bucket_61_90, COALESCE(a.b91_180,0) AS bucket_91_180, COALESCE(a.b_over_180,0) AS bucket_over_180,
  COALESCE(a.overdue_amt,0) AS overdue_amount, a.oldest_due_date
FROM suppliers s
LEFT JOIN LATERAL (
  SELECT COUNT(*)::int AS open_count, COALESCE(SUM(amt),0) AS total_open_base,
    COALESCE(SUM(amt) FILTER (WHERE od <= 0),0) AS current_amt,
    COALESCE(SUM(amt) FILTER (WHERE od BETWEEN 1 AND 30),0) AS b0_30,
    COALESCE(SUM(amt) FILTER (WHERE od BETWEEN 31 AND 60),0) AS b31_60,
    COALESCE(SUM(amt) FILTER (WHERE od BETWEEN 61 AND 90),0) AS b61_90,
    COALESCE(SUM(amt) FILTER (WHERE od BETWEEN 91 AND 180),0) AS b91_180,
    COALESCE(SUM(amt) FILTER (WHERE od > 180),0) AS b_over_180,
    COALESCE(SUM(amt) FILTER (WHERE od > 0),0) AS overdue_amt,
    MIN(due_date) AS oldest_due_date
  FROM (
    SELECT (COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) - COALESCE(i.base_currency_paid,0)) AS amt,
      CASE WHEN i.due_date IS NULL THEN 0 ELSE (CURRENT_DATE - i.due_date) END AS od, i.due_date
    FROM purchase_invoices i
    WHERE i.supplier_id = s.id AND i.company_id = s.company_id
      AND i.status IN ('posted','partially_paid') AND i.deleted_at IS NULL
      AND COALESCE(i.payment_type,'credit') <> 'cash'
      AND (COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) - COALESCE(i.base_currency_paid,0)) > 0
  ) open_inv
) a ON true;--> statement-breakpoint
COMMENT ON VIEW v_ap_aging IS 'أعمار ذمم الموردين (آجل فقط، مرحّلة، بالأساسي) بسلال الأيام المتأخرة + أقدم استحقاق.';--> statement-breakpoint

-- ═══ PRODUCT / INVENTORY ANALYTICS ═══════════════════════════════════════════
CREATE OR REPLACE VIEW v_product_performance AS
SELECT p.id AS product_id, p.company_id, p.code AS product_code, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  pc.name AS category_name, pt.name_ar AS product_type_name, p.cost_price, p.sale_price, p.is_active,
  COALESCE(sa.sold_qty,0) AS sold_qty_base, COALESCE(sa.sales_revenue,0) AS sales_revenue,
  COALESCE(sa.sales_cogs,0) AS sales_cogs, (COALESCE(sa.sales_revenue,0) - COALESCE(sa.sales_cogs,0)) AS gross_profit,
  COALESCE(sa.invoice_count,0) AS sales_invoice_count, sa.last_sale_date,
  COALESCE(sr.returned_qty,0) AS returned_qty_base, COALESCE(sr.returned_value,0) AS returned_value,
  COALESCE(pa.purchased_qty,0) AS purchased_qty_base, COALESCE(pa.purchased_value,0) AS purchased_value,
  CASE WHEN COALESCE(pa.purchased_qty,0) > 0 THEN (pa.purchased_value / pa.purchased_qty) ELSE NULL END AS avg_purchase_price,
  pa.last_purchase_date,
  COALESCE(pr.preturns_qty,0) AS purchase_returned_qty_base, COALESCE(pr.preturns_value,0) AS purchase_returned_value,
  COALESCE(st.current_qty,0) AS current_stock_qty, (COALESCE(st.current_qty,0) * p.cost_price) AS current_stock_value
FROM products p
LEFT JOIN product_categories pc ON pc.id = p.category_id
LEFT JOIN product_types pt ON pt.id = p.product_type_id
LEFT JOIN LATERAL (
  SELECT COALESCE(SUM(COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1))),0) AS sold_qty,
    COALESCE(SUM(l.line_total),0) AS sales_revenue,
    COALESCE(SUM((CASE WHEN l.unit_cost > 0 THEN l.unit_cost ELSE p.cost_price END) * COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1))),0) AS sales_cogs,
    COUNT(DISTINCT l.invoice_id)::int AS invoice_count, MAX(i.date) AS last_sale_date
  FROM sales_invoice_lines l JOIN sales_invoices i ON i.id = l.invoice_id
  WHERE l.product_id = p.id AND i.company_id = p.company_id AND i.status IN ('posted','partially_paid','paid') AND i.deleted_at IS NULL
) sa ON true
LEFT JOIN LATERAL (
  SELECT COALESCE(SUM(COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1))),0) AS returned_qty, COALESCE(SUM(l.line_total),0) AS returned_value
  FROM sales_return_lines l JOIN sales_returns r ON r.id = l.return_id
  WHERE l.product_id = p.id AND r.company_id = p.company_id AND r.status = 'posted' AND r.deleted_at IS NULL
) sr ON true
LEFT JOIN LATERAL (
  SELECT COALESCE(SUM(COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1))),0) AS purchased_qty, COALESCE(SUM(l.line_total),0) AS purchased_value, MAX(i.date) AS last_purchase_date
  FROM purchase_invoice_lines l JOIN purchase_invoices i ON i.id = l.invoice_id
  WHERE l.product_id = p.id AND i.company_id = p.company_id AND i.status IN ('posted','partially_paid','paid') AND i.deleted_at IS NULL
) pa ON true
LEFT JOIN LATERAL (
  SELECT COALESCE(SUM(COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1))),0) AS preturns_qty, COALESCE(SUM(l.line_total),0) AS preturns_value
  FROM purchase_return_lines l JOIN purchase_returns r ON r.id = l.return_id
  WHERE l.product_id = p.id AND r.company_id = p.company_id AND r.status = 'posted' AND r.deleted_at IS NULL
) pr ON true
LEFT JOIN LATERAL (SELECT COALESCE(SUM(quantity),0) AS current_qty FROM stock WHERE product_id = p.id AND company_id = p.company_id) st ON true;--> statement-breakpoint
COMMENT ON VIEW v_product_performance IS 'أداء الصنف عبر كل الدورات (مرحّلة فقط): مباع وقيمته وتكلفة بضاعة مباعة من لقطة تكلفة السطر وربح إجمالي، مشترى ومتوسط سعر الشراء، مرتجعات الطرفين، والمخزون الحالي.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_product_ledger AS
WITH movements AS (
  SELECT i.company_id, l.product_id, NULL::uuid AS warehouse_id, i.date AS doc_date, i.created_at AS doc_datetime,
    'purchase_invoice' AS source_type, l.invoice_id AS source_id, i.invoice_number AS source_number,
    COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)) AS qty_signed, l.line_total AS value_signed
  FROM purchase_invoice_lines l JOIN purchase_invoices i ON i.id = l.invoice_id
  WHERE l.product_id IS NOT NULL AND i.status IN ('posted','partially_paid','paid') AND i.deleted_at IS NULL
  UNION ALL
  SELECT i.company_id, l.product_id, NULL::uuid, i.date, i.created_at, 'purchase_return', l.return_id, r.return_number,
    -COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)), -l.line_total
  FROM purchase_return_lines l JOIN purchase_returns r ON r.id = l.return_id JOIN purchase_invoices i ON i.id = r.invoice_id
  WHERE r.status = 'posted' AND r.deleted_at IS NULL
  UNION ALL
  SELECT i.company_id, l.product_id, NULL::uuid, i.date, i.created_at, 'sales_invoice', l.invoice_id, i.invoice_number,
    -COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)),
    -((CASE WHEN l.unit_cost > 0 THEN l.unit_cost ELSE COALESCE(p.cost_price,0) END) * COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)))
  FROM sales_invoice_lines l JOIN sales_invoices i ON i.id = l.invoice_id LEFT JOIN products p ON p.id = l.product_id
  WHERE i.status IN ('posted','partially_paid','paid') AND i.deleted_at IS NULL
  UNION ALL
  SELECT r.company_id, l.product_id, NULL::uuid, r.date, r.created_at, 'sales_return', l.return_id, r.return_number,
    COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)),
    (COALESCE(p.cost_price,0) * COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1)))
  FROM sales_return_lines l JOIN sales_returns r ON r.id = l.return_id LEFT JOIN products p ON p.id = l.product_id
  WHERE r.status = 'posted' AND r.deleted_at IS NULL
  UNION ALL
  SELECT sa.company_id, l.product_id, l.warehouse_id, sa.date, sa.created_at, 'stock_adjustment', l.adjustment_id, sa.adjustment_number,
    l.difference, COALESCE(l.difference * COALESCE(l.unit_cost, COALESCE(p.cost_price,0)),0)
  FROM stock_adjustment_lines l JOIN stock_adjustments sa ON sa.id = l.adjustment_id LEFT JOIN products p ON p.id = l.product_id
  WHERE sa.posted_at IS NOT NULL
  UNION ALL
  SELECT t.company_id, l.product_id, t.from_warehouse_id, t.date::date, t.date, 'warehouse_transfer_out', l.transfer_id, t.transfer_number,
    -l.quantity, -(l.quantity * COALESCE(p.cost_price,0))
  FROM warehouse_transfer_lines l JOIN warehouse_transfers t ON t.id = l.transfer_id LEFT JOIN products p ON p.id = l.product_id
  WHERE t.status = 'completed'
  UNION ALL
  SELECT t.company_id, l.product_id, t.to_warehouse_id, t.date::date, t.date, 'warehouse_transfer_in', l.transfer_id, t.transfer_number,
    l.quantity, (l.quantity * COALESCE(p.cost_price,0))
  FROM warehouse_transfer_lines l JOIN warehouse_transfers t ON t.id = l.transfer_id LEFT JOIN products p ON p.id = l.product_id
  WHERE t.status = 'completed'
  UNION ALL
  SELECT wo.company_id, c.material_id, NULL::uuid, COALESCE(wo.actual_end_date, wo.planned_end_date, CURRENT_DATE), wo.created_at, 'work_order_consumption', c.work_order_id, wo.order_number,
    -c.actual_quantity, -(c.actual_quantity * COALESCE(c.actual_unit_cost, c.unit_cost, 0))
  FROM work_order_consumptions c JOIN work_orders wo ON wo.id = c.work_order_id
  WHERE COALESCE(c.actual_quantity,0) <> 0 AND wo.deleted_at IS NULL
  UNION ALL
  SELECT p.company_id, p.id, p.opening_warehouse_id, COALESCE(p.opening_date, p.created_at::date), p.created_at, 'opening_stock', p.id, 'OPENING',
    p.opening_stock_qty, (p.opening_stock_qty * p.cost_price)
  FROM products p WHERE p.opening_stock_posted AND COALESCE(p.opening_stock_qty,0) <> 0
)
SELECT m.company_id, m.product_id, pr.code AS product_code, pr.name_ar AS product_name_ar,
  m.warehouse_id, w.name AS warehouse_name, m.doc_date, m.doc_datetime, m.source_type, m.source_id, m.source_number,
  m.qty_signed, m.value_signed,
  COALESCE(SUM(m.qty_signed) OVER (PARTITION BY m.company_id, m.product_id, COALESCE(m.warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid) ORDER BY m.doc_date, m.doc_datetime, m.source_type, m.source_id::text),0) AS running_qty,
  COALESCE(SUM(m.value_signed) OVER (PARTITION BY m.company_id, m.product_id, COALESCE(m.warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid) ORDER BY m.doc_date, m.doc_datetime, m.source_type, m.source_id::text),0) AS running_value
FROM movements m
LEFT JOIN products pr ON pr.id = m.product_id
LEFT JOIN warehouses w ON w.id = m.warehouse_id;--> statement-breakpoint
COMMENT ON VIEW v_product_ledger IS 'دفتر حركة الصنف الموحد: مشتريات/مرتجعات/مبيعات (بقيمة التكلفة)/تسويات مرحّلة/تحويلات/استهلاك تصنيع/مخزون افتتاحي، مع رصيد جارٍ للكمية والقيمة لكل منتج ومستودع. الحركات بلا مستودع صريح (فواتير) تتجمع في باكت warehouse فارغ.';--> statement-breakpoint

-- ═══ MONTHLY SUMMARIES ═══════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_monthly_sales_summary AS
SELECT i.company_id, date_trunc('month', i.date)::date AS period_month,
  EXTRACT(YEAR FROM i.date)::int AS period_year, EXTRACT(MONTH FROM i.date)::int AS period_month_num,
  i.customer_id, c.name AS customer_name,
  COUNT(*)::int AS invoice_count,
  COALESCE(SUM(i.subtotal),0) AS subtotal_txn, COALESCE(SUM(COALESCE(i.discount_amount,0)),0) AS discount_txn,
  COALESCE(SUM(COALESCE(i.vat_amount,0)),0) AS vat_txn, COALESCE(SUM(i.total_amount),0) AS total_txn,
  COALESCE(SUM(COALESCE(i.paid_amount,0)),0) AS paid_txn,
  COALESCE(SUM(i.total_amount - COALESCE(i.paid_amount,0)),0) AS outstanding_txn,
  COALESCE(SUM(COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount)),0) AS total_base,
  COALESCE(SUM(COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) - COALESCE(i.base_currency_paid,0)),0) AS outstanding_base,
  COALESCE(ret.returns_count,0) AS returns_count, COALESCE(ret.returns_total_base,0) AS returns_total_base,
  (COALESCE(SUM(COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount)),0) - COALESCE(ret.returns_total_base,0)) AS net_total_base
FROM sales_invoices i
LEFT JOIN customers c ON c.id = i.customer_id
LEFT JOIN LATERAL (
  SELECT COUNT(*)::int AS returns_count, COALESCE(SUM(COALESCE(NULLIF(base_currency_amount,0), total_amount)),0) AS returns_total_base
  FROM sales_returns r WHERE r.customer_id = i.customer_id AND r.company_id = i.company_id
    AND r.status = 'posted' AND r.deleted_at IS NULL AND date_trunc('month', r.date) = date_trunc('month', i.date)
) ret ON true
WHERE i.status IN ('posted','partially_paid','paid') AND i.deleted_at IS NULL
GROUP BY i.company_id, date_trunc('month', i.date), EXTRACT(YEAR FROM i.date), EXTRACT(MONTH FROM i.date), i.customer_id, c.name, ret.returns_count, ret.returns_total_base;--> statement-breakpoint
COMMENT ON VIEW v_monthly_sales_summary IS 'مبيعات شهرية لكل عميل (مرحّلة): عدد الفواتير ومجاميع العملة والأساسي ومستحق، ومخصوماً منها مردودات نفس الشهر والعميل = net_total_base.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_monthly_purchases_summary AS
SELECT i.company_id, date_trunc('month', i.date)::date AS period_month,
  EXTRACT(YEAR FROM i.date)::int AS period_year, EXTRACT(MONTH FROM i.date)::int AS period_month_num,
  i.supplier_id, s.name AS supplier_name,
  COUNT(*)::int AS invoice_count,
  COALESCE(SUM(i.subtotal),0) AS subtotal_txn, COALESCE(SUM(COALESCE(i.discount_amount,0)),0) AS discount_txn,
  COALESCE(SUM(COALESCE(i.vat_amount,0)),0) AS vat_txn, COALESCE(SUM(i.total_amount),0) AS total_txn,
  COALESCE(SUM(COALESCE(i.paid_amount,0)),0) AS paid_txn,
  COALESCE(SUM(i.total_amount - COALESCE(i.paid_amount,0)),0) AS outstanding_txn,
  COALESCE(SUM(COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount)),0) AS total_base,
  COALESCE(SUM(COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) - COALESCE(i.base_currency_paid,0)),0) AS outstanding_base,
  COALESCE(ret.returns_count,0) AS returns_count, COALESCE(ret.returns_total_base,0) AS returns_total_base,
  (COALESCE(SUM(COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount)),0) - COALESCE(ret.returns_total_base,0)) AS net_total_base
FROM purchase_invoices i
LEFT JOIN suppliers s ON s.id = i.supplier_id
LEFT JOIN LATERAL (
  SELECT COUNT(*)::int AS returns_count, COALESCE(SUM(COALESCE(NULLIF(base_currency_amount,0), total_amount)),0) AS returns_total_base
  FROM purchase_returns r WHERE r.supplier_id = i.supplier_id AND r.company_id = i.company_id
    AND r.status = 'posted' AND r.deleted_at IS NULL AND date_trunc('month', r.date) = date_trunc('month', i.date)
) ret ON true
WHERE i.status IN ('posted','partially_paid','paid') AND i.deleted_at IS NULL
GROUP BY i.company_id, date_trunc('month', i.date), EXTRACT(YEAR FROM i.date), EXTRACT(MONTH FROM i.date), i.supplier_id, s.name, ret.returns_count, ret.returns_total_base;--> statement-breakpoint
COMMENT ON VIEW v_monthly_purchases_summary IS 'مشتريات شهرية لكل مورد (مرحّلة) صافياً من مردودات نفس الشهر والمورد.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_monthly_sales_by_product AS
SELECT i.company_id, date_trunc('month', i.date)::date AS period_month,
  EXTRACT(YEAR FROM i.date)::int AS period_year, EXTRACT(MONTH FROM i.date)::int AS period_month_num,
  l.product_id, p.code AS product_code, p.name_ar AS product_name_ar, pc.name AS category_name,
  COALESCE(SUM(COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1))),0) AS qty_base,
  COALESCE(SUM(l.line_total),0) AS revenue_txn,
  COALESCE(SUM((CASE WHEN l.unit_cost > 0 THEN l.unit_cost ELSE COALESCE(p.cost_price,0) END) * COALESCE(NULLIF(l.base_quantity,0), l.quantity * COALESCE(l.unit_factor,1))),0) AS cogs_est,
  COUNT(DISTINCT l.invoice_id)::int AS invoice_count, COUNT(DISTINCT i.customer_id)::int AS customer_count
FROM sales_invoice_lines l
JOIN sales_invoices i ON i.id = l.invoice_id AND i.status IN ('posted','partially_paid','paid') AND i.deleted_at IS NULL
LEFT JOIN products p ON p.id = l.product_id
LEFT JOIN product_categories pc ON pc.id = p.category_id
GROUP BY i.company_id, date_trunc('month', i.date), EXTRACT(YEAR FROM i.date), EXTRACT(MONTH FROM i.date), l.product_id, p.code, p.name_ar, pc.name;--> statement-breakpoint
COMMENT ON VIEW v_monthly_sales_by_product IS 'مبيعات شهرية لكل صنف: كمية بالوحدة الأساسية وإيرادات وتكلفة بضاعة مباعة تقديرية من لقطة السطر وعدد الفواتير والعملاء.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_vat_operations AS
WITH months AS (
  SELECT company_id, date_trunc('month', date)::date AS period_month FROM sales_invoices WHERE status IN ('posted','partially_paid','paid') AND deleted_at IS NULL
  UNION SELECT company_id, date_trunc('month', date)::date FROM purchase_invoices WHERE status IN ('posted','partially_paid','paid') AND deleted_at IS NULL
  UNION SELECT company_id, date_trunc('month', date)::date FROM sales_returns WHERE status = 'posted' AND deleted_at IS NULL
  UNION SELECT company_id, date_trunc('month', date)::date FROM purchase_returns WHERE status = 'posted' AND deleted_at IS NULL
),
out_s AS (
  SELECT company_id, date_trunc('month', date)::date AS period_month,
    COALESCE(SUM(COALESCE(vat_amount,0) * COALESCE(exchange_rate,1)),0) AS vat_base, COUNT(*)::int AS cnt
  FROM sales_invoices WHERE status IN ('posted','partially_paid','paid') AND deleted_at IS NULL GROUP BY company_id, date_trunc('month', date)
),
out_r AS (
  SELECT company_id, date_trunc('month', date)::date AS period_month,
    COALESCE(SUM(COALESCE(vat_amount,0) * COALESCE(exchange_rate,1)),0) AS vat_base
  FROM sales_returns WHERE status = 'posted' AND deleted_at IS NULL GROUP BY company_id, date_trunc('month', date)
),
in_p AS (
  SELECT company_id, date_trunc('month', date)::date AS period_month,
    COALESCE(SUM(COALESCE(vat_amount,0) * COALESCE(exchange_rate,1)),0) AS vat_base, COUNT(*)::int AS cnt
  FROM purchase_invoices WHERE status IN ('posted','partially_paid','paid') AND deleted_at IS NULL GROUP BY company_id, date_trunc('month', date)
),
in_r AS (
  SELECT company_id, date_trunc('month', date)::date AS period_month,
    COALESCE(SUM(COALESCE(vat_amount,0) * COALESCE(exchange_rate,1)),0) AS vat_base
  FROM purchase_returns WHERE status = 'posted' AND deleted_at IS NULL GROUP BY company_id, date_trunc('month', date)
)
SELECT m.company_id, m.period_month,
  EXTRACT(YEAR FROM m.period_month)::int AS period_year, EXTRACT(MONTH FROM m.period_month)::int AS period_month_num,
  COALESCE(out_s.vat_base,0) - COALESCE(out_r.vat_base,0) AS output_vat_base,
  COALESCE(in_p.vat_base,0) - COALESCE(in_r.vat_base,0) AS input_vat_base,
  (COALESCE(out_s.vat_base,0) - COALESCE(out_r.vat_base,0)) - (COALESCE(in_p.vat_base,0) - COALESCE(in_r.vat_base,0)) AS net_vat_base,
  COALESCE(out_s.cnt,0) AS sales_invoice_count, COALESCE(in_p.cnt,0) AS purchase_invoice_count
FROM months m
LEFT JOIN out_s ON out_s.company_id = m.company_id AND out_s.period_month = m.period_month
LEFT JOIN out_r ON out_r.company_id = m.company_id AND out_r.period_month = m.period_month
LEFT JOIN in_p ON in_p.company_id = m.company_id AND in_p.period_month = m.period_month
LEFT JOIN in_r ON in_r.company_id = m.company_id AND in_r.period_month = m.period_month;--> statement-breakpoint
COMMENT ON VIEW v_vat_operations IS 'عمليات ضريبة القيمة المضافة شهرياً بالعملة الأساسية (vat_amount × exchange_rate): مخرجات صافية من مردودات المبيعات ومدخلات صافية من مردودات المشتريات والفرق المستحق.';--> statement-breakpoint

CREATE OR REPLACE VIEW v_cash_box_monthly_summary AS
SELECT m.company_id, m.cash_box_id, cb.name AS cash_box_name, date_trunc('month', m.doc_date)::date AS period_month,
  EXTRACT(YEAR FROM m.doc_date)::int AS period_year, EXTRACT(MONTH FROM m.doc_date)::int AS period_month_num,
  COALESCE(SUM(m.signed_amount_base) FILTER (WHERE m.source_type = 'receipt_voucher'),0) AS receipts_base,
  COALESCE(SUM(m.signed_amount_base) FILTER (WHERE m.source_type = 'payment_voucher'),0) AS payments_base,
  COALESCE(SUM(m.signed_amount_base) FILTER (WHERE m.source_type = 'pos_payment'),0) AS pos_cash_base,
  COALESCE(SUM(m.signed_amount_base),0) AS net_movement_base, COUNT(*)::int AS movement_count
FROM v_cash_box_movements m
LEFT JOIN cash_boxes cb ON cb.id = m.cash_box_id AND cb.company_id = m.company_id
GROUP BY m.company_id, m.cash_box_id, cb.name, date_trunc('month', m.doc_date), EXTRACT(YEAR FROM m.doc_date), EXTRACT(MONTH FROM m.doc_date);--> statement-breakpoint
COMMENT ON VIEW v_cash_box_monthly_summary IS 'حركة الصناديق الشهرية المرحّلة مصنفة بالمصدر (قبض/صرف/POS نقدي) وصافيها.';--> statement-breakpoint

-- ═══ UNIFIED DOCUMENTS ═══════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_business_documents AS
SELECT i.company_id, 'sales_invoice' AS doc_type, i.id AS doc_id, i.invoice_number AS doc_number, i.reference,
  i.date AS doc_date, i.due_date, CASE WHEN i.is_pos THEN 'pos' ELSE 'sales' END AS channel,
  'customer' AS party_type, i.customer_id AS party_id, c.name AS party_name,
  i.subtotal, COALESCE(i.discount_amount,0) AS discount_amount, COALESCE(i.vat_amount,0) AS vat_amount,
  i.total_amount, COALESCE(i.paid_amount,0) AS paid_amount, (i.total_amount - COALESCE(i.paid_amount,0)) AS outstanding_amount,
  i.currency_code, COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) AS base_total_amount,
  COALESCE(i.base_currency_paid,0) AS base_paid_amount,
  (COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) - COALESCE(i.base_currency_paid,0)) AS base_outstanding_amount,
  i.status, (i.deleted_at IS NOT NULL) AS is_deleted, (i.status = 'cancelled') AS is_cancelled,
  (i.status = 'draft') AS is_draft, (i.status = 'posted') AS is_posted,
  cb.name AS cash_box_name, i.created_by, u.full_name AS created_by_name, i.created_at
FROM sales_invoices i
LEFT JOIN customers c ON c.id = i.customer_id
LEFT JOIN cash_boxes cb ON cb.id = i.cash_box_id
LEFT JOIN users u ON u.id = i.created_by
UNION ALL
SELECT i.company_id, 'purchase_invoice', i.id, i.invoice_number, i.reference, i.date, i.due_date, 'purchases',
  'supplier', i.supplier_id, s.name,
  i.subtotal, COALESCE(i.discount_amount,0), COALESCE(i.vat_amount,0), i.total_amount, COALESCE(i.paid_amount,0),
  (i.total_amount - COALESCE(i.paid_amount,0)), i.currency_code,
  COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount), COALESCE(i.base_currency_paid,0),
  (COALESCE(NULLIF(i.base_currency_amount,0), i.total_amount) - COALESCE(i.base_currency_paid,0)),
  i.status, (i.deleted_at IS NOT NULL), (i.status = 'cancelled'), (i.status = 'draft'), (i.status = 'posted'),
  cb.name, i.created_by, u.full_name, i.created_at
FROM purchase_invoices i
LEFT JOIN suppliers s ON s.id = i.supplier_id
LEFT JOIN cash_boxes cb ON cb.id = i.cash_box_id
LEFT JOIN users u ON u.id = i.created_by
UNION ALL
SELECT r.company_id, 'sales_return', r.id, r.return_number, r.reference, r.date, NULL, 'sales',
  'customer', r.customer_id, c.name, r.subtotal, 0, COALESCE(r.vat_amount,0), r.total_amount, 0, r.total_amount,
  r.currency_code, COALESCE(NULLIF(r.base_currency_amount,0), r.total_amount), 0,
  COALESCE(NULLIF(r.base_currency_amount,0), r.total_amount),
  r.status, (r.deleted_at IS NOT NULL), (r.status = 'cancelled'), (r.status = 'draft'), (r.status = 'posted'),
  cb.name, r.created_by, u.full_name, r.created_at
FROM sales_returns r
LEFT JOIN customers c ON c.id = r.customer_id
LEFT JOIN cash_boxes cb ON cb.id = r.cash_box_id
LEFT JOIN users u ON u.id = r.created_by
UNION ALL
SELECT r.company_id, 'purchase_return', r.id, r.return_number, r.reference, r.date, NULL, 'purchases',
  'supplier', r.supplier_id, s.name, r.subtotal, 0, COALESCE(r.vat_amount,0), r.total_amount, 0, r.total_amount,
  r.currency_code, COALESCE(NULLIF(r.base_currency_amount,0), r.total_amount), 0,
  COALESCE(NULLIF(r.base_currency_amount,0), r.total_amount),
  r.status, (r.deleted_at IS NOT NULL), (r.status = 'cancelled'), (r.status = 'draft'), (r.status = 'posted'),
  cb.name, r.created_by, u.full_name, r.created_at
FROM purchase_returns r
LEFT JOIN suppliers s ON s.id = r.supplier_id
LEFT JOIN cash_boxes cb ON cb.id = r.cash_box_id
LEFT JOIN users u ON u.id = r.created_by
UNION ALL
SELECT q.company_id, 'quotation', q.id, q.quotation_number, q.reference, q.date, q.expiry_date, 'sales',
  'customer', q.customer_id, c.name, q.total_amount, 0, 0, q.total_amount, 0, q.total_amount,
  'BASE', q.total_amount, 0, q.total_amount,
  q.status, false, (q.status = 'cancelled'), (q.status = 'draft'), (q.status = 'converted'),
  cb.name, q.created_by, u.full_name, q.created_at
FROM quotations q
LEFT JOIN customers c ON c.id = q.customer_id
LEFT JOIN cash_boxes cb ON cb.id = q.cash_box_id
LEFT JOIN users u ON u.id = q.created_by
UNION ALL
SELECT o.company_id, 'purchase_order', o.id, o.order_number, o.reference, o.date, o.expected_date, 'purchases',
  'supplier', o.supplier_id, s.name, o.total_amount, 0, 0, o.total_amount, 0, o.total_amount,
  'BASE', o.total_amount, 0, o.total_amount,
  o.status, false, (o.status = 'cancelled'), (o.status = 'draft'), (o.status = 'invoiced'),
  cb.name, o.created_by, u.full_name, o.created_at
FROM purchase_orders o
LEFT JOIN suppliers s ON s.id = o.supplier_id
LEFT JOIN cash_boxes cb ON cb.id = o.cash_box_id
LEFT JOIN users u ON u.id = o.created_by
UNION ALL
SELECT rv.company_id, 'receipt_voucher', rv.id, rv.voucher_number, rv.reference, rv.date, NULL, 'cash',
  'customer', rv.customer_id, c.name, rv.amount, 0, 0, rv.amount, COALESCE(rv.amount_applied,0),
  (rv.amount - COALESCE(rv.amount_applied,0)), rv.currency_code,
  COALESCE(NULLIF(rv.base_currency_amount,0), rv.amount), COALESCE(rv.base_currency_applied,0),
  (COALESCE(NULLIF(rv.base_currency_amount,0), rv.amount) - COALESCE(rv.base_currency_applied,0)),
  rv.status, (rv.deleted_at IS NOT NULL), (rv.status = 'cancelled'), (rv.status = 'draft'), (rv.status = 'posted'),
  cb.name, rv.created_by, u.full_name, rv.created_at
FROM receipt_vouchers rv
LEFT JOIN customers c ON c.id = rv.customer_id
LEFT JOIN cash_boxes cb ON cb.id = rv.cash_box_id
LEFT JOIN users u ON u.id = rv.created_by
UNION ALL
SELECT pv.company_id, 'payment_voucher', pv.id, pv.voucher_number, pv.reference, pv.date, NULL, 'cash',
  'supplier', pv.supplier_id, s.name, pv.amount, 0, 0, pv.amount, COALESCE(pv.amount_applied,0),
  (pv.amount - COALESCE(pv.amount_applied,0)), pv.currency_code,
  COALESCE(NULLIF(pv.base_currency_amount,0), pv.amount), COALESCE(pv.base_currency_applied,0),
  (COALESCE(NULLIF(pv.base_currency_amount,0), pv.amount) - COALESCE(pv.base_currency_applied,0)),
  pv.status, (pv.deleted_at IS NOT NULL), (pv.status = 'cancelled'), (pv.status = 'draft'), (pv.status = 'posted'),
  cb.name, pv.created_by, u.full_name, pv.created_at
FROM payment_vouchers pv
LEFT JOIN suppliers s ON s.id = pv.supplier_id
LEFT JOIN cash_boxes cb ON cb.id = pv.cash_box_id
LEFT JOIN users u ON u.id = pv.created_by
UNION ALL
SELECT t.company_id, 'journal_transaction', t.id, t.reference, t.reference, t.date::date, NULL, 'accounting',
  'account', NULL, NULL, t.total_amount, 0, 0, t.total_amount, t.total_amount, 0,
  'BASE', t.total_amount, t.total_amount, 0,
  t.status, (t.deleted_at IS NOT NULL), (t.status = 'cancelled'), (t.status = 'draft'), (t.status = 'posted'),
  NULL, t.created_by, u.full_name, t.created_at
FROM transactions t
LEFT JOIN users u ON u.id = t.created_by;--> statement-breakpoint
COMMENT ON VIEW v_business_documents IS 'المستندات الموحدة عبر كل الأنواع بأعمدة موحدة (نوع/رقم/طرف/تواريخ/مجاميع/مدفوع/مستحق/أساسي/حالة/أعلام حذف) — أساس أي استعلام حر شامل. المردودات paid=0 والمستحق=إجمالي المرتجع؛ السندات: الإجمالي=المبلغ والمدفوع=المطبق.';--> statement-breakpoint
