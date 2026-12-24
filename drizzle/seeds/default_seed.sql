-- MaghzERP default reference-data seed
-- Run this file only after applying the project's Drizzle migrations.
--
-- This is an additive, repeatable seed for one already-existing company.
-- It intentionally does not create/update companies or users, set passwords,
-- seed demo/business transactions, or create opening balances.
--
-- Source policy:
--   * PGlite's current default seed is canonical where the two seed paths differ.
--   * The legacy Electron Arabic admin role is retained as a non-conflicting role.
--   * The fixed VAT registration number from older seeds is intentionally omitted.
--   * Currency rates are the repository's seed values; verify/update them before
--     relying on them for live foreign-currency accounting.
--
-- Existing rows are never overwritten. Review company-specific values after run.

BEGIN;

CREATE TEMP TABLE _maghz_default_seed_company
ON COMMIT DROP
AS
SELECT id AS company_id
FROM companies;

DO $seed_guard$
DECLARE
  company_count integer;
  target_company_id uuid;
BEGIN
  SELECT COUNT(*) INTO company_count
    FROM _maghz_default_seed_company;

  IF company_count <> 1 THEN
    RAISE EXCEPTION
      'Default seed requires exactly one existing company; found %',
      company_count;
  END IF;

  SELECT company_id INTO target_company_id
    FROM _maghz_default_seed_company;

  -- Serialize concurrent runs for this company without blocking other tenants.
  PERFORM pg_advisory_xact_lock(hashtextextended(target_company_id::text, 0));
END
$seed_guard$;

CREATE TEMP TABLE _maghz_default_seed_accounts (
  code text PRIMARY KEY,
  name_ar text NOT NULL,
  name_en text NOT NULL,
  account_type text NOT NULL,
  nature text NOT NULL,
  is_group boolean NOT NULL,
  parent_code text,
  UNIQUE (parent_code, code)
) ON COMMIT DROP;

INSERT INTO _maghz_default_seed_accounts
  (code, name_ar, name_en, account_type, nature, is_group, parent_code)
