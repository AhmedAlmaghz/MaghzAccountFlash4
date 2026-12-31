-- 0001_squashed_0001_0022.sql
-- Squashed consolidation of migrations 0001-0022 (generated 2026-12-31):
-- every statement below is copied VERBATIM from its source file, in the
-- original order, re-emitted with a statement-breakpoint marker after
-- EACH statement (marker-less source files such as 0004 are split with
-- the same SQL-aware scanner the runners use, so every chunk is a single
-- prepared-statement-safe command). No DDL was regenerated, so the
-- resulting schema is identical to applying 0000_init.sql followed by
-- 0001..0022 in sequence (catalog-verified). Runners apply this file
-- right after 0000_init.sql on fresh databases; on existing databases it
-- replays once (all statements are idempotent by repo convention) and is
-- then recorded in app_schema_migrations / __pglite_migrations.
-- Future migrations continue as 0002_*, 0003_*, ... on top of this file.


-- ─── from 0001_asset_periods.sql (12 statements, squashed verbatim) ───
-- 0001_asset_periods: fixed-asset operational fields, sub-period accounting
-- locks (monthly / quarterly / half-yearly), soft-close state, and the
-- asset-disposal gains account (41902) for existing companies.
--
-- Conventions: every statement is breakpoint-terminated (the Electron runner
-- and PGlite split on the marker) and idempotent (IF NOT EXISTS / guarded
-- DO blocks / WHERE NOT EXISTS), so replaying is always safe.

ALTER TABLE "fixed_assets" ADD COLUMN IF NOT EXISTS "location" varchar(150);
--> statement-breakpoint
ALTER TABLE "fixed_assets" ADD COLUMN IF NOT EXISTS "custodian" varchar(200);
--> statement-breakpoint
ALTER TABLE "fixed_assets" ADD COLUMN IF NOT EXISTS "serial_number" varchar(100);
--> statement-breakpoint
ALTER TABLE "fixed_assets" ADD COLUMN IF NOT EXISTS "warranty_expiry" date;
--> statement-breakpoint
ALTER TABLE "fixed_assets" ADD COLUMN IF NOT EXISTS "notes" text;
--> statement-breakpoint
ALTER TABLE "accounting_periods" ADD COLUMN IF NOT EXISTS "period_type" varchar(20) DEFAULT 'annual' NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_accounting_periods_year') THEN
    ALTER TABLE "accounting_periods" DROP CONSTRAINT "uq_accounting_periods_year";
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_accounting_periods_range') THEN
    ALTER TABLE "accounting_periods" ADD CONSTRAINT "uq_accounting_periods_range" UNIQUE("company_id","start_date","end_date");
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounting_periods_status') THEN
    ALTER TABLE "accounting_periods" DROP CONSTRAINT "accounting_periods_status";
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounting_periods_status') THEN
    ALTER TABLE "accounting_periods" ADD CONSTRAINT "accounting_periods_status" CHECK ("status" IN ('open','soft_closed','closed'));
  END IF;
END $$;
--> statement-breakpoint
INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
SELECT c.id, '41902', 'أرباح استبعاد الأصول الثابتة', 'Fixed Asset Disposal Gains',
       (SELECT id FROM accounts WHERE company_id = c.id AND code = '41' LIMIT 1),
       'revenue', 'credit', FALSE, 0
FROM companies c
WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE company_id = c.id AND code = '41902');
--> statement-breakpoint
INSERT INTO default_accounts (company_id, function_key, account_id, is_required, description)
SELECT a.company_id, 'default_asset_disposal_gain', a.id, false, 'حساب أرباح استبعاد الأصول الثابتة'
FROM accounts a
WHERE a.code = '41902'
  AND NOT EXISTS (SELECT 1 FROM default_accounts WHERE company_id = a.company_id AND function_key = 'default_asset_disposal_gain');
--> statement-breakpoint

-- ─── from 0002_products_opening_date.sql (1 statements, squashed verbatim) ───
-- Additive, idempotent migration: products carry the date their opening
-- stock was posted. Mirrors customers/suppliers/accounts/employees
-- (opening_date, added by the historical 0013 migration) so the opening
-- journal entry, the FIFO layer and every statement/aging report can be
-- ordered by a user-supplied date instead of the entry timestamp.
--
-- The column is nullable on purpose:
--   * NULL = no opening stock was ever posted for this product.
--   * a date = postProductStockOpening stamped it atomically with the JE.
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "opening_date" date;
--> statement-breakpoint

-- ─── from 0003_sessions.sql (4 statements, squashed verbatim) ───
-- ===== 0003_sessions =====
-- Multi-user sessions table: authoritative store for user sessions.
-- (Phase 1 — plan 00-plan-multi-user.md, Section 1, migration table)
CREATE TABLE IF NOT EXISTS sessions (
  token uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id uuid NOT NULL,
  fingerprint text,
  ip_address text,
  user_agent text,
  expires_at timestamptz NOT NULL DEFAULT NOW() + INTERVAL '30 minutes',
  absolute_expires_at timestamptz NOT NULL DEFAULT NOW() + INTERVAL '8 hours',
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  last_activity_at timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sessions_active ON sessions(company_id, user_id, revoked_at) WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);
--> statement-breakpoint

-- ─── from 0004_doc_version_columns.sql (21 statements, squashed verbatim) ───
-- ===== 0004_doc_version_columns =====
-- Optimistic concurrency (multi-user document locking): add `doc_version`
-- to all 13 document tables. Update paths pass the expected version
-- (`expectedVersion` in update payloads) — a mismatch rejects the save with
-- a conflict error ("документ изменился, перезагрузите форму").
--
-- Multi-user rules (B2):
--  - Client: load the document via getById (fresh doc_version) into
--    formData.docVersion; pass `expectedVersion: formData.docVersion` on save.
--  - Server: UPDATE ... SET doc_version = doc_version + 1 WHERE id = $1 AND
--    company_id = $2 AND doc_version = $expected AND status = 'draft' →
--    rowCount === 0 → 409-style conflict (no write).
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE quotation_lines ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE sales_return_lines ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE purchase_invoice_lines ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE purchase_order_lines ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE purchase_return_lines ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoices_doc_version ON sales_invoices(company_id, doc_version);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoice_lines_doc_version ON sales_invoice_lines(invoice_id, doc_version);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_quotations_doc_version ON quotations(company_id, doc_version);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_returns_doc_version ON sales_returns(company_id, doc_version);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_doc_version ON purchase_invoices(company_id, doc_version);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_orders_doc_version ON purchase_orders(company_id, doc_version);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_returns_doc_version ON purchase_returns(company_id, doc_version);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_journal_entries_doc_version ON journal_entries(transaction_id, doc_version);
--> statement-breakpoint

-- ─── from 0005_document_number_uniques.sql (26 statements, squashed verbatim) ───
-- ===== 0005_document_number_uniques =====
-- Phase 3 (multi-user): hard-unique document numbers.
--
-- Problem (see plan 00-plan-multi-user.md, Phase 3): two concurrent creators
-- used to pass the "is this number free?" check and insert, both landing on
-- the same invoice_number / quotation_number / return_number / order_number /
-- voucher_number. The database now rejects duplicates itself:
--   1) Dedupe existing duplicates first (keep the lowest id per number).
--   2) Add UNIQUE (company_id, number_column) to the 12 document tables.
--   3) document_sequences gets UNIQUE (company_id, document_type) as well.
--
-- Idempotent: deletes are no-ops on re-run; constraints are guarded by
-- pg_constraint checks (PostgreSQL has no ADD CONSTRAINT IF NOT EXISTS).

-- 1) Deduplicates (safe to re-run: only exact duplicates beyond the first are deleted)

DELETE FROM sales_invoices WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, invoice_number ORDER BY id) AS rn
    FROM sales_invoices WHERE invoice_number IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM quotations WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, quotation_number ORDER BY id) AS rn
    FROM quotations WHERE quotation_number IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM sales_returns WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, return_number ORDER BY id) AS rn
    FROM sales_returns WHERE return_number IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM purchase_invoices WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, invoice_number ORDER BY id) AS rn
    FROM purchase_invoices WHERE invoice_number IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM purchase_orders WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, order_number ORDER BY id) AS rn
    FROM purchase_orders WHERE order_number IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM purchase_returns WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, return_number ORDER BY id) AS rn
    FROM purchase_returns WHERE return_number IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM work_orders WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, order_number ORDER BY id) AS rn
    FROM work_orders WHERE order_number IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM payroll_runs WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, run_number ORDER BY id) AS rn
    FROM payroll_runs WHERE run_number IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM receipt_vouchers WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, voucher_number ORDER BY id) AS rn
    FROM receipt_vouchers WHERE voucher_number IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM payment_vouchers WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, voucher_number ORDER BY id) AS rn
    FROM payment_vouchers WHERE voucher_number IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM customers WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, code ORDER BY id) AS rn
    FROM customers WHERE code IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM suppliers WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, code ORDER BY id) AS rn
    FROM suppliers WHERE code IS NOT NULL
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
DELETE FROM document_sequences WHERE id IN (
  SELECT d.id FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY company_id, document_type ORDER BY id) AS rn
    FROM document_sequences
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
-- 2) UNIQUE constraints on the 12 document tables (PostgreSQL-side, idempotent).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sales_invoices'::regclass AND conname = 'uq_sales_invoices_company_invoice_number') THEN
    ALTER TABLE sales_invoices ADD CONSTRAINT uq_sales_invoices_company_invoice_number UNIQUE (company_id, invoice_number);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'quotations'::regclass AND conname = 'uq_quotations_company_quotation_number') THEN
    ALTER TABLE quotations ADD CONSTRAINT uq_quotations_company_quotation_number UNIQUE (company_id, quotation_number);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sales_returns'::regclass AND conname = 'uq_sales_returns_company_return_number') THEN
    ALTER TABLE sales_returns ADD CONSTRAINT uq_sales_returns_company_return_number UNIQUE (company_id, return_number);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'purchase_invoices'::regclass AND conname = 'uq_purchase_invoices_company_invoice_number') THEN
    ALTER TABLE purchase_invoices ADD CONSTRAINT uq_purchase_invoices_company_invoice_number UNIQUE (company_id, invoice_number);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'purchase_orders'::regclass AND conname = 'uq_purchase_orders_company_order_number') THEN
    ALTER TABLE purchase_orders ADD CONSTRAINT uq_purchase_orders_company_order_number UNIQUE (company_id, order_number);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'purchase_returns'::regclass AND conname = 'uq_purchase_returns_company_return_number') THEN
    ALTER TABLE purchase_returns ADD CONSTRAINT uq_purchase_returns_company_return_number UNIQUE (company_id, return_number);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'work_orders'::regclass AND conname = 'uq_work_orders_company_order_number') THEN
    ALTER TABLE work_orders ADD CONSTRAINT uq_work_orders_company_order_number UNIQUE (company_id, order_number);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'payroll_runs'::regclass AND conname = 'uq_payroll_runs_company_run_number') THEN
    ALTER TABLE payroll_runs ADD CONSTRAINT uq_payroll_runs_company_run_number UNIQUE (company_id, run_number);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'receipt_vouchers'::regclass AND conname = 'uq_receipt_vouchers_company_voucher_number') THEN
    ALTER TABLE receipt_vouchers ADD CONSTRAINT uq_receipt_vouchers_company_voucher_number UNIQUE (company_id, voucher_number);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'payment_vouchers'::regclass AND conname = 'uq_payment_vouchers_company_voucher_number') THEN
    ALTER TABLE payment_vouchers ADD CONSTRAINT uq_payment_vouchers_company_voucher_number UNIQUE (company_id, voucher_number);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'customers'::regclass AND conname = 'uq_customers_company_code') THEN
    ALTER TABLE customers ADD CONSTRAINT uq_customers_company_code UNIQUE (company_id, code);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'suppliers'::regclass AND conname = 'uq_suppliers_company_code') THEN
    ALTER TABLE suppliers ADD CONSTRAINT uq_suppliers_company_code UNIQUE (company_id, code);
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'document_sequences'::regclass AND conname = 'uq_document_sequences_company_document_type') THEN
    ALTER TABLE document_sequences ADD CONSTRAINT uq_document_sequences_company_document_type UNIQUE (company_id, document_type);
  END IF;
