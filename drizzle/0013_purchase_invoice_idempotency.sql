-- Phase-1: idempotency key for purchase invoices (parity with 0012 sales side).
-- `idempotency_key` + partial UNIQUE(company_id, idempotency_key) so AI tools
-- can safely retry purchases.create_invoice without duplicating the document.
-- The key is ctx.idempotencyKey = buildIdempotencyKey(toolName, args),
-- computed in toolExecutor.ts and forwarded through the write tool → module
-- API → INSERT ... ON CONFLICT (company_id, idempotency_key) DO NOTHING.

ALTER TABLE purchase_invoices
  ADD COLUMN IF NOT EXISTS idempotency_key varchar(200);
CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_invoices_idempotency_key
  ON purchase_invoices (company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