VALUES
  ('1', 'الأصول', 'Assets', 'asset', 'debit', TRUE, NULL),
  ('11', 'الأصول المتداولة', 'Current Assets', 'asset', 'debit', TRUE, '1'),
  ('111', 'الصندوق والبنوك', 'Cash & Banks', 'asset', 'debit', TRUE, '11'),
  ('11101', 'الصندوق الرئيسي', 'Main Cash', 'asset', 'debit', FALSE, '111'),
  ('11102', 'البنك اليمني الدولي', 'Yemen International Bank', 'asset', 'debit', FALSE, '111'),
  ('11103', 'محفظة جيب', 'Jeeb Wallet', 'asset', 'debit', FALSE, '111'),
  ('112', 'المدينون', 'Receivables', 'asset', 'debit', TRUE, '11'),
  ('11201', 'المدينون التجاريون', 'Trade Customers', 'asset', 'debit', FALSE, '112'),
  ('11202', 'سلف الموظفين', 'Employee Advances', 'asset', 'debit', FALSE, '112'),
  ('113', 'المخزون', 'Inventory', 'asset', 'debit', TRUE, '11'),
  ('11301', 'بضاعة أول المدة', 'Opening Inventory', 'asset', 'debit', FALSE, '113'),
  ('11302', 'بضاعة تحت التشغيل', 'Work in Progress', 'asset', 'debit', FALSE, '113'),
  ('11303', 'بضاعة تامة الصنع', 'Finished Goods Inventory', 'asset', 'debit', FALSE, '113'),
  ('12', 'الأصول الثابتة', 'Fixed Assets', 'asset', 'debit', TRUE, '1'),
  ('121', 'الأصول الثابتة - التكلفة', 'Fixed Assets at Cost', 'asset', 'debit', TRUE, '12'),
  ('12101', 'تكلفة الأصول الثابتة', 'Fixed Assets at Cost', 'asset', 'debit', FALSE, '121'),
  ('12102', 'مجمع إهلاك الأصول الثابتة', 'Accumulated Depreciation', 'asset', 'credit', FALSE, '121'),
  ('2', 'الالتزامات', 'Liabilities', 'liability', 'credit', TRUE, NULL),
  ('21', 'الالتزامات المتداولة', 'Current Liabilities', 'liability', 'credit', TRUE, '2'),
  ('211', 'الدائنون', 'Payables', 'liability', 'credit', TRUE, '21'),
  ('21101', 'الدائنون التجاريون', 'Trade Suppliers', 'liability', 'credit', FALSE, '211'),
  ('213', 'الضرائب', 'Taxes', 'liability', 'credit', TRUE, '21'),
  ('21301', 'ضريبة القيمة المضافة', 'VAT Payable', 'liability', 'credit', FALSE, '213'),
  ('21302', 'ضريبة القيمة المضافة على المدخلات', 'VAT Input Recoverable', 'liability', 'debit', FALSE, '213'),
  ('215', 'مستحقات الموظفين', 'Employee Benefits', 'liability', 'credit', TRUE, '21'),
  ('21501', 'رواتب مستحقة الدفع', 'Salaries Payable', 'liability', 'credit', FALSE, '215'),
  ('21502', 'استقطاعات مستحقة', 'Payroll Deductions Payable', 'liability', 'credit', FALSE, '215'),
  ('21503', 'مستحقات نهاية الخدمة', 'End-of-Service Gratuity Payable', 'liability', 'credit', FALSE, '215'),
  ('21504', 'مخصص الإجازات', 'Leave Provision', 'liability', 'credit', FALSE, '215'),
  ('3', 'حقوق الملكية', 'Equity', 'equity', 'credit', TRUE, NULL),
  ('311', 'رأس المال', 'Capital', 'equity', 'credit', TRUE, '3'),
  ('31101', 'رأس المال المدفوع', 'Paid-in Capital', 'equity', 'credit', FALSE, '311'),
  ('312', 'أرصدة افتتاحية وفروق تسوية', 'Opening Balance & Adjustments', 'equity', 'credit', TRUE, '3'),
  ('31201', 'حساب الأرصدة الافتتاحية', 'Opening Balance Equity', 'equity', 'credit', FALSE, '312'),
  ('32', 'الأرباح المبقاة والاحتياطيات', 'Retained Earnings & Reserves', 'equity', 'credit', TRUE, '3'),
  ('321', 'الأرباح المبقاة', 'Retained Earnings', 'equity', 'credit', TRUE, '32'),
  ('32101', 'الأرباح المبقاة', 'Retained Earnings', 'equity', 'credit', FALSE, '321'),
  ('4', 'الإيرادات', 'Revenues', 'revenue', 'credit', TRUE, NULL),
  ('41', 'إيرادات المبيعات', 'Sales Revenue', 'revenue', 'credit', TRUE, '4'),
  ('411', 'المبيعات', 'Sales', 'revenue', 'credit', TRUE, '41'),
  ('41101', 'مبيعات المنتجات', 'Product Sales', 'revenue', 'credit', FALSE, '411'),
  ('41102', 'مبيعات الخدمات', 'Services Sales', 'revenue', 'credit', FALSE, '411'),
  ('41103', 'مردودات المبيعات', 'Sales Returns', 'revenue', 'credit', FALSE, '411'),
  ('412', 'خصومات المبيعات', 'Sales Discounts', 'revenue', 'debit', TRUE, '41'),
  ('41201', 'خصم مسموح به', 'Sales Discounts Allowed', 'revenue', 'debit', FALSE, '412'),
  ('42', 'إيرادات أخرى', 'Other Income', 'revenue', 'credit', TRUE, '4'),
  ('421', 'خصومات مكتسبة', 'Discounts Earned', 'revenue', 'credit', TRUE, '42'),
  ('42101', 'خصم مكتسب', 'Purchase Discounts Earned', 'revenue', 'credit', FALSE, '421'),
  ('41901', 'فائض المخزون', 'Inventory Surplus Gain', 'revenue', 'credit', FALSE, '41'),
  ('41902', 'أرباح استبعاد الأصول الثابتة', 'Fixed Asset Disposal Gains', 'revenue', 'credit', FALSE, '41'),
  ('5', 'المصروفات', 'Expenses', 'expense', 'debit', TRUE, NULL),
  ('51', 'تكلفة المبيعات', 'Cost of Sales', 'expense', 'debit', TRUE, '5'),
  ('511', 'تكلفة البضاعة', 'COGS', 'expense', 'debit', TRUE, '51'),
  ('51101', 'تكلفة بضاعة مباعة', 'Cost of Goods Sold', 'expense', 'debit', FALSE, '511'),
  ('51901', 'فروق أسعار الشراء', 'Purchase Price Variance', 'expense', 'debit', FALSE, '51'),
  ('52', 'مصاريف تشغيلية', 'Operating Expenses', 'expense', 'debit', TRUE, '5'),
  ('52101', 'رواتب الموظفين', 'Employee Salaries', 'expense', 'debit', FALSE, '52'),
  ('52201', 'مصروفات الإيجار', 'Rent Expense', 'expense', 'debit', FALSE, '52'),
  ('52301', 'مصروفات متنوعة ونثريات', 'Miscellaneous Expenses', 'expense', 'debit', FALSE, '52'),
  ('52401', 'مصروفات نقل وشحن', 'Shipping & Freight', 'expense', 'debit', FALSE, '52'),
  ('52501', 'مصروف نهاية الخدمة', 'End-of-Service Expense', 'expense', 'debit', FALSE, '52'),
  ('52601', 'مصروف إهلاك الأصول الثابتة', 'Depreciation Expense', 'expense', 'debit', FALSE, '52'),
  ('52901', 'عجز المخزون', 'Inventory Shortage Loss', 'expense', 'debit', FALSE, '52'),
  ('52902', 'فروق أسعار الصرف', 'Exchange Gain/Loss', 'expense', 'debit', FALSE, '52'),
  ('53', 'تكاليف الإنتاج', 'Production Costs', 'expense', 'debit', TRUE, '5'),
  ('53101', 'تكاليف إنتاج - أجور', 'Production Costs - Labor', 'expense', 'debit', FALSE, '53'),
  ('53201', 'تكاليف إنتاج - طاقة', 'Production Costs - Energy', 'expense', 'debit', FALSE, '53'),
  ('53301', 'تكاليف إنتاج - تغليف', 'Production Costs - Packaging', 'expense', 'debit', FALSE, '53'),
  ('53401', 'تكاليف إنتاج - أخرى', 'Production Costs - Other', 'expense', 'debit', FALSE, '53'),
  ('53501', 'خسائر أوامر التشغيل', 'Production Losses', 'expense', 'debit', FALSE, '53');

