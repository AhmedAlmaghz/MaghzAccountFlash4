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
