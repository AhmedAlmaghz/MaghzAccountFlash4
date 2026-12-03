-- Idempotency keys for financial write paths (P0-9).
-- Adds `idempotency_key` + UNIQUE(company_id, idempotency_key) so AI tools
-- can safely retry a write without duplicating invoices/vouchers.
-- The key is ctx.idempotencyKey = buildIdempotencyKey(toolName, args),
-- computed in toolExecutor.ts and forwarded through the write tool → module
-- API → INSERT ... ON CONFLICT (idempotency_key) DO NOTHING.

-- sales_invoices
ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS idempotency_key varchar(200);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_invoices_idempotency_key
  ON sales_invoices (company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- receipt_vouchers
ALTER TABLE receipt_vouchers
  ADD COLUMN IF NOT EXISTS idempotency_key varchar(200);
CREATE UNIQUE INDEX IF NOT EXISTS idx_receipt_vouchers_idempotency_key
  ON receipt_vouchers (company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- payment_vouchers
ALTER TABLE payment_vouchers
  ADD COLUMN IF NOT EXISTS idempotency_key varchar(200);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_vouchers_idempotency_key
  ON payment_vouchers (company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