END
$$;
--> statement-breakpoint

-- ─── from 0006_audit_session_id.sql (3 statements, squashed verbatim) ───
-- ===== 0006_audit_session_id =====
-- Phase 5 (multi-user): `audit_logs.session_id` — the sessions.token that
-- produced the audit entry (see plan 00-plan-multi-user.md Phase 5).
-- FK to sessions(token), ON DELETE SET NULL — deleting a session keeps the
-- audit trail readable (same as user_id).

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS session_id uuid;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'audit_logs'::regclass AND conname = 'audit_logs_session_id_fk') THEN
    ALTER TABLE audit_logs
      ADD CONSTRAINT audit_logs_session_id_fk
      FOREIGN KEY (session_id) REFERENCES sessions(token) ON DELETE SET NULL;
  END IF;
END
$$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_audit_logs_session_id ON audit_logs(session_id) WHERE session_id IS NOT NULL;
--> statement-breakpoint

-- ─── from 0007_remove_line_discount_vat.sql (4 statements, squashed verbatim) ───
-- 0007 — Phase A-1: حذف الخصم + الضريبة على مستوى الصنف من الفواتير
-- المستخدم: "قم بحذف الضريبة والخصم على مستوى الصنف في الفواتير وأبقهما على مستوى الفاتورة".
-- الجدولين: sales_invoice_lines (المبيعات) + purchase_invoice_lines (المشتريات).
-- القيم وقت الحذف كانت افتراضية (0/15%) — خطأ سياسة لأن المفترض الحقيقي يغلفه المحرك
-- (invoice.discountPercent/vatAmount) + القيد المحاسبي في build*PostingStatements.
ALTER TABLE sales_invoice_lines DROP COLUMN IF EXISTS discount_percent;
--> statement-breakpoint
ALTER TABLE sales_invoice_lines DROP COLUMN IF EXISTS vat_percent;
--> statement-breakpoint
ALTER TABLE purchase_invoice_lines DROP COLUMN IF EXISTS discount_percent;
--> statement-breakpoint
ALTER TABLE purchase_invoice_lines DROP COLUMN IF EXISTS vat_percent;
--> statement-breakpoint

-- ─── from 0008_pos_checkout_repair.sql (33 statements, squashed verbatim) ───
-- Repair for long-lived PGlite / older databases whose 0000_init snapshot
-- predates the POS and multi-currency columns. Every ADD is idempotent: on a
-- current database this migration is a no-op. POS checkout referenced these
-- columns and failed with SQLSTATE 42703 → the generic "خطأ في قاعدة البيانات".
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS currency_code varchar(3) DEFAULT 'YER' NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS exchange_rate numeric(18,6) DEFAULT '1' NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS base_currency_amount numeric(18,4) DEFAULT '0' NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS base_currency_paid numeric(18,4) DEFAULT '0' NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS discount_amount numeric(18,4) DEFAULT '0';
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS vat_amount numeric(18,4) DEFAULT '0';
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS paid_amount numeric(18,4) DEFAULT '0';
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS payment_type varchar(10) DEFAULT 'credit' NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS cash_box_id uuid;
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS is_pos boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS shift_id uuid;
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS last_reval_rate numeric(18,6);
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS attachments jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS currency_code varchar(3) DEFAULT 'YER' NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS exchange_rate numeric(18,6) DEFAULT '1' NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS base_currency_line_total numeric(18,4) DEFAULT '0' NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS discount_percent numeric(5,2) DEFAULT '0';
--> statement-breakpoint
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS vat_percent numeric(5,2) DEFAULT '15';
--> statement-breakpoint
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS unit_id uuid;
--> statement-breakpoint
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS unit_factor numeric(18,6) DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS base_quantity numeric(18,4) DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS unit_cost numeric(18,4) DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE pos_payments ADD COLUMN IF NOT EXISTS cash_box_id uuid;
--> statement-breakpoint
ALTER TABLE pos_payments ADD COLUMN IF NOT EXISTS method varchar(20) DEFAULT 'cash' NOT NULL;
--> statement-breakpoint
ALTER TABLE pos_payments ADD COLUMN IF NOT EXISTS reference text;
--> statement-breakpoint
ALTER TABLE pos_payments ADD COLUMN IF NOT EXISTS notes text;
--> statement-breakpoint
ALTER TABLE pos_shifts ADD COLUMN IF NOT EXISTS cash_box_id uuid;
--> statement-breakpoint
ALTER TABLE pos_shifts ADD COLUMN IF NOT EXISTS user_id uuid;
--> statement-breakpoint
ALTER TABLE pos_shifts ADD COLUMN IF NOT EXISTS opening_amount numeric(18,4) DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE pos_shifts ADD COLUMN IF NOT EXISTS status varchar(20) DEFAULT 'open' NOT NULL;
--> statement-breakpoint
ALTER TABLE pos_shifts ADD COLUMN IF NOT EXISTS opened_at timestamp with time zone DEFAULT now();
--> statement-breakpoint
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS reference text;
--> statement-breakpoint
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS notes text;
--> statement-breakpoint

-- ─── from 0009_paper_reference.sql (12 statements, squashed verbatim) ───
-- Paper-document reference number (invoice/voucher printed number).
-- Optional, tenant-scoped parent tables only. Idempotent for existing DBs.
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS reference varchar(100);
--> statement-breakpoint
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS reference varchar(100);
--> statement-breakpoint
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS reference varchar(100);
--> statement-breakpoint
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS reference varchar(100);
--> statement-breakpoint
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS reference varchar(100);
--> statement-breakpoint
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS reference varchar(100);
--> statement-breakpoint
ALTER TABLE receipt_vouchers ADD COLUMN IF NOT EXISTS reference varchar(100);
--> statement-breakpoint
ALTER TABLE payment_vouchers ADD COLUMN IF NOT EXISTS reference varchar(100);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoices_reference ON sales_invoices (company_id, reference) WHERE reference IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_reference ON purchase_invoices (company_id, reference) WHERE reference IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_receipt_vouchers_reference ON receipt_vouchers (company_id, reference) WHERE reference IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_payment_vouchers_reference ON payment_vouchers (company_id, reference) WHERE reference IS NOT NULL;
--> statement-breakpoint

-- ─── from 0010_returns_currency.sql (8 statements, squashed verbatim) ───
-- Phase 3 (IAS 21): *_returns carry currency metadata like invoices.
ALTER TABLE sales_returns    ADD COLUMN IF NOT EXISTS currency_code varchar(3) NOT NULL DEFAULT 'YER';
--> statement-breakpoint
ALTER TABLE sales_returns    ADD COLUMN IF NOT EXISTS exchange_rate numeric(18,6) NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE sales_returns    ADD COLUMN IF NOT EXISTS base_currency_amount numeric(18,4) NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS currency_code varchar(3) NOT NULL DEFAULT 'YER';
--> statement-breakpoint
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS exchange_rate numeric(18,6) NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS base_currency_amount numeric(18,4) NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE sales_returns    SET base_currency_amount = total_amount * exchange_rate WHERE base_currency_amount = 0;
--> statement-breakpoint
UPDATE purchase_returns SET base_currency_amount = total_amount * exchange_rate WHERE base_currency_amount = 0;
--> statement-breakpoint

