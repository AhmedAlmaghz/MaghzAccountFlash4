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
