-- 0022_party_dimension.sql
-- Party (counterparty) dimension on journal lines and vouchers: every
-- journal_entries row can carry party_type (customer|supplier|employee) +
-- party_id, and payment/receipt vouchers carry the same pair on the header.
-- This is the GL subledger key: party statements/balances can be read
-- straight from journal lines (filter by party + control accounts) instead
-- of re-deriving them from documents, and a payment voucher can pay an
-- EMPLOYEE (advance, EOS settlement) — not only a supplier.
-- Polymorphic pair (no FK), mirroring transactions.source_type/source_id
-- (0021): party_id references customers/suppliers/employees by party_type.
-- Convention (builders + backfill): every line of a party document's entry
-- carries the party; manual journals set it per line (optional).
-- Idempotent: ADD COLUMN IF NOT EXISTS / guarded constraints/indexes.

ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS party_type varchar(20);--> statement-breakpoint
ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS party_id uuid;--> statement-breakpoint
ALTER TABLE payment_vouchers ADD COLUMN IF NOT EXISTS party_type varchar(20);--> statement-breakpoint
ALTER TABLE payment_vouchers ADD COLUMN IF NOT EXISTS party_id uuid;--> statement-breakpoint
ALTER TABLE receipt_vouchers ADD COLUMN IF NOT EXISTS party_type varchar(20);--> statement-breakpoint
ALTER TABLE receipt_vouchers ADD COLUMN IF NOT EXISTS party_id uuid;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'je_party_pair_chk') THEN
    ALTER TABLE journal_entries ADD CONSTRAINT je_party_pair_chk CHECK (
      (party_id IS NULL AND party_type IS NULL)
      OR (party_id IS NOT NULL AND party_type IN ('customer', 'supplier', 'employee'))
    );
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pv_party_pair_chk') THEN
    ALTER TABLE payment_vouchers ADD CONSTRAINT pv_party_pair_chk CHECK (
      (party_id IS NULL AND party_type IS NULL)
      OR (party_id IS NOT NULL AND party_type IN ('customer', 'supplier', 'employee'))
    );
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rv_party_pair_chk') THEN
    ALTER TABLE receipt_vouchers ADD CONSTRAINT rv_party_pair_chk CHECK (
      (party_id IS NULL AND party_type IS NULL)
      OR (party_id IS NOT NULL AND party_type IN ('customer', 'supplier', 'employee'))
    );
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_je_party ON journal_entries (company_id, party_type, party_id) WHERE party_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_pv_party ON payment_vouchers (company_id, party_type, party_id) WHERE party_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_rv_party ON receipt_vouchers (company_id, party_type, party_id) WHERE party_id IS NOT NULL;--> statement-breakpoint
COMMENT ON COLUMN journal_entries.party_type IS 'نوع الطرف: customer|supplier|employee — يقترن دائماً بـ party_id (قيد je_party_pair_chk).';--> statement-breakpoint
COMMENT ON COLUMN journal_entries.party_id IS 'معرّف الطرف حسب party_type (عميل/مورد/موظف) — مفتاح الأستاذ المساعد من بنود القيود مباشرة.';--> statement-breakpoint
COMMENT ON COLUMN payment_vouchers.party_type IS 'نوع الطرف المدفوع له: supplier|employee|customer — party_id يقابل supplier_id عند المورد.';--> statement-breakpoint
COMMENT ON COLUMN payment_vouchers.party_id IS 'معرّف الطرف المدفوع له حسب party_type (يسمح بصرف رواتب/سلف لموظف لا مورد).';--> statement-breakpoint
COMMENT ON COLUMN receipt_vouchers.party_type IS 'نوع الطرف القابض: customer عادة — party_id يقابل customer_id.';--> statement-breakpoint
COMMENT ON COLUMN receipt_vouchers.party_id IS 'معرّف الطرف القابض حسب party_type.';--> statement-breakpoint

-- ─── Voucher header backfill (unified dimension from the legacy columns) ────
UPDATE payment_vouchers SET party_type = 'supplier', party_id = supplier_id
 WHERE party_id IS NULL AND supplier_id IS NOT NULL;--> statement-breakpoint
