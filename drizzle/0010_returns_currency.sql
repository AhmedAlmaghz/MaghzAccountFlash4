-- Phase 3 (IAS 21): *_returns carry currency metadata like invoices.
ALTER TABLE sales_returns    ADD COLUMN IF NOT EXISTS currency_code varchar(3) NOT NULL DEFAULT 'YER';
ALTER TABLE sales_returns    ADD COLUMN IF NOT EXISTS exchange_rate numeric(18,6) NOT NULL DEFAULT 1;
ALTER TABLE sales_returns    ADD COLUMN IF NOT EXISTS base_currency_amount numeric(18,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS currency_code varchar(3) NOT NULL DEFAULT 'YER';
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS exchange_rate numeric(18,6) NOT NULL DEFAULT 1;
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS base_currency_amount numeric(18,4) NOT NULL DEFAULT 0;
UPDATE sales_returns    SET base_currency_amount = total_amount * exchange_rate WHERE base_currency_amount = 0;
UPDATE purchase_returns SET base_currency_amount = total_amount * exchange_rate WHERE base_currency_amount = 0;
