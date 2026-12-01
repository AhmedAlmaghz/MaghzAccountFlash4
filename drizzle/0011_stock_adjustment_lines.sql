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
CREATE INDEX IF NOT EXISTS idx_stock_adjustment_lines_adjustment ON stock_adjustment_lines(adjustment_id);
CREATE INDEX IF NOT EXISTS idx_stock_adjustment_lines_company ON stock_adjustment_lines(company_id);
CREATE INDEX IF NOT EXISTS idx_stock_adjustment_lines_product ON stock_adjustment_lines(product_id);

-- Allow multi-line adjustments to omit a header-level product.
ALTER TABLE stock_adjustments ALTER COLUMN product_id DROP NOT NULL;