UPDATE receipt_vouchers SET party_type = 'customer', party_id = customer_id
 WHERE party_id IS NULL AND customer_id IS NOT NULL;--> statement-breakpoint

-- ─── Journal-line backfill from the typed source link (0021) ────────────────
UPDATE journal_entries je SET party_type = 'customer', party_id = si.customer_id
 FROM transactions t JOIN sales_invoices si ON si.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type IN ('sales_invoice', 'sales_invoice_cogs') AND si.customer_id IS NOT NULL;--> statement-breakpoint
UPDATE journal_entries je SET party_type = 'customer', party_id = sr.customer_id
 FROM transactions t JOIN sales_returns sr ON sr.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type = 'sales_return' AND sr.customer_id IS NOT NULL;--> statement-breakpoint
UPDATE journal_entries je SET party_type = 'customer', party_id = rv.customer_id
 FROM transactions t JOIN receipt_vouchers rv ON rv.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type = 'receipt_voucher' AND rv.customer_id IS NOT NULL;--> statement-breakpoint
UPDATE journal_entries je SET party_type = 'supplier', party_id = pi.supplier_id
 FROM transactions t JOIN purchase_invoices pi ON pi.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type = 'purchase_invoice' AND pi.supplier_id IS NOT NULL;--> statement-breakpoint
UPDATE journal_entries je SET party_type = 'supplier', party_id = pr.supplier_id
 FROM transactions t JOIN purchase_returns pr ON pr.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type = 'purchase_return' AND pr.supplier_id IS NOT NULL;--> statement-breakpoint
UPDATE journal_entries je SET party_type = 'supplier', party_id = pv.supplier_id
 FROM transactions t JOIN payment_vouchers pv ON pv.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type = 'payment_voucher' AND pv.supplier_id IS NOT NULL;--> statement-breakpoint

-- ─── View: appended party columns (shape-safe on replay) ────────────────────
CREATE OR REPLACE VIEW v_journal_entries_full AS
SELECT je.id, je.company_id, je.transaction_id, t.date::date AS doc_date, t.date AS doc_datetime,
  t.reference, t.description AS transaction_description, t.status AS transaction_status,
  (t.status = 'cancelled') AS is_cancelled, (t.status = 'draft') AS is_draft, (t.status = 'posted') AS is_posted,
  (t.deleted_at IS NOT NULL) AS is_deleted,
  je.account_id, a.code AS account_code, a.name_ar AS account_name_ar, a.name_en AS account_name_en,
  a.type AS account_type, a.nature AS account_nature, pa.code AS parent_account_code, pa.name_ar AS parent_account_name_ar,
  je.debit, je.credit, (je.debit - je.credit) AS signed_amount, je.memo,
  u.full_name AS created_by_name, je.created_by, je.created_at, t.source_type, t.source_id,
  je.party_type, je.party_id,
  CASE je.party_type WHEN 'customer' THEN pc.name WHEN 'supplier' THEN ps.name WHEN 'employee' THEN pe.full_name END AS party_name
FROM journal_entries je
JOIN transactions t ON t.id = je.transaction_id
LEFT JOIN accounts a ON a.id = je.account_id
LEFT JOIN accounts pa ON pa.id = a.parent_id
LEFT JOIN users u ON u.id = t.created_by
LEFT JOIN customers pc ON je.party_type = 'customer' AND pc.id = je.party_id
LEFT JOIN suppliers ps ON je.party_type = 'supplier' AND ps.id = je.party_id
LEFT JOIN employees pe ON je.party_type = 'employee' AND pe.id = je.party_id;--> statement-breakpoint
COMMENT ON VIEW v_journal_entries_full IS 'أسطر القيود كاملة مع رابط مصدر القيد وبُعد الطرف party_type/party_id/party_name (0022) — رصيد الطرف يُقرأ من بنود حسابات الرقابة لهذا الطرف.';--> statement-breakpoint