DO $seed_accounts$
DECLARE
  target_company_id uuid;
  account_row record;
  parent_account_id uuid;
  reachable_count integer;
  total_count integer;
BEGIN
  SELECT company_id INTO target_company_id FROM _maghz_default_seed_company;

  IF EXISTS (
    SELECT 1
      FROM accounts
     WHERE company_id = target_company_id
     GROUP BY code
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Duplicate account codes exist for the target company';
  END IF;

  WITH RECURSIVE account_tree AS (
    SELECT a.*, 0 AS depth
      FROM _maghz_default_seed_accounts a
     WHERE a.parent_code IS NULL
    UNION ALL
    SELECT child.*, parent.depth + 1
      FROM _maghz_default_seed_accounts child
      JOIN account_tree parent ON child.parent_code = parent.code
  )
  SELECT COUNT(*) INTO reachable_count FROM account_tree;
  SELECT COUNT(*) INTO total_count FROM _maghz_default_seed_accounts;

  IF reachable_count <> total_count THEN
    RAISE EXCEPTION 'Default chart contains a missing parent or a cycle';
  END IF;

  FOR account_row IN
    WITH RECURSIVE account_tree AS (
      SELECT a.*, 0 AS depth
        FROM _maghz_default_seed_accounts a
       WHERE a.parent_code IS NULL
      UNION ALL
      SELECT child.*, parent.depth + 1
        FROM _maghz_default_seed_accounts child
        JOIN account_tree parent ON child.parent_code = parent.code
    )
    SELECT * FROM account_tree ORDER BY depth, code
  LOOP
    parent_account_id := NULL;
    IF account_row.parent_code IS NOT NULL THEN
      SELECT id INTO parent_account_id
        FROM accounts
       WHERE company_id = target_company_id
         AND code = account_row.parent_code;
      IF parent_account_id IS NULL THEN
        RAISE EXCEPTION 'Missing parent account % for account %',
          account_row.parent_code, account_row.code;
      END IF;
    END IF;

    INSERT INTO accounts
      (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance, is_active)
    SELECT target_company_id, account_row.code, account_row.name_ar, account_row.name_en,
           parent_account_id, account_row.account_type, account_row.nature,
           account_row.is_group, 0, TRUE
     WHERE NOT EXISTS (
       SELECT 1 FROM accounts
        WHERE company_id = target_company_id
          AND code = account_row.code
     );
  END LOOP;
END
$seed_accounts$;

INSERT INTO currencies (company_id, code, name, symbol, exchange_rate, is_default, is_active)
SELECT c.company_id, v.code, v.name, v.symbol, v.exchange_rate,
       v.is_default AND NOT EXISTS (
         SELECT 1 FROM currencies existing_default
          WHERE existing_default.company_id = c.company_id
            AND existing_default.is_default
       ),
       TRUE
  FROM _maghz_default_seed_company c
 CROSS JOIN (VALUES
   ('YER', 'الريال اليمني', 'ر.ي', 1::numeric, TRUE),
   ('USD', 'الدولار الأمريكي', '$', 535::numeric, FALSE),
   ('SAR', 'الريال السعودي', 'ر.س', 140::numeric, FALSE)
 ) AS v(code, name, symbol, exchange_rate, is_default)
 WHERE NOT EXISTS (
   SELECT 1 FROM currencies x
    WHERE x.company_id = c.company_id AND x.code = v.code
 );

-- Do not invent or copy a sample taxpayer registration number.
INSERT INTO vat_settings (company_id, vat_rate, is_inclusive, is_active)
SELECT c.company_id, 15, FALSE, TRUE
  FROM _maghz_default_seed_company c
 WHERE NOT EXISTS (
   SELECT 1 FROM vat_settings x WHERE x.company_id = c.company_id
 );

INSERT INTO branches (company_id, name, code, address, is_active)
SELECT c.company_id, v.name, v.code, v.address, TRUE
  FROM _maghz_default_seed_company c
 CROSS JOIN (VALUES ('الفرع الرئيسي ', 'HQ', 'صنعاء ')) AS v(name, code, address)
 WHERE NOT EXISTS (
   SELECT 1 FROM branches x
    WHERE x.company_id = c.company_id AND x.code = v.code
 );

INSERT INTO product_types
  (company_id, code, name_ar, name_en, appears_in_sales, appears_in_purchases,
   appears_in_inventory, appears_in_manufacturing, has_stock_tracking, has_bom,
   default_sales_account_id, default_cogs_account_id, default_inventory_account_id, is_active)
SELECT c.company_id, v.code, v.name_ar, v.name_en, v.sales, v.purchases,
       v.inventory, v.manufacturing, v.stock_tracking, v.has_bom,
       sales_account.id, cogs_account.id, inventory_account.id, TRUE
  FROM _maghz_default_seed_company c
 CROSS JOIN (VALUES
   ('TRADE', 'بضاعة تجارية', 'Trade Goods', TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, '41101', '51101', '11301'),
   ('SRV', 'خدمات', 'Services', TRUE, FALSE, FALSE, FALSE, FALSE, FALSE, '41102', NULL, NULL),
   ('RAW', 'مواد خام', 'Raw Materials', FALSE, TRUE, TRUE, TRUE, TRUE, TRUE, NULL, '51101', '11301'),
   ('FG', 'منتج نهائي', 'Finished Goods', TRUE, FALSE, TRUE, TRUE, TRUE, FALSE, '41101', '51101', '11301'),
   ('CON', 'مواد استهلاكية', 'Consumables', TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, NULL, NULL, '11301')
 ) AS v(code, name_ar, name_en, sales, purchases, inventory, manufacturing,
        stock_tracking, has_bom, sales_code, cogs_code, inventory_code)
  LEFT JOIN accounts sales_account
    ON sales_account.company_id = c.company_id AND sales_account.code = v.sales_code
  LEFT JOIN accounts cogs_account
    ON cogs_account.company_id = c.company_id AND cogs_account.code = v.cogs_code
  LEFT JOIN accounts inventory_account
    ON inventory_account.company_id = c.company_id AND inventory_account.code = v.inventory_code
 WHERE NOT EXISTS (
   SELECT 1 FROM product_types x
    WHERE x.company_id = c.company_id AND x.code = v.code
 );

INSERT INTO units (company_id, code, name_ar, name_en, conversion_factor, is_active)
SELECT c.company_id, v.code, v.name_ar, v.name_en, 1, TRUE
  FROM _maghz_default_seed_company c
 CROSS JOIN (VALUES
   ('UNT', 'وحدة', 'Unit'),
   ('CTN', 'كرتون', 'Carton'),
   ('KG', 'كيلوغرام', 'Kilogram'),
   ('GRM', 'غرام', 'Gram'),
   ('LTR', 'لتر', 'Liter'),
   ('MTR', 'متر', 'Meter'),
   ('PC', 'حبة', 'Piece'),
   ('PK', 'علبة', 'Pack'),
   ('CAN', 'تنكة', 'Can'),
   ('DZ', 'درزن', 'Dozen'),
   ('BKT', 'سطل', 'Bucket'),
   ('BLK', 'قالب', 'Block'),
   ('SHD', 'شدة', 'Shadah'),
   ('BTK', 'باكت', 'Baket')
 ) AS v(code, name_ar, name_en)
 WHERE NOT EXISTS (
   SELECT 1 FROM units x
    WHERE x.company_id = c.company_id AND x.code = v.code
 );

INSERT INTO cost_centers (company_id, code, name_ar, name_en, type, budget_amount, is_active)
SELECT c.company_id, v.code, v.name_ar, v.name_en, v.center_type, 0, TRUE
  FROM _maghz_default_seed_company c
 CROSS JOIN (VALUES
   ('HQ', 'الإدارة العامة', 'Head Office', 'branch'),
   ('CC-SAL', 'مركز الرواتب', 'Salaries Center', 'department'),
   ('CC-PRD', 'مركز الإنتاج', 'Production Center', 'department'),
   ('CC-EXP', 'مركز المصروفات', 'Expenses Center', 'project')
 ) AS v(code, name_ar, name_en, center_type)
 WHERE NOT EXISTS (
   SELECT 1 FROM cost_centers x
    WHERE x.company_id = c.company_id AND x.code = v.code
 );

INSERT INTO cash_boxes (company_id, name, code, account_id, is_active, current_balance)
SELECT c.company_id, v.name, v.code, a.id, TRUE, 0
  FROM _maghz_default_seed_company c
 CROSS JOIN (VALUES
   ('الصندوق الرئيسي', 'CB-MAIN', '11101'),
   ('البنك اليمني الدولي', 'BNK-001', '11102'),
   ('محفظة جيب', 'WLT-JEB', '11103')
 ) AS v(name, code, account_code)
  JOIN accounts a ON a.company_id = c.company_id AND a.code = v.account_code
 WHERE NOT EXISTS (
   SELECT 1 FROM cash_boxes x
    WHERE x.company_id = c.company_id AND x.code = v.code
 );

INSERT INTO default_accounts (company_id, function_key, account_id, is_required, description)
SELECT c.company_id, v.function_key, a.id, v.is_required, v.description
  FROM _maghz_default_seed_company c
 CROSS JOIN (VALUES
   ('default_cash', '11101', TRUE, 'الصندوق الرئيسي'),
   ('default_sales', '41101', TRUE, 'إيرادات المبيعات'),
   ('default_cogs', '51101', TRUE, 'تكلفة البضاعة المباعة'),
   ('default_price_variance', '51901', FALSE, 'فروق أسعار الشراء والتقييم'),
   ('default_exchange_difference', '52902', FALSE, 'فروق أسعار الصرف (محققة وغير محققة)'),
   ('default_inventory_shortage', '52901', FALSE, 'عجز المخزون (فاقد)'),
   ('default_inventory_surplus', '41901', FALSE, 'فائض المخزون (عثور)'),
   ('default_asset_disposal_gain', '41902', FALSE, 'أرباح استبعاد الأصول الثابتة'),
   ('default_inventory', '11301', TRUE, 'حساب المخزون'),
   ('default_wip', '11302', FALSE, 'حساب بضاعة تحت التشغيل'),
   ('default_finished_goods', '11303', FALSE, 'حساب مخزون البضاعة التامة'),
   ('default_production_labor', '53101', FALSE, 'حساب عمالة الإنتاج'),
   ('default_production_energy', '53201', FALSE, 'حساب طاقة الإنتاج'),
   ('default_production_packaging', '53301', FALSE, 'حساب تغليف الإنتاج'),
   ('default_production_other', '53401', FALSE, 'حساب أخرى الإنتاج'),
   ('default_production_loss', '53501', FALSE, 'حساب خسائر الإنتاج'),
   ('default_opening_balance', '31201', FALSE, 'حساب الأرصدة الافتتاحية'),
   ('default_shipping', '52401', FALSE, 'حساب مصروفات النقل والشحن'),
   ('default_rent', '52201', FALSE, 'حساب مصروفات الإيجار'),
   ('default_misc_expense', '52301', FALSE, 'حساب المصروفات المتنوعة'),
   ('default_debtors', '11201', TRUE, 'المدينون التجاريون'),
   ('default_creditors', '21101', TRUE, 'الدائنون التجاريون'),
   ('default_vat_output', '21301', TRUE, 'ضريبة المخرجات'),
   ('default_vat_input', '21302', TRUE, 'ضريبة المدخلات'),
   ('default_salaries', '52101', FALSE, 'مصاريف الرواتب'),
   ('default_salaries_payable', '21501', FALSE, 'حساب الرواتب المستحقة الدفع'),
   ('default_payroll_deductions', '21502', FALSE, 'حساب الاستقطاعات المستحقة'),
   ('default_eos_payable', '21503', FALSE, 'حساب مستحقات نهاية الخدمة'),
   ('default_eos_expense', '52501', FALSE, 'حساب مصروف نهاية الخدمة'),
   ('default_leave_provision', '21504', FALSE, 'حساب مخصص الإجازات غير المستخدمة'),
   ('default_sales_returns', '41103', FALSE, 'مردودات المبيعات'),
   ('default_discount_allowed', '41201', FALSE, 'الخصم الممنوح (contra-revenue)'),
   ('default_discount_received', '42101', FALSE, 'الخصم المكتسب (other income)'),
   ('default_purchase_returns', '21101', TRUE, 'مردودات المشتريات'),
   ('default_fixed_assets', '12101', FALSE, 'حساب تكلفة الأصول الثابتة'),
   ('default_accumulated_depreciation', '12102', FALSE, 'حساب مجمع الإهلاك'),
   ('default_depreciation_expense', '52601', FALSE, 'حساب مصروف الإهلاك'),
   ('default_retained_earnings', '32101', FALSE, 'حساب الأرباح المبقاة')
 ) AS v(function_key, account_code, is_required, description)
  JOIN accounts a ON a.company_id = c.company_id AND a.code = v.account_code
 WHERE NOT EXISTS (
   SELECT 1 FROM default_accounts x
    WHERE x.company_id = c.company_id AND x.function_key = v.function_key
 );

INSERT INTO product_categories (company_id, name)
SELECT c.company_id, v.name
  FROM _maghz_default_seed_company c
 CROSS JOIN (VALUES
   ('المواد الغذائية'),
   ('مواد التنظيف'),
   ('العناية الشخصية')
 ) AS v(name)
 WHERE NOT EXISTS (
   SELECT 1 FROM product_categories x
    WHERE x.company_id = c.company_id AND x.name = v.name
 );

INSERT INTO payroll_components
  (company_id, code, name_ar, name_en, type, calculation_method, default_amount,
   affects_gross_salary, affects_tax, affects_social_insurance, is_active)
SELECT c.company_id, v.code, v.name_ar, v.name_en, v.component_type, v.calculation_method,
       v.default_amount, v.affects_gross, v.affects_tax, v.affects_insurance, TRUE
  FROM _maghz_default_seed_company c
 CROSS JOIN (VALUES
   ('BAS', 'الراتب الأساسي', 'Basic Salary', 'earning', 'fixed', 0::numeric, TRUE, TRUE, FALSE),
   ('HOU', 'بدل الساعات الإضافية', 'Overtime Allowance', 'earning', 'fixed', 150000::numeric, TRUE, FALSE, FALSE),
   ('TRN', 'بدل المواصلات', 'Transport Allowance', 'earning', 'fixed', 50000::numeric, TRUE, FALSE, FALSE),
   ('TAX', 'ضريبة الدخل', 'Income Tax', 'tax', 'formula', 0::numeric, FALSE, TRUE, FALSE),
   ('INS', 'التأمينات الاجتماعية', 'Social Insurance', 'deduction', 'percentage', 9::numeric, FALSE, FALSE, TRUE)
 ) AS v(code, name_ar, name_en, component_type, calculation_method, default_amount,
        affects_gross, affects_tax, affects_insurance)
 WHERE NOT EXISTS (
   SELECT 1 FROM payroll_components x
    WHERE x.company_id = c.company_id AND x.code = v.code
 );

INSERT INTO document_sequences
  (company_id, document_type, prefix, suffix, starting_number, current_number,
   increment_step, padding_length, year_reset, is_active)
SELECT c.company_id, v.document_type, v.prefix, '', 1, 0, 1, v.padding_length, FALSE, TRUE
  FROM _maghz_default_seed_company c
 CROSS JOIN (VALUES
   ('sales_invoice', 'INV-', 6),
   ('pos_receipt', 'POS-', 6),
   ('sales_return', 'SRT-', 4),
   ('quotation', 'QOT-', 4),
   ('purchase_order', 'PO-', 6),
   ('purchase_invoice', 'PINV-', 4),
   ('purchase_return', 'PRT-', 4),
   ('journal_voucher', 'JV-', 7),
   ('receipt_voucher', 'RV-', 6),
   ('payment_voucher', 'PV-', 6),
   ('work_order', 'WO-', 4),
   ('bom', 'BOM-', 0),
   ('payroll_run', 'PAY-', 6),
   ('product', 'PRD-', 0),
   ('warehouse', 'WH-', 0),
   ('stock_adjustment', 'ADJ-', 6),
   ('inventory_transfer', 'TRF-', 6),
   ('customer', 'CUS-', 5),
   ('supplier', 'SUP-', 4),
   ('employee', 'EMP-', 4),
   ('fixed_asset', 'FA-', 4)
 ) AS v(document_type, prefix, padding_length)
 WHERE NOT EXISTS (
   SELECT 1 FROM document_sequences x
    WHERE x.company_id = c.company_id AND x.document_type = v.document_type
 );

INSERT INTO roles (company_id, name, description, permissions, is_system)
SELECT c.company_id, v.name, v.description, v.permissions, TRUE
  FROM _maghz_default_seed_company c
 CROSS JOIN (VALUES
   ('admin', 'مدير النظام — صلاحيات كاملة على جميع الوحدات', '["*"]'),
   ('manager', 'مدير — إدارة العمليات اليومية دون إعدادات النظام',
    '["core.view","accounting.view","accounting.create","accounting.edit","accounting.post","inventory.view","inventory.create","inventory.edit","inventory.post","sales.view","sales.create","sales.edit","sales.post","pos.view","pos.create","pos.post","purchases.view","purchases.create","purchases.edit","purchases.post","manufacturing.view","manufacturing.create","manufacturing.edit","manufacturing.post","hr.view","hr.create","hr.edit","hr.post","crm.view","crm.create","crm.edit","reports.view","reports.export","settings.view","ai.use"]'),
   ('accountant', 'محاسب — العمليات المحاسبية والمالية والتقارير',
    '["core.view","accounting.view","accounting.create","accounting.edit","accounting.post","inventory.view","inventory.post","sales.view","sales.create","sales.edit","purchases.view","purchases.create","purchases.edit","purchases.post","manufacturing.view","reports.view","reports.export","ai.use"]'),
   ('sales_rep', 'مندوب مبيعات — المبيعات وخدمة العملاء — سجلاته الخاصة فقط',
    '["sales.own","sales.create","sales.edit","pos.own","pos.create","pos.post","inventory.own","crm.own","crm.create","crm.edit","reports.view","ai.use"]'),
   ('viewer', 'مطلع — عرض فقط دون تعديل أو إنشاء',
    '["core.view","accounting.view","inventory.view","sales.view","purchases.view","manufacturing.view","pos.view","reports.view"]'),
   ('مدير النظام', 'مدير النظام — صلاحيات كاملة', '["all"]')
 ) AS v(name, description, permissions)
 WHERE NOT EXISTS (
   SELECT 1 FROM roles x
    WHERE x.company_id = c.company_id AND lower(x.name) = lower(v.name)
 );

COMMIT;