-- ─── from 0011_stock_adjustment_lines.sql (5 statements, squashed verbatim) ───
-- Multi-line stock adjustments (تسوية مخزنية بأكثر من صنف).
-- Header `stock_adjustments` + child `stock_adjustment_lines`. Header
-- `product_id`/`warehouse_id` kept for backward compatibility; when a header
-- has lines, line-level product/warehouse/qty drive stock + posting.
CREATE TABLE IF NOT EXISTS stock_adjustment_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  adjustment_id uuid NOT NULL REFERENCES stock_adjustments(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  warehouse_id uuid,
  system_qty numeric(18,4) NOT NULL DEFAULT '0',
  actual_qty numeric(18,4) NOT NULL DEFAULT '0',
  difference numeric(18,4) NOT NULL DEFAULT '0',
  unit_cost numeric(18,4),
  reason text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_stock_adjustment_lines_adjustment ON stock_adjustment_lines(adjustment_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_stock_adjustment_lines_company ON stock_adjustment_lines(company_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_stock_adjustment_lines_product ON stock_adjustment_lines(product_id);
--> statement-breakpoint
-- Allow multi-line adjustments to omit a header-level product.
ALTER TABLE stock_adjustments ALTER COLUMN product_id DROP NOT NULL;
--> statement-breakpoint

-- ─── from 0012_idempotency_keys.sql (6 statements, squashed verbatim) ───
-- Idempotency keys for financial write paths (P0-9).
-- Adds `idempotency_key` + UNIQUE(company_id, idempotency_key) so AI tools
-- can safely retry a write without duplicating invoices/vouchers.
-- The key is ctx.idempotencyKey = buildIdempotencyKey(toolName, args),
-- computed in toolExecutor.ts and forwarded through the write tool → module
-- API → INSERT ... ON CONFLICT (idempotency_key) DO NOTHING.

-- sales_invoices
ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS idempotency_key varchar(200);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_invoices_idempotency_key
  ON sales_invoices (company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
--> statement-breakpoint
-- receipt_vouchers
ALTER TABLE receipt_vouchers
  ADD COLUMN IF NOT EXISTS idempotency_key varchar(200);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_receipt_vouchers_idempotency_key
  ON receipt_vouchers (company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
--> statement-breakpoint
-- payment_vouchers
ALTER TABLE payment_vouchers
  ADD COLUMN IF NOT EXISTS idempotency_key varchar(200);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_vouchers_idempotency_key
  ON payment_vouchers (company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
--> statement-breakpoint

-- ─── from 0013_purchase_invoice_idempotency.sql (2 statements, squashed verbatim) ───
-- Phase-1: idempotency key for purchase invoices (parity with 0012 sales side).
-- `idempotency_key` + partial UNIQUE(company_id, idempotency_key) so AI tools
-- can safely retry purchases.create_invoice without duplicating the document.
-- The key is ctx.idempotencyKey = buildIdempotencyKey(toolName, args),
-- computed in toolExecutor.ts and forwarded through the write tool → module
-- API → INSERT ... ON CONFLICT (company_id, idempotency_key) DO NOTHING.

ALTER TABLE purchase_invoices
  ADD COLUMN IF NOT EXISTS idempotency_key varchar(200);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_invoices_idempotency_key
  ON purchase_invoices (company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
--> statement-breakpoint

-- ─── from 0014_ai_usage_log.sql (2 statements, squashed verbatim) ───
-- Phase-3: durable AI usage/cost ledger.
-- One row per provider round-trip (reported or locally estimated tokens),
-- written fire-and-forget by the chat engine (engine/usageLog.ts).
-- Replaces the in-memory-only usageMeter/session counters: per-company
-- token spend must survive restarts and be auditable (the hourly rate
-- limiter is a cap, not a ledger).

CREATE TABLE IF NOT EXISTS ai_usage_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id uuid REFERENCES ai_chat_sessions(id) ON DELETE SET NULL,
  provider_host varchar(200),
  model varchar(120),
  prompt_tokens integer NOT NULL DEFAULT 0,
  completion_tokens integer NOT NULL DEFAULT 0,
  total_tokens integer NOT NULL DEFAULT 0,
  calls integer NOT NULL DEFAULT 1,
  failover_from varchar(200),
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ai_usage_log_company_created
  ON ai_usage_log (company_id, created_at);
--> statement-breakpoint

-- ─── from 0015_ai_batch_queue_v2.sql (10 statements, squashed verbatim) ───
-- Phase-23: AI job-queue restructure — single-batch mandate made durable.
--
-- WHY: the queue was implemented twice (electron/aiHandler.js vs
-- browserBridge.ts) and the copies had drifted: desktop rejected batches
-- over 500 items ("enqueue in chunks") while web accepted them; the claim
-- gate honored {{ref}} dependencies on web (fragile LIKE match) but not on
-- desktop. One shared core (api/_lib/batchQueueCore.js) now owns every
-- statement; this migration adds the columns/tables that core needs:
--
-- 1. 'draft' batch status — the plan→append→commit protocol: a long list is
--    staged into ONE draft batch (ai.plan_batch + repeated ai.append_batch)
--    and executed under ONE approval at ai.commit_batch time. No reactive
--    splitting, no per-chunk approvals, no 500-item ceiling.
-- 2. expected_count — the item total the user asked for, declared at plan
--    time. Commit compares it against what was actually staged so a
--    truncated list can never be approved (or claimed done) silently.
-- 3. request_hash — stable hash of the originating user request. The worker
--    uses it (with the per-item idempotency key) to recognize an exact
--    re-entry of the SAME command in a later session and skip the already
--    executed twin instead of duplicating financial documents.
-- 4. ai_job_item_deps — materialized dependency edges (after_seq AND every
--    {{ref}}/@ref producer). The claim gate and the doomed-cascade read THIS
--    table: one SQL shape on every transport, no args-text pattern matching.
-- 5. Partial index over done items' idempotency keys for twin lookups.

ALTER TABLE ai_job_batches
  ADD COLUMN IF NOT EXISTS expected_count integer;
--> statement-breakpoint
ALTER TABLE ai_job_batches
  ADD COLUMN IF NOT EXISTS request_hash varchar(64);
--> statement-breakpoint
ALTER TABLE ai_job_batches
  ADD COLUMN IF NOT EXISTS sealed_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE ai_job_batches
  DROP CONSTRAINT IF EXISTS ai_job_batches_status_check;
--> statement-breakpoint
ALTER TABLE ai_job_batches
  ADD CONSTRAINT ai_job_batches_status_check
  CHECK (status IN ('draft', 'pending', 'running', 'paused', 'done', 'partial', 'cancelled'));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS ai_job_item_deps (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  batch_id uuid NOT NULL REFERENCES ai_job_batches(id) ON DELETE CASCADE,
  item_seq integer NOT NULL,
  depends_on_seq integer NOT NULL,
  PRIMARY KEY (batch_id, item_seq, depends_on_seq)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ai_job_item_deps_batch
  ON ai_job_item_deps (batch_id, item_seq);
--> statement-breakpoint
-- Backfill edges from the only signal older rows carry (after_seq). Ref-only
-- edges of pre-0015 batches are unrecoverable (they were never persisted) —
-- those batches keep the legacy after_seq checks baked into the core SQL.
INSERT INTO ai_job_item_deps (company_id, batch_id, item_seq, depends_on_seq)
SELECT company_id, batch_id, seq, after_seq
  FROM ai_job_items
 WHERE after_seq IS NOT NULL
ON CONFLICT (batch_id, item_seq, depends_on_seq) DO NOTHING;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ai_job_items_done_key
  ON ai_job_items (company_id, idempotency_key)
  WHERE status = 'done';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ai_job_batches_request_hash
  ON ai_job_batches (company_id, user_id, request_hash)
  WHERE request_hash IS NOT NULL;
--> statement-breakpoint

-- ─── from 0016_ai_batch_post_intent.sql (1 statements, squashed verbatim) ───
-- Phase-24: persisted posting intent for AI batches.
--
-- The no-posting-by-default directive (2026-12-10): posting inside a batch
-- requires the ORIGINATING user text to have explicitly asked for it.
-- The engine stamps that decision on the batch row at creation time so
-- the worker (including after restarts/resumes, possibly in another
-- session) re-derives the same gate from persisted state — never from the
-- model, never from a stale in-memory flag.
--
-- NULL = legacy batch (pre-0016): treated as NOT requested (fail-closed —
-- its posting items refuse at run time; draft items run normally).

ALTER TABLE ai_job_batches
  ADD COLUMN IF NOT EXISTS post_requested boolean;
--> statement-breakpoint

-- ─── from 0017_numbering_year_reset_and_uniques.sql (7 statements, squashed verbatim) ───
-- ===== 0017_numbering_year_reset_and_uniques =====
-- Multi-user hardening for automatic numbering (2026-12-12 audit):
--
-- 1) document_sequences.period_year — the allocator is now year-aware:
--    when `year_reset` is on and the calendar year changes, the bump
--    restarts the cursor at starting_number INSIDE the same atomic UPDATE
--    (one statement, row-locked by the UPDATE itself — two concurrent
--    allocators can never land on the same (year, number) pair).
--    Backfill from updated_at (the last allocation time) so a sequence
--    last used in 2026 still resets correctly when first bumped in 2027.
-- 2) document_sequences.version — optimistic concurrency for the sequence
--    CONFIG row itself: two admins editing prefixes/counters concurrently
--    can no longer silently clobber each other (expectedVersion guard).
-- 3) Hard-unique document codes the 0005 pass missed: products.code,
--    employees.employee_number, stock_adjustments.adjustment_number and
--    warehouse_transfers.transfer_number all flow through the same atomic
--    allocator but had no DB-level backstop against manual/duplicate codes.
--    Partial (WHERE ... IS NOT NULL) so nullable legacy rows stay legal.
--    NOTE: unlike 0005 this migration deliberately does NOT delete
--    duplicates — CREATE UNIQUE INDEX fails loudly if duplicates exist,
--    and the operator resolves them by hand. No silent data loss.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS.

ALTER TABLE document_sequences ADD COLUMN IF NOT EXISTS period_year integer;
--> statement-breakpoint
ALTER TABLE document_sequences ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
UPDATE document_sequences
   SET period_year = EXTRACT(YEAR FROM updated_at)::int
 WHERE period_year IS NULL AND year_reset = true AND updated_at IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_products_company_code
  ON products (company_id, code) WHERE code IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_employees_company_number
  ON employees (company_id, employee_number) WHERE employee_number IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_adjustments_company_number
  ON stock_adjustments (company_id, adjustment_number) WHERE adjustment_number IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_warehouse_transfers_company_number
  ON warehouse_transfers (company_id, transfer_number) WHERE transfer_number IS NOT NULL;
--> statement-breakpoint

-- ─── from 0018_soft_delete_documents.sql (40 statements, squashed verbatim) ───
-- ===== 0018_soft_delete_documents =====
-- Soft delete for financial/operational documents: journal transactions
-- (القيود), receipt + payment vouchers (السندات), sales + purchase invoices
-- and their returns (الفواتير والمرتجعات), and work orders (أوامر الإنتاج).
--
-- Rows are NEVER physically removed by the delete flows any more. Instead the
-- document is flagged with deleted_at / deleted_by / deleted_reason (the
-- reason is mandatory — enforced here by CHECK and in every write path):
--   * default list/report queries filter `deleted_at IS NULL`, so a deleted
--     document disappears from registers and is excluded from every total;
--   * an explicit "show deleted" request returns the rows flagged, and the UI
--     renders them in red with strikethrough (audit/review only — financial
--     aggregates still exclude them because only unposted/draft documents
--     can be soft-deleted; posted documents keep the reversal-only rule);
--   * restore clears the three columns (deleted register across all tables).
--
-- Idempotent: ADD COLUMN IF NOT EXISTS / pg_constraint-guarded CHECKs /
-- CREATE INDEX IF NOT EXISTS. No data is rewritten.

-- ── transactions (القيود اليومية) ──────────────────────────────────────────
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS deleted_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS deleted_by uuid;
--> statement-breakpoint
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS deleted_reason text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transactions_deleted_reason_chk') THEN
    ALTER TABLE transactions ADD CONSTRAINT transactions_deleted_reason_chk
      CHECK (deleted_at IS NULL OR (deleted_reason IS NOT NULL AND btrim(deleted_reason) <> ''));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_transactions_deleted ON transactions (company_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
-- ── receipt_vouchers (سندات القبض) ─────────────────────────────────────────
ALTER TABLE receipt_vouchers ADD COLUMN IF NOT EXISTS deleted_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE receipt_vouchers ADD COLUMN IF NOT EXISTS deleted_by uuid;
--> statement-breakpoint
ALTER TABLE receipt_vouchers ADD COLUMN IF NOT EXISTS deleted_reason text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'receipt_vouchers_deleted_reason_chk') THEN
    ALTER TABLE receipt_vouchers ADD CONSTRAINT receipt_vouchers_deleted_reason_chk
      CHECK (deleted_at IS NULL OR (deleted_reason IS NOT NULL AND btrim(deleted_reason) <> ''));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_receipt_vouchers_deleted ON receipt_vouchers (company_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
-- ── payment_vouchers (سندات الصرف) ─────────────────────────────────────────
ALTER TABLE payment_vouchers ADD COLUMN IF NOT EXISTS deleted_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE payment_vouchers ADD COLUMN IF NOT EXISTS deleted_by uuid;
--> statement-breakpoint
ALTER TABLE payment_vouchers ADD COLUMN IF NOT EXISTS deleted_reason text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_vouchers_deleted_reason_chk') THEN
    ALTER TABLE payment_vouchers ADD CONSTRAINT payment_vouchers_deleted_reason_chk
      CHECK (deleted_at IS NULL OR (deleted_reason IS NOT NULL AND btrim(deleted_reason) <> ''));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_payment_vouchers_deleted ON payment_vouchers (company_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
-- ── sales_invoices (فواتير المبيعات) ───────────────────────────────────────
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS deleted_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS deleted_by uuid;
--> statement-breakpoint
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS deleted_reason text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sales_invoices_deleted_reason_chk') THEN
    ALTER TABLE sales_invoices ADD CONSTRAINT sales_invoices_deleted_reason_chk
      CHECK (deleted_at IS NULL OR (deleted_reason IS NOT NULL AND btrim(deleted_reason) <> ''));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoices_deleted ON sales_invoices (company_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
-- ── purchase_invoices (فواتير المشتريات) ───────────────────────────────────
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS deleted_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS deleted_by uuid;
--> statement-breakpoint
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS deleted_reason text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'purchase_invoices_deleted_reason_chk') THEN
    ALTER TABLE purchase_invoices ADD CONSTRAINT purchase_invoices_deleted_reason_chk
      CHECK (deleted_at IS NULL OR (deleted_reason IS NOT NULL AND btrim(deleted_reason) <> ''));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_deleted ON purchase_invoices (company_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
-- ── sales_returns (مرتجعات المبيعات) ───────────────────────────────────────
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS deleted_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS deleted_by uuid;
--> statement-breakpoint
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS deleted_reason text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sales_returns_deleted_reason_chk') THEN
    ALTER TABLE sales_returns ADD CONSTRAINT sales_returns_deleted_reason_chk
      CHECK (deleted_at IS NULL OR (deleted_reason IS NOT NULL AND btrim(deleted_reason) <> ''));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_returns_deleted ON sales_returns (company_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
-- ── purchase_returns (مرتجعات المشتريات) ───────────────────────────────────
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS deleted_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS deleted_by uuid;
--> statement-breakpoint
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS deleted_reason text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'purchase_returns_deleted_reason_chk') THEN
    ALTER TABLE purchase_returns ADD CONSTRAINT purchase_returns_deleted_reason_chk
      CHECK (deleted_at IS NULL OR (deleted_reason IS NOT NULL AND btrim(deleted_reason) <> ''));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_returns_deleted ON purchase_returns (company_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
-- ── work_orders (أوامر الإنتاج) ────────────────────────────────────────────
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS deleted_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS deleted_by uuid;
--> statement-breakpoint
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS deleted_reason text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'work_orders_deleted_reason_chk') THEN
    ALTER TABLE work_orders ADD CONSTRAINT work_orders_deleted_reason_chk
      CHECK (deleted_at IS NULL OR (deleted_reason IS NOT NULL AND btrim(deleted_reason) <> ''));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_work_orders_deleted ON work_orders (company_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint

-- ─── from 0019_analytics_views.sql (131 statements, squashed verbatim) ───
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
CREATE INDEX IF NOT EXISTS idx_sales_invoices_company_date ON sales_invoices (company_id, date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoices_company_customer_date ON sales_invoices (company_id, customer_id, date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoices_company_status_date ON sales_invoices (company_id, status, date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_company_date ON purchase_invoices (company_id, date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_company_supplier_date ON purchase_invoices (company_id, supplier_id, date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_company_status_date ON purchase_invoices (company_id, status, date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoice_lines_invoice ON sales_invoice_lines (invoice_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_invoice_lines_product ON sales_invoice_lines (product_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoice_lines_invoice ON purchase_invoice_lines (invoice_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_invoice_lines_product ON purchase_invoice_lines (product_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sales_return_lines_return ON sales_return_lines (return_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_return_lines_return ON purchase_return_lines (return_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_quotation_lines_quotation ON quotation_lines (quotation_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_purchase_order_lines_order ON purchase_order_lines (order_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_transactions_company_date ON transactions (company_id, date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_transactions_company_reference ON transactions (company_id, reference);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_journal_entries_transaction ON journal_entries (transaction_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_journal_entries_account_company ON journal_entries (account_id, company_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_stock_movements_company_product_date ON stock_movements (company_id, product_id, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_stock_movements_company_warehouse_date ON stock_movements (company_id, warehouse_id, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_receipt_vouchers_company_customer_date ON receipt_vouchers (company_id, customer_id, date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_payment_vouchers_company_supplier_date ON payment_vouchers (company_id, supplier_id, date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_accounts_company_parent ON accounts (company_id, parent_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_payroll_lines_run ON payroll_lines (payroll_run_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_payroll_lines_employee ON payroll_lines (employee_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_attendance_employee_date ON attendance (employee_id, date);
--> statement-breakpoint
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
  WHERE je.company_id = i.company_id AND t.reference IN (i.invoice_number, i.invoice_number || '-COGS')) jt ON true;
--> statement-breakpoint
COMMENT ON VIEW v_sales_invoices_full IS 'فواتير المبيعات كاملة ببيانات العميل والصندوق وحالة الدفع والاستحقاق ومجاميع القيد المرتبط (الربط بالقيد نصي عبر reference=رقم الفاتورة). تشمل المحذوف/الملغي موسومة is_deleted/is_cancelled.';
--> statement-breakpoint
COMMENT ON COLUMN v_sales_invoices_full.outstanding_amount IS 'المستحق بعملة الفاتورة = الإجمالي - المدفوع.';
--> statement-breakpoint
COMMENT ON COLUMN v_sales_invoices_full.base_outstanding_amount IS 'المستحق بالعملة الأساسية (COALESCE NULLIF base).';
--> statement-breakpoint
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
LEFT JOIN users u ON u.id = i.created_by;
--> statement-breakpoint
COMMENT ON VIEW v_sales_invoice_lines_full IS 'بنود فواتير المبيعات بسطر كامل: المنتج والتصنيف والوحدة وربحية السطر من لقطة التكلفة unit_cost (احتياطي: سعر تكلفة المنتج الحالي) وخصم الرأس الموزع تناسبياً (تحليلي).';
--> statement-breakpoint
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
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count FROM sales_return_lines WHERE return_id = r.id) lc ON true;
--> statement-breakpoint
COMMENT ON VIEW v_sales_returns_full IS 'مردودات المبيعات مع الفاتورة الأصلية وبيانات العميل وأعلام الحذف/الإلغاء/الترحيل.';
--> statement-breakpoint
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
LEFT JOIN units un ON un.id = l.unit_id;
--> statement-breakpoint
COMMENT ON VIEW v_sales_return_lines_full IS 'بنود مردودات المبيعات مع المنتج والفاتورة الأصلية؛ estimated_gross تقديري بسعر تكلفة المنتج الحالي (لا لقطة تكلفة في هذا الجدول).';
--> statement-breakpoint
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
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count FROM quotation_lines WHERE quotation_id = q.id) lc ON true;
--> statement-breakpoint
COMMENT ON VIEW v_quotations_full IS 'عروض الأسعار مع العميل وأيام الصلاحية المتبقية وعلم الانتهاء.';
--> statement-breakpoint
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
LEFT JOIN units un ON un.id = l.unit_id;
--> statement-breakpoint
COMMENT ON VIEW v_quotation_lines_full IS 'بنود عروض الأسعار مع المنتج ونسبة خصم السطر.';
--> statement-breakpoint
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
  WHERE je.company_id = i.company_id AND t.reference IN (i.invoice_number, i.invoice_number || '-COGS')) jt ON true;
--> statement-breakpoint
COMMENT ON VIEW v_purchase_invoices_full IS 'فواتير المشتريات كاملة ببيانات المورد وأمر الشراء المرتبط وحالة الدفع والاستحقاق ومجاميع القيد (ربط نصي عبر reference).';
--> statement-breakpoint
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
LEFT JOIN users u ON u.id = i.created_by;
--> statement-breakpoint
COMMENT ON VIEW v_purchase_invoice_lines_full IS 'بنود فواتير المشتريات؛ product_id قد يكون NULL لبنود المصروفات الحرة (عندها description هو البند). price_variance_vs_product_cost = سعر الشراء - تكلفة المنتج الحالية.';
--> statement-breakpoint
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
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count FROM purchase_return_lines WHERE return_id = r.id) lc ON true;
--> statement-breakpoint
COMMENT ON VIEW v_purchase_returns_full IS 'مردودات المشتريات مع الفاتورة الأصلية وبيانات المورد وأعلام الحذف/الإلغاء/الترحيل.';
--> statement-breakpoint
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
LEFT JOIN units un ON un.id = l.unit_id;
--> statement-breakpoint
COMMENT ON VIEW v_purchase_return_lines_full IS 'بنود مردودات المشتريات مع المنتج والفاتورة الأصلية.';
--> statement-breakpoint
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
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(quantity),0) AS ordered_qty, COALESCE(SUM(received_quantity),0) AS received_qty FROM purchase_order_lines WHERE order_id = o.id) lc ON true;
--> statement-breakpoint
COMMENT ON VIEW v_purchase_orders_full IS 'أوامر الشراء مع المورد ونسبة الاستلام والكمية المتبقية وتجاوز تاريخ التوقع.';
--> statement-breakpoint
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
LEFT JOIN units un ON un.id = l.unit_id;
--> statement-breakpoint
COMMENT ON VIEW v_purchase_order_lines_full IS 'بنود أوامر الشراء مع الكمية المستلمة والمتبقية ونسبة الاستلام لكل سطر.';
--> statement-breakpoint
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
  FROM receipt_vouchers WHERE customer_id = c.id AND company_id = c.company_id AND status = 'posted' AND deleted_at IS NULL) rv ON true;
--> statement-breakpoint
COMMENT ON VIEW v_customers_full IS 'العملاء مع الرصيد المخزن وإجماليات مرجّعة (فواتير/مردودات/سندات مرحّلة فقط) والمستحق الآجل المفتوح ونسبة استغلال الحد الائتماني. stored_balance قد يختلف عن المحسوب لأنه يُدار تشغيلياً.';
--> statement-breakpoint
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
  FROM payment_vouchers WHERE supplier_id = s.id AND company_id = s.company_id AND status = 'posted' AND deleted_at IS NULL) pv ON true;
--> statement-breakpoint
COMMENT ON VIEW v_suppliers_full IS 'الموردون مع الرصيد المخزن وإجماليات مرجّعة (فواتير/مردودات/سندات مرحّلة فقط) والمستحق الآجل المفتوح.';
--> statement-breakpoint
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
LEFT JOIN product_categories r ON r.id = cat.root_id;
--> statement-breakpoint
COMMENT ON VIEW v_product_categories_full IS 'تصنيفات المنتجات شجرياً مع العمق والجذر وعدد منتجات كل تصنيف (الرئيسي).';
--> statement-breakpoint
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
LEFT JOIN LATERAL (SELECT string_agg(pc2.name, '، ') AS all_category_names FROM product_product_categories ppc JOIN product_categories pc2 ON pc2.id = ppc.category_id WHERE ppc.product_id = p.id) cats ON true;
--> statement-breakpoint
COMMENT ON VIEW v_products_full IS 'الأصناف مع التصنيف الرئيسي وكل التصنيفات المرتبطة ونوع الصنف وإجمالي المخزون الحالي وقيمته وأعلام انخفاض المخزون.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_stock_by_warehouse AS
SELECT s.id, s.company_id, s.product_id, p.code AS product_code, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  s.warehouse_id, w.name AS warehouse_name, w.code AS warehouse_code, w.branch_id, b.name AS branch_name,
  s.quantity, s.min_stock_alert, p.cost_price, (s.quantity * p.cost_price) AS stock_value_at_cost,
  CASE WHEN s.min_stock_alert IS NOT NULL AND s.quantity <= s.min_stock_alert THEN true ELSE false END AS is_below_alert,
  s.updated_at
FROM stock s
LEFT JOIN products p ON p.id = s.product_id
LEFT JOIN warehouses w ON w.id = s.warehouse_id
LEFT JOIN branches b ON b.id = w.branch_id;
--> statement-breakpoint
COMMENT ON VIEW v_stock_by_warehouse IS 'المخزون الحالي لكل صنف/مستودع مع الفرع وقيمة التكلفة وعلم تنبيه الحد الأدنى.';
--> statement-breakpoint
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
LEFT JOIN suppliers s ON s.id = pi.supplier_id;
--> statement-breakpoint
COMMENT ON VIEW v_stock_movements_full IS 'حركات المخزون مع الصنف والمستودع/الفرع والجهة الطرفية المستنتجة بمطابقة رقم الفاتورة في reference (مطابقة نصية كما في الأدوات الحالية). signed_quantity: دخول موجب وخروج سالب.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_inventory_layers_full AS
SELECT il.id, il.company_id, il.product_id, p.code AS product_code, p.name_ar AS product_name_ar,
  il.warehouse_id, w.name AS warehouse_name, il.qty_remaining, il.unit_cost,
  (il.qty_remaining * il.unit_cost) AS remaining_value, il.received_date, il.source_ref, il.created_at
FROM inventory_layers il
LEFT JOIN products p ON p.id = il.product_id
LEFT JOIN warehouses w ON w.id = il.warehouse_id;
--> statement-breakpoint
COMMENT ON VIEW v_inventory_layers_full IS 'طبقات تكلفة FIFO المتبقية لكل استلام مع قيمتها.';
--> statement-breakpoint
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
LEFT JOIN users au ON au.id = sa.approved_by;
--> statement-breakpoint
COMMENT ON VIEW v_stock_adjustments_full IS 'تسويات المخزون على مستوى الرأس مع قيمة الفرق ومعلومات الاعتماد والترحيل.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_stock_adjustment_lines_full AS
SELECT l.id, l.company_id, l.adjustment_id, sa.adjustment_number, sa.date AS doc_date, sa.status AS adjustment_status,
  l.product_id, p.code AS product_code, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  l.warehouse_id, w.name AS warehouse_name, l.system_qty, l.actual_qty, l.difference, l.unit_cost,
  CASE WHEN l.unit_cost IS NOT NULL THEN (l.difference * l.unit_cost) ELSE NULL END AS difference_value, l.reason
FROM stock_adjustment_lines l
JOIN stock_adjustments sa ON sa.id = l.adjustment_id
LEFT JOIN products p ON p.id = l.product_id
LEFT JOIN warehouses w ON w.id = l.warehouse_id;
--> statement-breakpoint
COMMENT ON VIEW v_stock_adjustment_lines_full IS 'بنود التسويات المخزنية متعددة الأصناف مع قيمة فرق كل سطر.';
--> statement-breakpoint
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
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(quantity),0) AS total_qty FROM warehouse_transfer_lines WHERE transfer_id = t.id) lc ON true;
--> statement-breakpoint
COMMENT ON VIEW v_warehouse_transfers_full IS 'تحويلات المخازن بين مستودعين مع عدد البنود والكميات.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_warehouse_transfer_lines_full AS
SELECT l.id, t.company_id, l.transfer_id, t.transfer_number, t.date AS doc_date, t.status AS transfer_status,
  t.from_warehouse_id, fw.name AS from_warehouse_name, t.to_warehouse_id, tw.name AS to_warehouse_name,
  l.product_id, p.code AS product_code, p.name_ar AS product_name_ar, p.name_en AS product_name_en, l.quantity
FROM warehouse_transfer_lines l
JOIN warehouse_transfers t ON t.id = l.transfer_id
LEFT JOIN warehouses fw ON fw.id = t.from_warehouse_id
LEFT JOIN warehouses tw ON tw.id = t.to_warehouse_id
LEFT JOIN products p ON p.id = l.product_id;
--> statement-breakpoint
COMMENT ON VIEW v_warehouse_transfer_lines_full IS 'بنود تحويلات المخازن مع الصنف والمستودعين.';
--> statement-breakpoint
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
LEFT JOIN accounts ra ON ra.id = acc.root_id;
--> statement-breakpoint
COMMENT ON VIEW v_accounts_full IS 'شجرة الحسابات مع الحساب الأب والعمق والجذر؛ stored_balance رصيد لحظي مخزن لا يصلح كحركة فترة (للفترة استخدم التجميعات الشهرية في 0020).';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_transactions_full AS
SELECT t.id, t.company_id, t.date AS doc_datetime, t.date::date AS doc_date, t.reference, t.description,
  t.total_amount, t.status, (t.status = 'cancelled') AS is_cancelled, (t.status = 'draft') AS is_draft, (t.status = 'posted') AS is_posted,
  (t.deleted_at IS NOT NULL) AS is_deleted, t.deleted_at, t.deleted_by, t.deleted_reason,
  u.full_name AS created_by_name, t.created_by, t.updated_by, t.created_at, t.updated_at,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.total_debit,0) AS total_debit, COALESCE(lc.total_credit,0) AS total_credit
FROM transactions t
LEFT JOIN users u ON u.id = t.created_by
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(debit),0) AS total_debit, COALESCE(SUM(credit),0) AS total_credit FROM journal_entries WHERE transaction_id = t.id) lc ON true;
--> statement-breakpoint
COMMENT ON VIEW v_transactions_full IS 'القيود المحاسبية (الترويسة) مع المنشئ ومجاميع المدين/الدائن وأعلام الحالة والحذف.';
--> statement-breakpoint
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
LEFT JOIN users u ON u.id = t.created_by;
--> statement-breakpoint
COMMENT ON VIEW v_journal_entries_full IS 'أسطر القيود كاملة: قيد التاريخ/المرجع/الحالة وحساب الكود والاسم والنوع والأب، signed_amount = مدين - دائن.';
--> statement-breakpoint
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
LEFT JOIN users u ON u.id = r.created_by;
--> statement-breakpoint
COMMENT ON VIEW v_receipts_full IS 'سندات القبض مع العميل والفاتورة المسددة والصندوق وحسابه الدفتري والمبلغ غير المطبق.';
--> statement-breakpoint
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
LEFT JOIN users u ON u.id = p.created_by;
--> statement-breakpoint
COMMENT ON VIEW v_payments_full IS 'سندات الصرف مع المورد والفاتورة المسددة وحساب المصروف والصندوق وحسابه الدفتري.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_cash_boxes_full AS
SELECT cb.id, cb.company_id, cb.name, cb.code, cb.account_id, a.code AS account_code, a.name_ar AS account_name_ar,
  cb.branch_id, b.name AS branch_name, cb.responsible_user_id, u.full_name AS responsible_user_name,
  cb.is_active, cb.current_balance AS stored_balance, cb.created_at, cb.updated_at
FROM cash_boxes cb
LEFT JOIN accounts a ON a.id = cb.account_id
LEFT JOIN branches b ON b.id = cb.branch_id
LEFT JOIN users u ON u.id = cb.responsible_user_id;
--> statement-breakpoint
COMMENT ON VIEW v_cash_boxes_full IS 'الصناديق مع حسابها الدفتري وفرعها ومسؤولها؛ stored_balance يُدار يدوياً من الإعدادات ولا يتحدث تلقائياً مع السندات (تدقيق المرحلة 0 §4).';
--> statement-breakpoint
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
WHERE pp.method = 'cash' AND pp.cash_box_id IS NOT NULL;
--> statement-breakpoint
COMMENT ON VIEW v_cash_box_movements IS 'تدفقات الصناديق المرحّلة فقط: سندات قبض (+)/صرف (-) مرحّلة غير محذوفة + دفعات POS النقدية. signed_amount_base بإشارة الحركة. لا يشمل تحديث الرصيد المخزن اليدوي.';
--> statement-breakpoint
-- ═══ HR ══════════════════════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_departments_full AS
SELECT d.id, d.company_id, d.name, d.manager_id, e.full_name AS manager_name, d.created_at,
  (SELECT COUNT(*)::int FROM employees emp WHERE emp.department_id = d.id AND emp.company_id = d.company_id) AS employee_count
FROM departments d
LEFT JOIN employees e ON e.id = d.manager_id;
--> statement-breakpoint
COMMENT ON VIEW v_departments_full IS 'الإدارات مع المدير وعدد الموظفين.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_employees_full AS
SELECT e.id, e.company_id, e.employee_number, e.full_name, e.phone, e.email, e.address,
  e.department_id, d.name AS department_name, e.position, e.grade,
  e.hire_date, e.termination_date, e.base_salary, e.opening_balance, e.opening_balance_posted, e.opening_date, e.is_active,
  CASE WHEN e.termination_date IS NOT NULL THEN 'terminated' WHEN e.is_active THEN 'active' ELSE 'inactive' END AS employment_state,
  ROUND((COALESCE(e.termination_date, CURRENT_DATE) - e.hire_date) / 365.0, 2) AS service_years,
  u.full_name AS created_by_name, e.created_by, e.created_at, e.updated_at
FROM employees e
LEFT JOIN departments d ON d.id = e.department_id AND d.company_id = e.company_id
LEFT JOIN users u ON u.id = e.created_by;
--> statement-breakpoint
COMMENT ON VIEW v_employees_full IS 'الموظفون مع القسم وحالة التوظيف وسنوات الخدمة المحسوبة. لا يعرض الرقم الوطني/الوطني أو المرفقات (بيانات حساسة).';
--> statement-breakpoint
COMMENT ON COLUMN v_employees_full.service_years IS '(COALESCE(termination_date, اليوم) - hire_date)/365.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_attendance_full AS
SELECT a.id, a.company_id, a.employee_id, e.employee_number, e.full_name AS employee_name, e.department_id, d.name AS department_name,
  a.date AS doc_date, a.check_in, a.check_out,
  CASE WHEN a.check_in IS NOT NULL AND a.check_out IS NOT NULL AND a.check_out > a.check_in
       THEN ROUND((EXTRACT(EPOCH FROM (a.check_out - a.check_in)) / 3600.0)::numeric, 2) ELSE NULL END AS worked_hours,
  COALESCE(a.overtime_hours,0) AS overtime_hours, a.status, a.notes
FROM attendance a
LEFT JOIN employees e ON e.id = a.employee_id
LEFT JOIN departments d ON d.id = e.department_id;
--> statement-breakpoint
COMMENT ON VIEW v_attendance_full IS 'الحضور اليومي مع القسم وساعات العمل المحسوبة من الدخول/الخروج.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_leaves_full AS
SELECT l.id, l.company_id, l.employee_id, e.employee_number, e.full_name AS employee_name, e.department_id, d.name AS department_name,
  l.type, l.start_date, l.end_date, l.days, l.status, (l.status = 'cancelled') AS is_cancelled, l.reason,
  l.approved_by, u.full_name AS approved_by_name, l.approved_at, l.created_at
FROM leaves l
LEFT JOIN employees e ON e.id = l.employee_id
LEFT JOIN departments d ON d.id = e.department_id
LEFT JOIN users u ON u.id = l.approved_by;
--> statement-breakpoint
COMMENT ON VIEW v_leaves_full IS 'إجازات الموظفين مع القسم والمعتمِد.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_payroll_runs_full AS
SELECT pr.id, pr.company_id, pr.run_number, pr.month, pr.year, pr.total_amount, pr.status,
  (pr.status = 'draft') AS is_draft, (pr.status = 'posted') AS is_posted, (pr.status = 'cancelled') AS is_cancelled,
  pr.notes, pr.created_by, u.full_name AS created_by_name, pr.created_at,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.net_total,0) AS computed_net_total
FROM payroll_runs pr
LEFT JOIN users u ON u.id = pr.created_by
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(net_salary),0) AS net_total FROM payroll_lines WHERE payroll_run_id = pr.id) lc ON true;
--> statement-breakpoint
COMMENT ON VIEW v_payroll_runs_full IS 'مسيرات الرواتب الشهرية مع عدد بنودها وصافيها المحسوب من البنود.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_payroll_lines_full AS
SELECT pl.id, pl.payroll_run_id, pr.company_id, pr.run_number, pr.month, pr.year, pr.status AS run_status,
  pl.employee_id, e.employee_number, e.full_name AS employee_name, e.department_id, d.name AS department_name,
  pl.base_salary, COALESCE(pl.allowances,0) AS allowances, COALESCE(pl.deductions,0) AS deductions,
  COALESCE(pl.overtime,0) AS overtime, pl.net_salary, pl.created_at
FROM payroll_lines pl
JOIN payroll_runs pr ON pr.id = pl.payroll_run_id
LEFT JOIN employees e ON e.id = pl.employee_id
LEFT JOIN departments d ON d.id = e.department_id;
--> statement-breakpoint
COMMENT ON VIEW v_payroll_lines_full IS 'بنود الرواتب لكل موظف مع القسم ومكونات الراتب. صلاحية الوصول: hr.view.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_end_of_service_full AS
SELECT eos.id, eos.company_id, eos.employee_id, e.employee_number, e.full_name AS employee_name, e.department_id, d.name AS department_name,
  eos.termination_date, eos.service_years, eos.last_salary, eos.eos_amount, eos.reason, eos.status,
  (eos.status = 'paid') AS is_posted, eos.cash_box_id, cb.name AS cash_box_name, eos.paid_at, eos.notes, eos.created_at
FROM end_of_service eos
LEFT JOIN employees e ON e.id = eos.employee_id
LEFT JOIN departments d ON d.id = e.department_id
LEFT JOIN cash_boxes cb ON cb.id = eos.cash_box_id;
--> statement-breakpoint
COMMENT ON VIEW v_end_of_service_full IS 'مكافآت نهاية الخدمة مع الموظف والقسم وصندوق الصرف.';
--> statement-breakpoint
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
  FROM pos_payments WHERE shift_id = s.id AND company_id = s.company_id) p ON true;
--> statement-breakpoint
COMMENT ON VIEW v_pos_shifts_full IS 'ورديات الكاشير مع الصندوق والكاشير ومجاميع دفعات الوردية نقداً وآجلاً.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_pos_payments_full AS
SELECT pp.id, pp.company_id, pp.shift_id, pp.invoice_id, i.invoice_number, i.customer_id, c.name AS customer_name,
  i.date AS doc_date, pp.method, pp.amount, pp.cash_box_id, cb.name AS cash_box_name, pp.reference, pp.notes,
  (pp.method = 'cash') AS is_cash, u.full_name AS created_by_name, pp.created_by, pp.created_at
FROM pos_payments pp
LEFT JOIN sales_invoices i ON i.id = pp.invoice_id
LEFT JOIN customers c ON c.id = i.customer_id
LEFT JOIN cash_boxes cb ON cb.id = pp.cash_box_id AND cb.company_id = pp.company_id
LEFT JOIN users u ON u.id = pp.created_by;
--> statement-breakpoint
COMMENT ON VIEW v_pos_payments_full IS 'دفعات فواتير نقطة البيع مع الوردية والفاتورة والعميل وطريقة الدفع.';
--> statement-breakpoint
-- ═══ MANUFACTURING ═══════════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_boms_full AS
SELECT b.id, b.company_id, b.product_id, p.code AS product_code, p.name_ar AS product_name_ar, p.name_en AS product_name_en,
  b.version, b.is_active, b.output_quantity, b.total_cost, b.notes, b.created_at, b.updated_at,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.material_cost_total,0) AS computed_cost_total
FROM boms b
LEFT JOIN products p ON p.id = b.product_id
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(total_cost),0) AS material_cost_total FROM bom_lines WHERE bom_id = b.id) lc ON true;
--> statement-breakpoint
COMMENT ON VIEW v_boms_full IS 'قوائم المواد BOM للمنتج النهائي مع تكلفتها المخزنة والمحسوبة من البنود.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_bom_lines_full AS
SELECT l.id, l.bom_id, b.company_id, b.product_id AS finished_product_id, fp.name_ar AS finished_product_name_ar,
  b.version AS bom_version, l.material_id, m.code AS material_code, m.name_ar AS material_name_ar, m.name_en AS material_name_en,
  l.quantity, l.unit_cost, l.total_cost, l.updated_at
FROM bom_lines l
JOIN boms b ON b.id = l.bom_id
LEFT JOIN products fp ON fp.id = b.product_id
LEFT JOIN products m ON m.id = l.material_id;
--> statement-breakpoint
COMMENT ON VIEW v_bom_lines_full IS 'بنود قوائم المواد: المادة الخام وكميتها وتكلفة الوحدة والإجمالي.';
--> statement-breakpoint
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
LEFT JOIN users u ON u.id = wo.created_by;
--> statement-breakpoint
COMMENT ON VIEW v_work_orders_full IS 'أوامر التشغيل مع المنتج وقائمة المواد والمشرف ونسبة الإنجاز والتكلفة.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_work_order_consumptions_full AS
SELECT c.id, wo.company_id, c.work_order_id, wo.order_number, c.material_id, m.code AS material_code, m.name_ar AS material_name_ar,
  c.planned_quantity, c.actual_quantity, (c.actual_quantity - c.planned_quantity) AS quantity_variance,
  c.unit_cost, c.actual_unit_cost, c.updated_at
FROM work_order_consumptions c
JOIN work_orders wo ON wo.id = c.work_order_id
LEFT JOIN products m ON m.id = c.material_id;
--> statement-breakpoint
COMMENT ON VIEW v_work_order_consumptions_full IS 'استهلاكات أوامر التشغيل: المخطط مقابل الفعلي وفرق الكمية وتكلفة الوحدة.';
--> statement-breakpoint
-- ═══ CRM / SETTINGS / TAX ════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_leads_full AS
SELECT l.id, l.company_id, l.name, l.phone, l.email, l.company, l.source, l.status, l.rating, l.estimated_value,
  l.assigned_to, u.full_name AS assigned_to_name, l.notes, l.last_contacted_at, l.created_at, l.updated_at,
  (l.status = 'converted') AS is_converted, (l.status = 'lost') AS is_lost
FROM leads l
LEFT JOIN users u ON u.id = l.assigned_to;
--> statement-breakpoint
COMMENT ON VIEW v_leads_full IS 'العملاء المحتملون مع المصدر والحالة والتقييم والمسؤول.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_opportunities_full AS
SELECT o.id, o.company_id, o.lead_id, o.customer_id, c.name AS customer_name, o.name, o.value, o.stage,
  COALESCE(o.probability,50) AS probability, o.expected_close_date, o.close_date,
  (o.stage = 'won') AS is_won, (o.stage = 'lost') AS is_lost, (o.stage IN ('won','lost')) AS is_closed,
  CASE WHEN o.expected_close_date IS NOT NULL THEN o.expected_close_date - CURRENT_DATE ELSE NULL END AS days_to_close,
  o.assigned_to, u.full_name AS assigned_to_name, o.created_at, o.updated_at
FROM opportunities o
LEFT JOIN customers c ON c.id = o.customer_id
LEFT JOIN users u ON u.id = o.assigned_to;
--> statement-breakpoint
COMMENT ON VIEW v_opportunities_full IS 'الفرص التجارية مع العميل والقيمة والمرحلة والاحتمالية وأيام الإغلاق المتوقعة.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_tasks_full AS
SELECT t.id, t.company_id, t.title, t.description, t.due_date, t.priority, t.status,
  (t.status = 'done') AS is_done, (t.status <> 'done' AND t.due_date < CURRENT_DATE) AS is_overdue,
  t.opportunity_id, t.lead_id, t.customer_id, c.name AS customer_name,
  t.assigned_to, u.full_name AS assigned_to_name, t.created_at, t.updated_at
FROM tasks t
LEFT JOIN customers c ON c.id = t.customer_id
LEFT JOIN users u ON u.id = t.assigned_to;
--> statement-breakpoint
COMMENT ON VIEW v_tasks_full IS 'مهام CRM مع العميل والمسؤول وعلم التأخير.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_activities_full AS
SELECT a.id, a.company_id, a.type, a.subject, a.description, a.activity_date, a.duration_minutes,
  a.lead_id, a.opportunity_id, a.customer_id, c.name AS customer_name,
  a.assigned_to, u.full_name AS assigned_to_name, a.created_at
FROM activities a
LEFT JOIN customers c ON c.id = a.customer_id
LEFT JOIN users u ON u.id = a.assigned_to;
--> statement-breakpoint
COMMENT ON VIEW v_activities_full IS 'أنشطة CRM (مكالمات/اجتماعات/ملاحظات) مع العميل والمسؤول.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_units_full AS
SELECT un.id, un.company_id, un.name_ar, un.name_en, un.code, un.conversion_factor, un.base_unit_id,
  bu.name_ar AS base_unit_name_ar, un.is_active, un.created_at
FROM units un
LEFT JOIN units bu ON bu.id = un.base_unit_id;
--> statement-breakpoint
COMMENT ON VIEW v_units_full IS 'كتالوج وحدات القياس مع الوحدة الأساسية المرتبطة.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_product_types_full AS
SELECT pt.id, pt.company_id, pt.name_ar, pt.name_en, pt.code, pt.usage,
  pt.appears_in_sales, pt.appears_in_purchases, pt.appears_in_inventory, pt.appears_in_manufacturing,
  pt.has_stock_tracking, pt.has_bom, pt.is_active, pt.created_at, pt.updated_at,
  sa.code AS default_sales_account_code, ca.code AS default_cogs_account_code, ia.code AS default_inventory_account_code
FROM product_types pt
LEFT JOIN accounts sa ON sa.id = pt.default_sales_account_id
LEFT JOIN accounts ca ON ca.id = pt.default_cogs_account_id
LEFT JOIN accounts ia ON ia.id = pt.default_inventory_account_id;
--> statement-breakpoint
COMMENT ON VIEW v_product_types_full IS 'أنواع المنتجات مع ظهورها في الوحدات وحساباتها الافتراضية (مبيعات/تكلفة/مخزون).';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_branches_full AS
SELECT b.id, b.company_id, b.name, b.code, b.address, b.city, b.phone, b.is_active, b.created_at, b.updated_at,
  (SELECT COUNT(*)::int FROM warehouses w WHERE w.branch_id = b.id AND w.company_id = b.company_id) AS warehouse_count,
  (SELECT COUNT(*)::int FROM cash_boxes cb WHERE cb.branch_id = b.id AND cb.company_id = b.company_id) AS cash_box_count
FROM branches b;
--> statement-breakpoint
COMMENT ON VIEW v_branches_full IS 'الفروع مع عدد مستودعاتها وصناديقها.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_tax_periods_full AS
SELECT tp.id, tp.company_id, tp.country_code, tp.period_type, tp.start_date, tp.end_date,
  (tp.end_date - tp.start_date) AS period_days, tp.status, tp.filed_at,
  (CURRENT_DATE BETWEEN tp.start_date AND tp.end_date) AS is_current_period,
  tp.created_at, tp.updated_at
FROM tax_periods tp;
--> statement-breakpoint
COMMENT ON VIEW v_tax_periods_full IS 'فترات الضريبة المجزأة (open/closed/filed) مع علم الفترة الحالية — الجدول موجود في الأساس 0000 ويُقرأ تاريخياً بـ SQL خام.';
--> statement-breakpoint

-- ─── from 0020_analytics_aggregates.sql (35 statements, squashed verbatim) ───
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
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_saved_queries_owner_name ON saved_analytics_queries (company_id, owner_user_id, lower(name));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_saved_queries_company_owner ON saved_analytics_queries (company_id, owner_user_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_saved_queries_shared ON saved_analytics_queries (company_id, is_shared) WHERE is_shared;
--> statement-breakpoint
COMMENT ON TABLE saved_analytics_queries IS 'استعلامات المستكشف التحليلي المحفوظة (لكل مستخدم، قابلة للمشاركة داخل الشركة عند is_shared). spec = مواصفة الاستعلام الكاملة JSONB وتُتحقق من الكتالوج عند الحفظ. الوصول: المالك كاملاً، وبجبقية مستخدمي الشركة قراءة/تشغيل المشتركة فقط (يُفرض في طبقة التطبيق).';
--> statement-breakpoint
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
GROUP BY je.company_id, je.account_id, a.code, a.name_ar, a.name_en, a.type, a.nature, pa.code, pa.name_ar, date_trunc('month', t.date), EXTRACT(YEAR FROM t.date), EXTRACT(MONTH FROM t.date);
--> statement-breakpoint
COMMENT ON VIEW v_account_monthly_movements IS 'حركة الحسابات الشهرية من القيود المرحّلة فقط (مدين/دائن/صافي) — المنبع الصحيح لميزان المراجعة وقوائم الفترة بدل الرصيد اللحظي المخزن.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_account_ledger AS
SELECT je.id AS journal_entry_id, je.company_id, je.account_id, a.code AS account_code, a.name_ar AS account_name_ar,
  a.type AS account_type, a.nature AS account_nature, je.transaction_id, t.date::date AS doc_date, t.date AS doc_datetime,
  t.reference, t.description AS transaction_description, je.debit, je.credit, (je.debit - je.credit) AS signed_amount, je.memo,
  COALESCE(SUM(je.debit - je.credit) OVER (PARTITION BY je.company_id, je.account_id ORDER BY t.date, je.transaction_id, je.id),0) AS running_balance,
  u.full_name AS created_by_name, je.created_at
FROM journal_entries je
JOIN transactions t ON t.id = je.transaction_id AND t.status = 'posted' AND t.deleted_at IS NULL
LEFT JOIN accounts a ON a.id = je.account_id
LEFT JOIN users u ON u.id = t.created_by;
--> statement-breakpoint
COMMENT ON VIEW v_account_ledger IS 'دفتر أستاذ الحساب: أسطر القيود المرحّلة برصيد جارٍ تراكمي لكل حساب (مدين-دائن).';
--> statement-breakpoint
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
GROUP BY t.company_id, date_trunc('month', t.date), EXTRACT(YEAR FROM t.date), EXTRACT(MONTH FROM t.date);
--> statement-breakpoint
COMMENT ON VIEW v_monthly_financial_summary IS 'ملخص مالي شهري من القيود المرحّلة: صافي الإيرادات والمصروفات ونتيجة التشغيل وحركات الأصول/الخصوم/حقوق الملكية.';
--> statement-breakpoint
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
LEFT JOIN customers c ON c.id = m.party_id;
--> statement-breakpoint
COMMENT ON VIEW v_customer_ledger IS 'كشف حساب العميل الجاري بالعملة الأساسية: فواتير مرحّلة (+) ومردودات وسندات قبض مرحّلة بكامل مبلغ السند الأساسي (-) ورصيد افتتاحي مرحّل. مطابق لمنطق إعادة حساب رصيد العميل في وحدة المبيعات.';
--> statement-breakpoint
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
LEFT JOIN suppliers s ON s.id = m.party_id;
--> statement-breakpoint
COMMENT ON VIEW v_supplier_ledger IS 'كشف حساب المورد الجاري بالعملة الأساسية: فواتير مرحّلة (+) ومردودات وسندات صرف مرحّلة بكامل المبلغ (-) ورصيد افتتاحي مرحّل.';
--> statement-breakpoint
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
) a ON true;
--> statement-breakpoint
COMMENT ON VIEW v_ar_aging IS 'أعمار ذمم العملاء (آجل فقط، مرحّلة، بالأساسي) بسلال الأيام المتأخرة عن الاستحقاق + نسبة استغلال الحد الائتماني. الفواتير بلا تاريخ استحقاق ت عدّ جارية.';
--> statement-breakpoint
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
) a ON true;
--> statement-breakpoint
COMMENT ON VIEW v_ap_aging IS 'أعمار ذمم الموردين (آجل فقط، مرحّلة، بالأساسي) بسلال الأيام المتأخرة + أقدم استحقاق.';
--> statement-breakpoint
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
LEFT JOIN LATERAL (SELECT COALESCE(SUM(quantity),0) AS current_qty FROM stock WHERE product_id = p.id AND company_id = p.company_id) st ON true;
--> statement-breakpoint
COMMENT ON VIEW v_product_performance IS 'أداء الصنف عبر كل الدورات (مرحّلة فقط): مباع وقيمته وتكلفة بضاعة مباعة من لقطة تكلفة السطر وربح إجمالي، مشترى ومتوسط سعر الشراء، مرتجعات الطرفين، والمخزون الحالي.';
--> statement-breakpoint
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
LEFT JOIN warehouses w ON w.id = m.warehouse_id;
--> statement-breakpoint
COMMENT ON VIEW v_product_ledger IS 'دفتر حركة الصنف الموحد: مشتريات/مرتجعات/مبيعات (بقيمة التكلفة)/تسويات مرحّلة/تحويلات/استهلاك تصنيع/مخزون افتتاحي، مع رصيد جارٍ للكمية والقيمة لكل منتج ومستودع. الحركات بلا مستودع صريح (فواتير) تتجمع في باكت warehouse فارغ.';
--> statement-breakpoint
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
GROUP BY i.company_id, date_trunc('month', i.date), EXTRACT(YEAR FROM i.date), EXTRACT(MONTH FROM i.date), i.customer_id, c.name, ret.returns_count, ret.returns_total_base;
--> statement-breakpoint
COMMENT ON VIEW v_monthly_sales_summary IS 'مبيعات شهرية لكل عميل (مرحّلة): عدد الفواتير ومجاميع العملة والأساسي ومستحق، ومخصوماً منها مردودات نفس الشهر والعميل = net_total_base.';
--> statement-breakpoint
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
GROUP BY i.company_id, date_trunc('month', i.date), EXTRACT(YEAR FROM i.date), EXTRACT(MONTH FROM i.date), i.supplier_id, s.name, ret.returns_count, ret.returns_total_base;
--> statement-breakpoint
COMMENT ON VIEW v_monthly_purchases_summary IS 'مشتريات شهرية لكل مورد (مرحّلة) صافياً من مردودات نفس الشهر والمورد.';
--> statement-breakpoint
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
GROUP BY i.company_id, date_trunc('month', i.date), EXTRACT(YEAR FROM i.date), EXTRACT(MONTH FROM i.date), l.product_id, p.code, p.name_ar, pc.name;
--> statement-breakpoint
COMMENT ON VIEW v_monthly_sales_by_product IS 'مبيعات شهرية لكل صنف: كمية بالوحدة الأساسية وإيرادات وتكلفة بضاعة مباعة تقديرية من لقطة السطر وعدد الفواتير والعملاء.';
--> statement-breakpoint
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
LEFT JOIN in_r ON in_r.company_id = m.company_id AND in_r.period_month = m.period_month;
--> statement-breakpoint
COMMENT ON VIEW v_vat_operations IS 'عمليات ضريبة القيمة المضافة شهرياً بالعملة الأساسية (vat_amount × exchange_rate): مخرجات صافية من مردودات المبيعات ومدخلات صافية من مردودات المشتريات والفرق المستحق.';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_cash_box_monthly_summary AS
SELECT m.company_id, m.cash_box_id, cb.name AS cash_box_name, date_trunc('month', m.doc_date)::date AS period_month,
  EXTRACT(YEAR FROM m.doc_date)::int AS period_year, EXTRACT(MONTH FROM m.doc_date)::int AS period_month_num,
  COALESCE(SUM(m.signed_amount_base) FILTER (WHERE m.source_type = 'receipt_voucher'),0) AS receipts_base,
  COALESCE(SUM(m.signed_amount_base) FILTER (WHERE m.source_type = 'payment_voucher'),0) AS payments_base,
  COALESCE(SUM(m.signed_amount_base) FILTER (WHERE m.source_type = 'pos_payment'),0) AS pos_cash_base,
  COALESCE(SUM(m.signed_amount_base),0) AS net_movement_base, COUNT(*)::int AS movement_count
FROM v_cash_box_movements m
LEFT JOIN cash_boxes cb ON cb.id = m.cash_box_id AND cb.company_id = m.company_id
GROUP BY m.company_id, m.cash_box_id, cb.name, date_trunc('month', m.doc_date), EXTRACT(YEAR FROM m.doc_date), EXTRACT(MONTH FROM m.doc_date);
--> statement-breakpoint
COMMENT ON VIEW v_cash_box_monthly_summary IS 'حركة الصناديق الشهرية المرحّلة مصنفة بالمصدر (قبض/صرف/POS نقدي) وصافيها.';
--> statement-breakpoint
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
LEFT JOIN users u ON u.id = t.created_by;
--> statement-breakpoint
COMMENT ON VIEW v_business_documents IS 'المستندات الموحدة عبر كل الأنواع بأعمدة موحدة (نوع/رقم/طرف/تواريخ/مجاميع/مدفوع/مستحق/أساسي/حالة/أعلام حذف) — أساس أي استعلام حر شامل. المردودات paid=0 والمستحق=إجمالي المرتجع؛ السندات: الإجمالي=المبلغ والمدفوع=المطبق.';
--> statement-breakpoint

-- ─── from 0021_journal_source_link.sql (19 statements, squashed verbatim) ───
-- 0021_journal_source_link.sql
-- Proper journal -> source-document link (Phase 5). Until now the link was
-- textual (transactions.reference = invoice_number / voucher_number), which
-- the analytics views in 0019 had to join on. This adds typed columns,
-- backfills them from the reference text, and re-points the invoice views
-- to source-first matching (reference fallback kept for rows stamped by
-- main-process posting paths that do not set the source yet).
-- Idempotent: ADD COLUMN IF NOT EXISTS / guarded UPDATEs / CREATE OR REPLACE.

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS source_type varchar(40);
--> statement-breakpoint
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS source_id uuid;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_transactions_source ON transactions (company_id, source_type, source_id) WHERE source_id IS NOT NULL;
--> statement-breakpoint
COMMENT ON COLUMN transactions.source_type IS 'نوع المستند مصدر القيد: sales_invoice|sales_invoice_cogs|purchase_invoice|sales_return|purchase_return|receipt_voucher|payment_voucher — أو NULL لقيد يدوي.';
--> statement-breakpoint
COMMENT ON COLUMN transactions.source_id IS 'معرّف المستند المصدر (uuid) — الربط الرسمي مع المستند بدل مطابقة reference النصية.';
--> statement-breakpoint
-- ─── Backfill from reference text (only rows not yet linked) ─────────────────
UPDATE transactions t SET source_type = 'sales_invoice', source_id = si.id
FROM sales_invoices si
WHERE t.source_id IS NULL AND t.company_id = si.company_id
  AND t.reference IN (si.invoice_number, si.invoice_number || '-COGS');
--> statement-breakpoint
UPDATE transactions t SET source_type = 'purchase_invoice', source_id = pi.id
FROM purchase_invoices pi
WHERE t.source_id IS NULL AND t.company_id = pi.company_id
  AND t.reference = pi.invoice_number;
--> statement-breakpoint
UPDATE transactions t SET source_type = 'sales_return', source_id = sr.id
FROM sales_returns sr
WHERE t.source_id IS NULL AND t.company_id = sr.company_id
  AND t.reference = sr.return_number;
--> statement-breakpoint
UPDATE transactions t SET source_type = 'purchase_return', source_id = pr.id
FROM purchase_returns pr
WHERE t.source_id IS NULL AND t.company_id = pr.company_id
  AND t.reference = pr.return_number;
--> statement-breakpoint
UPDATE transactions t SET source_type = 'receipt_voucher', source_id = rv.id
FROM receipt_vouchers rv
WHERE t.source_id IS NULL AND t.company_id = rv.company_id
  AND t.reference = rv.voucher_number;
--> statement-breakpoint
UPDATE transactions t SET source_type = 'payment_voucher', source_id = pv.id
FROM payment_vouchers pv
WHERE t.source_id IS NULL AND t.company_id = pv.company_id
  AND t.reference = pv.voucher_number;
--> statement-breakpoint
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
         OR (t.source_id IS NULL AND t.reference IN (i.invoice_number, i.invoice_number || '-COGS')))) jt ON true;
--> statement-breakpoint
COMMENT ON VIEW v_sales_invoices_full IS 'فواتير المبيعات كاملة؛ مجاميع القيد مرتبطة بالمصدر (source_id) أولاً مع احتياطي نصي reference للقيود غير المختمة (0021).';
--> statement-breakpoint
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
         OR (t.source_id IS NULL AND t.reference IN (i.invoice_number, i.invoice_number || '-COGS')))) jt ON true;
--> statement-breakpoint
COMMENT ON VIEW v_purchase_invoices_full IS 'فواتير المشتريات كاملة؛ مجاميع القيد مرتبطة بالمصدر (source_id) أولاً مع احتياطي نصي (0021).';
--> statement-breakpoint
CREATE OR REPLACE VIEW v_transactions_full AS
SELECT t.id, t.company_id, t.date AS doc_datetime, t.date::date AS doc_date, t.reference, t.description,
  t.total_amount, t.status, (t.status = 'cancelled') AS is_cancelled, (t.status = 'draft') AS is_draft, (t.status = 'posted') AS is_posted,
  (t.deleted_at IS NOT NULL) AS is_deleted, t.deleted_at, t.deleted_by, t.deleted_reason,
  u.full_name AS created_by_name, t.created_by, t.updated_by, t.created_at, t.updated_at,
  COALESCE(lc.line_count,0) AS line_count, COALESCE(lc.total_debit,0) AS total_debit, COALESCE(lc.total_credit,0) AS total_credit,
  t.source_type, t.source_id
FROM transactions t
LEFT JOIN users u ON u.id = t.created_by
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS line_count, COALESCE(SUM(debit),0) AS total_debit, COALESCE(SUM(credit),0) AS total_credit FROM journal_entries WHERE transaction_id = t.id) lc ON true;
--> statement-breakpoint
COMMENT ON VIEW v_transactions_full IS 'القيود المحاسبية مع المنشئ ومجاميع الأسطر ورابط المصدر الرسمي source_type/source_id (0021).';
--> statement-breakpoint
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
LEFT JOIN users u ON u.id = t.created_by;
--> statement-breakpoint
COMMENT ON VIEW v_journal_entries_full IS 'أسطر القيود كاملة مع رابط مصدر القيد source_type/source_id (0021).';
--> statement-breakpoint

-- ─── from 0022_party_dimension.sql (28 statements, squashed verbatim) ───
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

ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS party_type varchar(20);
--> statement-breakpoint
ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS party_id uuid;
--> statement-breakpoint
ALTER TABLE payment_vouchers ADD COLUMN IF NOT EXISTS party_type varchar(20);
--> statement-breakpoint
ALTER TABLE payment_vouchers ADD COLUMN IF NOT EXISTS party_id uuid;
--> statement-breakpoint
ALTER TABLE receipt_vouchers ADD COLUMN IF NOT EXISTS party_type varchar(20);
--> statement-breakpoint
ALTER TABLE receipt_vouchers ADD COLUMN IF NOT EXISTS party_id uuid;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'je_party_pair_chk') THEN
    ALTER TABLE journal_entries ADD CONSTRAINT je_party_pair_chk CHECK (
      (party_id IS NULL AND party_type IS NULL)
      OR (party_id IS NOT NULL AND party_type IN ('customer', 'supplier', 'employee'))
    );
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pv_party_pair_chk') THEN
    ALTER TABLE payment_vouchers ADD CONSTRAINT pv_party_pair_chk CHECK (
      (party_id IS NULL AND party_type IS NULL)
      OR (party_id IS NOT NULL AND party_type IN ('customer', 'supplier', 'employee'))
    );
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rv_party_pair_chk') THEN
    ALTER TABLE receipt_vouchers ADD CONSTRAINT rv_party_pair_chk CHECK (
      (party_id IS NULL AND party_type IS NULL)
      OR (party_id IS NOT NULL AND party_type IN ('customer', 'supplier', 'employee'))
    );
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_je_party ON journal_entries (company_id, party_type, party_id) WHERE party_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_pv_party ON payment_vouchers (company_id, party_type, party_id) WHERE party_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_rv_party ON receipt_vouchers (company_id, party_type, party_id) WHERE party_id IS NOT NULL;
--> statement-breakpoint
COMMENT ON COLUMN journal_entries.party_type IS 'نوع الطرف: customer|supplier|employee — يقترن دائماً بـ party_id (قيد je_party_pair_chk).';
--> statement-breakpoint
COMMENT ON COLUMN journal_entries.party_id IS 'معرّف الطرف حسب party_type (عميل/مورد/موظف) — مفتاح الأستاذ المساعد من بنود القيود مباشرة.';
--> statement-breakpoint
COMMENT ON COLUMN payment_vouchers.party_type IS 'نوع الطرف المدفوع له: supplier|employee|customer — party_id يقابل supplier_id عند المورد.';
--> statement-breakpoint
COMMENT ON COLUMN payment_vouchers.party_id IS 'معرّف الطرف المدفوع له حسب party_type (يسمح بصرف رواتب/سلف لموظف لا مورد).';
--> statement-breakpoint
COMMENT ON COLUMN receipt_vouchers.party_type IS 'نوع الطرف القابض: customer عادة — party_id يقابل customer_id.';
--> statement-breakpoint
COMMENT ON COLUMN receipt_vouchers.party_id IS 'معرّف الطرف القابض حسب party_type.';
--> statement-breakpoint
-- ─── Voucher header backfill (unified dimension from the legacy columns) ────
UPDATE payment_vouchers SET party_type = 'supplier', party_id = supplier_id
 WHERE party_id IS NULL AND supplier_id IS NOT NULL;
--> statement-breakpoint
UPDATE receipt_vouchers SET party_type = 'customer', party_id = customer_id
 WHERE party_id IS NULL AND customer_id IS NOT NULL;
--> statement-breakpoint
-- ─── Journal-line backfill from the typed source link (0021) ────────────────
UPDATE journal_entries je SET party_type = 'customer', party_id = si.customer_id
 FROM transactions t JOIN sales_invoices si ON si.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type IN ('sales_invoice', 'sales_invoice_cogs') AND si.customer_id IS NOT NULL;
--> statement-breakpoint
UPDATE journal_entries je SET party_type = 'customer', party_id = sr.customer_id
 FROM transactions t JOIN sales_returns sr ON sr.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type = 'sales_return' AND sr.customer_id IS NOT NULL;
--> statement-breakpoint
UPDATE journal_entries je SET party_type = 'customer', party_id = rv.customer_id
 FROM transactions t JOIN receipt_vouchers rv ON rv.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type = 'receipt_voucher' AND rv.customer_id IS NOT NULL;
--> statement-breakpoint
UPDATE journal_entries je SET party_type = 'supplier', party_id = pi.supplier_id
 FROM transactions t JOIN purchase_invoices pi ON pi.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type = 'purchase_invoice' AND pi.supplier_id IS NOT NULL;
--> statement-breakpoint
UPDATE journal_entries je SET party_type = 'supplier', party_id = pr.supplier_id
 FROM transactions t JOIN purchase_returns pr ON pr.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type = 'purchase_return' AND pr.supplier_id IS NOT NULL;
--> statement-breakpoint
UPDATE journal_entries je SET party_type = 'supplier', party_id = pv.supplier_id
 FROM transactions t JOIN payment_vouchers pv ON pv.id = t.source_id
 WHERE je.transaction_id = t.id AND je.party_id IS NULL
   AND t.source_type = 'payment_voucher' AND pv.supplier_id IS NOT NULL;
--> statement-breakpoint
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
LEFT JOIN employees pe ON je.party_type = 'employee' AND pe.id = je.party_id;
--> statement-breakpoint
COMMENT ON VIEW v_journal_entries_full IS 'أسطر القيود كاملة مع رابط مصدر القيد وبُعد الطرف party_type/party_id/party_name (0022) — رصيد الطرف يُقرأ من بنود حسابات الرقابة لهذا الطرف.';
--> statement-breakpoint
