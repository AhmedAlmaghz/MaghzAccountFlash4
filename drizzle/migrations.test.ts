import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';

/**
 * Schema contract tests — unified squashed baseline.
 *
 * The project keeps ONE idempotent baseline (0000_init.sql): the squash of the
 * original 0000–0042 migration chain, plus small additive migrations
 * (0001_asset_periods.sql, …) for later schema work. Every additive file is
 * idempotent (IF NOT EXISTS / guarded DO blocks / WHERE NOT EXISTS) and
 * registered in the PGlite MIGRATIONS list, so Electron, browser and e2e
 * all converge on the same schema.
 *
 * These tests enforce the contract so future schema work stays safe:
 *   1. The migration files match the journal; every file is PGlite-registered.
 *   2. The baseline contains every business table and critical column.
 *   3. Hand-maintained performance/partial indexes are present.
 *   4. The cascade/restrict/set-null decisions from migrations 0038–0042
 *      survive in the baseline, and the Drizzle schema mirrors them.
 *   5. The file stays replayable (statement breakpoints + IF NOT EXISTS
 *      conventions — the runner and PGlite add existence guards at load time).
 */

const MIGRATIONS_DIR = join(process.cwd(), 'drizzle');
const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
const baselineFile = '0000_init.sql';
const sql = readFileSync(join(MIGRATIONS_DIR, baselineFile), 'utf-8');

describe('Migration layout: squashed baseline + additive migrations', () => {
  it('the baseline plus additive migrations only', () => {
    expect(files).toEqual([
      baselineFile,
      '0001_asset_periods.sql',
      '0002_products_opening_date.sql',
      '0003_sessions.sql',
      '0004_doc_version_columns.sql',
      '0005_document_number_uniques.sql',
      '0006_audit_session_id.sql',
      '0007_remove_line_discount_vat.sql',
      '0008_pos_checkout_repair.sql',
      '0009_paper_reference.sql',
      '0010_returns_currency.sql',
      '0011_stock_adjustment_lines.sql',
      '0012_idempotency_keys.sql',
      '0013_purchase_invoice_idempotency.sql',
      '0014_ai_usage_log.sql',
      '0015_ai_batch_queue_v2.sql',
      '0016_ai_batch_post_intent.sql',
      '0017_numbering_year_reset_and_uniques.sql',
      '0018_soft_delete_documents.sql',
      '0019_analytics_views.sql',
      '0020_analytics_aggregates.sql',
      '0021_journal_source_link.sql',
      '0022_party_dimension.sql',
    ]);
  });

  it('journal mirrors the migration files in order', () => {
    const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8'));
    // Keep this in lock-step with the files list above: a journal that lags the
    // checkout is how 0010–0012 shipped without ever being applied.
    expect(journal.entries).toHaveLength(files.length);
    files.forEach((f, i) => {
      const tag = f.replace(/\.sql$/, '');
      expect(journal.entries[i].tag, `journal entry ${i}`).toBe(tag);
      expect(journal.entries[i].idx, `journal idx ${i}`).toBe(i);
    });
    expect(journal.dialect).toBe('postgresql');
    // Snapshot must exist for future drizzle-kit generate diffs.
    expect(existsSync(join(MIGRATIONS_DIR, 'meta', '0000_snapshot.json'))).toBe(true);
  });

  it('baseline is non-trivial in size (>40KB of DDL)', () => {
    expect(sql.length).toBeGreaterThan(40_000);
  });

  it('retired tables stay retired (banks 0002; crm_activities + calls 0015)', () => {
    for (const t of ['banks', 'crm_activities', 'calls']) {
      expect(sql).not.toMatch(new RegExp(`CREATE TABLE (IF NOT EXISTS )?"${t}"`));
    }
    // the unified baseline must also carry no trace of the retired columns
    expect(sql).not.toMatch(/bank_account_id/);
  });

  it('statement count is exact (69 tables + 232 FKs + 48 indexes = 349 breakpoints)', () => {
    expect((sql.match(/CREATE TABLE /g) ?? []).length).toBe(69);
    expect((sql.match(/ALTER TABLE "[^"]+" ADD CONSTRAINT/g) ?? []).length).toBe(232);
    expect((sql.match(/CREATE (UNIQUE )?INDEX/g) ?? []).length).toBe(48);
    expect((sql.match(/--> statement-breakpoint/g) ?? []).length).toBe(349);
  });

  it('every statement is breakpoint-terminated (runner/PGlite split on the marker)', () => {
    const statements = sql.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean);
    expect(statements).toHaveLength(349);
    for (const stmt of statements) {
      expect(stmt.endsWith(';'), `statement without trailing ;: ${stmt.slice(0, 60)}`).toBe(true);
    }
  });

  it('stays replay-safe: indexes are IF NOT EXISTS, FK guards come from the runner', () => {
    // baseline convention (mirrored by the original file): bare CREATE TABLE +
    // bare ADD CONSTRAINT — normalizeIdempotent() adds the guards at load time
    // in BOTH electron/migrationRunner.js and pgliteAdapter.ts. The file itself
    // must therefore carry no hand-inlined DO blocks…
    expect(sql).not.toMatch(/DO \$\$/);
    // …while every index is already IF NOT EXISTS on disk.
    const all = sql.match(/CREATE (UNIQUE )?INDEX/g) ?? [];
    const guarded = sql.match(/CREATE (UNIQUE )?INDEX IF NOT EXISTS/g) ?? [];
    expect(all.length).toBe(48);
    expect(guarded.length).toBe(all.length);
  });

  it('PGlite ships the baseline plus registered additive migrations', () => {
    const pglite = readFileSync(join(process.cwd(), 'src/core/database/adapters/pgliteAdapter.ts'), 'utf8');
    expect(pglite).toMatch(/import schemaInit from '@root\/drizzle\/0000_init\.sql\?raw'/);
    expect(pglite).toMatch(/\{ name: '0000_init', sql: schemaInit \}/);
    expect(pglite).toMatch(/0001_asset_periods\.sql\?raw/);
    expect(pglite).toMatch(/\{ name: '0001_asset_periods', sql: schemaAssetPeriods \}/);
    expect(pglite).toMatch(/0003_sessions\.sql\?raw/);
    expect(pglite).toMatch(/\{ name: '0003_sessions', sql: schemaSessions \}/);
    expect(pglite).toMatch(/0004_doc_version_columns\.sql\?raw/);
    expect(pglite).toMatch(/\{ name: '0004_doc_version_columns', sql: schemaDocVersionColumns \}/);
    expect(pglite).toMatch(/0005_document_number_uniques\.sql\?raw/);
    expect(pglite).toMatch(/\{ name: '0005_document_number_uniques', sql: schemaNumberUniques \}/);
    expect(pglite).toMatch(/0006_audit_session_id\.sql\?raw/);
    expect(pglite).toMatch(/\{ name: '0006_audit_session_id', sql: schemaAuditSessionId \}/);
  });

  it('every drizzle/*.sql file is registered in PGlite (no orphan migration)', () => {
    const pglite = readFileSync(join(process.cwd(), 'src/core/database/adapters/pgliteAdapter.ts'), 'utf8');
    for (const f of files) {
      const name = f.replace(/\.sql$/, '');
      expect(pglite).toContain(`'${name}'`);
    }
  });

  it('both engines register the SAME migration set (Electron is glob-driven, PGlite is not)', () => {
    // electron/migrationRunner.js replays every drizzle/*.sql on disk, so its
    // set is implicit. pgliteAdapter.ts imports each file EXPLICITLY — the one
    // place a new migration can be forgotten. 0012 was: the tables got no
    // idempotency_key, every write naming it failed with 42703, and the user
    // saw only "خطأ في قاعدة البيانات". Pin the two sets together.
    const pglite = readFileSync(join(process.cwd(), 'src/core/database/adapters/pgliteAdapter.ts'), 'utf8');
    const registered = [...pglite.matchAll(/\{ name: '([0-9]{4}_[a-z0-9_]+)', sql: schema\w+ \}/g)].map((m) => m[1]);
    const onDisk = files.map((f) => f.replace(/\.sql$/, ''));
    expect(registered).toEqual(onDisk);

    // …and every registered migration must be importable, or the bundle breaks.
    for (const name of registered) {
      expect(pglite).toContain(`@root/drizzle/${name}.sql?raw`);
    }
  });

  it('0012 idempotency columns are added by an additive migration, not assumed', () => {
    const sql12 = readFileSync(join(MIGRATIONS_DIR, '0012_idempotency_keys.sql'), 'utf-8');
    for (const t of ['sales_invoices', 'receipt_vouchers', 'payment_vouchers']) {
      expect(sql12).toMatch(new RegExp(`ALTER TABLE ${t}\\s+ADD COLUMN IF NOT EXISTS idempotency_key varchar\\(200\\)`));
      expect(sql12).toMatch(new RegExp(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${t}_idempotency_key`));
    }
    // The index is PARTIAL — every ON CONFLICT targeting it must repeat the
    // predicate, or Postgres raises 42P10.
    expect(sql12).toMatch(/WHERE idempotency_key IS NOT NULL/);
  });
});

describe('0001_asset_periods: additive, idempotent, scoped', () => {
  const sql1 = readFileSync(join(MIGRATIONS_DIR, '0001_asset_periods.sql'), 'utf-8');

  it('adds the five operational columns to fixed_assets', () => {
    for (const c of ['"location"', '"custodian"', '"serial_number"', '"warranty_expiry"', '"notes"']) {
      expect(sql1).toContain(`ADD COLUMN IF NOT EXISTS ${c}`);
    }
  });

  it('adds period_type to accounting_periods with an annual default', () => {
    expect(sql1).toContain(`ADD COLUMN IF NOT EXISTS "period_type"`);
    expect(sql1).toContain(`DEFAULT 'annual'`);
  });

  it('swaps the yearly unique for a range unique (sub-periods need it)', () => {
    expect(sql1).toContain(`DROP CONSTRAINT "uq_accounting_periods_year"`);
    expect(sql1).toContain(`ADD CONSTRAINT "uq_accounting_periods_range" UNIQUE("company_id","start_date","end_date")`);
  });

  it('widens the status check to the soft-close state', () => {
    expect(sql1).toContain(`'open','soft_closed','closed'`);
  });

  it('seeds 41902 + its default key per company, idempotently', () => {
    expect(sql1).toContain(`'41902'`);
    expect(sql1).toContain(`'default_asset_disposal_gain'`);
    expect(sql1).toContain(`WHERE NOT EXISTS`);
  });

  it('every statement is breakpoint-terminated and guarded', () => {
    const statements = sql1.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean);
    expect(statements.length).toBeGreaterThan(5);
    for (const stmt of statements) {
      expect(stmt.endsWith(';'), `statement without trailing ;: ${stmt.slice(0, 60)}`).toBe(true);
    }
    // No bare ADD COLUMN / ADD CONSTRAINT outside a guard.
    expect(sql1).not.toMatch(/ADD COLUMN "(location|custodian|serial_number|warranty_expiry|notes|period_type)" varchar[^;]*;/);
  });
});

describe('0003_sessions: sessions table (multi-user)', () => {
  const sql3 = readFileSync(join(MIGRATIONS_DIR, '0003_sessions.sql'), 'utf-8');

  it('creates sessions table with token PK + cascade from users', () => {
    expect(sql3).toMatch(/CREATE TABLE IF NOT EXISTS sessions \(/);
    expect(sql3).toMatch(/token uuid PRIMARY KEY/);
    expect(sql3).toMatch(/REFERENCES users\(id\) ON DELETE CASCADE/);
  });

  it('has partial unique index on (company_id, user_id) for active sessions', () => {
    expect(sql3).toMatch(/idx_sessions_active.*WHERE revoked_at IS NULL/);
  });

  it('is registered in the PGlite migration list', () => {
    const pglite = readFileSync(
      join(process.cwd(), 'src/core/database/adapters/pgliteAdapter.ts'),
      'utf8',
    );
    expect(pglite).toMatch(/0003_sessions\.sql\?raw/);
    expect(pglite).toMatch(/\{ name: '0003_sessions', sql: schemaSessions \}/);
  });
});

describe('0004_doc_version_columns: optimistic concurrency', () => {
  const sql4 = readFileSync(join(MIGRATIONS_DIR, '0004_doc_version_columns.sql'), 'utf-8');

  it('adds doc_version to the 13 document tables', () => {
    for (const t of ['sales_invoices', 'sales_invoice_lines', 'quotations', 'quotation_lines', 'sales_returns', 'sales_return_lines', 'purchase_invoices', 'purchase_invoice_lines', 'purchase_orders', 'purchase_order_lines', 'purchase_returns', 'purchase_return_lines', 'journal_entries']) {
      expect(sql4).toMatch(new RegExp(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS doc_version integer NOT NULL DEFAULT 1`));
    }
  });

  it('is registered in the PGlite migration list', () => {
    const pglite = readFileSync(
      join(process.cwd(), 'src/core/database/adapters/pgliteAdapter.ts'),
      'utf8',
    );
    expect(pglite).toMatch(/0004_doc_version_columns\.sql\?raw/);
    expect(pglite).toMatch(/\{ name: '0004_doc_version_columns', sql: schemaDocVersionColumns \}/);
  });
});

describe('0005_document_number_uniques: hard-unique document numbers (Phase 3)', () => {
  const sql5 = readFileSync(join(MIGRATIONS_DIR, '0005_document_number_uniques.sql'), 'utf-8');

  it('adds UNIQUE (company_id, number) on the 12 document tables', () => {
    const constraints = [
      'sales_invoices:uq_sales_invoices_company_invoice_number',
      'quotations:uq_quotations_company_quotation_number',
      'sales_returns:uq_sales_returns_company_return_number',
      'purchase_invoices:uq_purchase_invoices_company_invoice_number',
      'purchase_orders:uq_purchase_orders_company_order_number',
      'purchase_returns:uq_purchase_returns_company_return_number',
      'work_orders:uq_work_orders_company_order_number',
      'payroll_runs:uq_payroll_runs_company_run_number',
      'receipt_vouchers:uq_receipt_vouchers_company_voucher_number',
      'payment_vouchers:uq_payment_vouchers_company_voucher_number',
      'customers:uq_customers_company_code',
      'suppliers:uq_suppliers_company_code',
    ];
    for (const row of constraints) {
      const [table, name] = row.split(':');
      expect(sql5).toMatch(new RegExp(`ALTER TABLE ${table} ADD CONSTRAINT ${name} UNIQUE`));
    }
  });

  it('adds UNIQUE (company_id, document_type) on document_sequences', () => {
    expect(sql5).toMatch(/uq_document_sequences_company_document_type/);
    expect(sql5).toMatch(/ALTER TABLE document_sequences ADD CONSTRAINT uq_document_sequences_company_document_type UNIQUE/);
  });

  it('dedupes existing duplicates before adding the UNIQUE constraints', () => {
    expect((sql5.match(/DELETE FROM sales_invoices WHERE id IN/g) || []).length).toBe(1);
    expect((sql5.match(/DELETE FROM customers WHERE id IN/g) || []).length).toBe(1);
    expect((sql5.match(/ROW_NUMBER\(\) OVER \(PARTITION BY company_id, invoice_number ORDER BY id\)/g) || []).length).toBeGreaterThan(0);
  });

  it('is idempotent (pg_constraint guards around ALTERs, IF EXISTS around dedupes)', () => {
    expect(sql5).toMatch(/pg_constraint/);
    // No bare ADD CONSTRAINT without a guard.
    expect((sql5.match(/ADD CONSTRAINT/g) || []).length).toBe((sql5.match(/pg_constraint/g) || []).length);
  });

  it('is registered in the PGlite migration list', () => {
    const pglite = readFileSync(
      join(process.cwd(), 'src/core/database/adapters/pgliteAdapter.ts'),
      'utf8',
    );
    expect(pglite).toMatch(/0005_document_number_uniques\.sql\?raw/);
    expect(pglite).toMatch(/\{ name: '0005_document_number_uniques', sql: schemaNumberUniques \}/);
  });
});

describe('0006_audit_session_id: audit_logs.session_id (Phase 5)', () => {
  const sql6 = readFileSync(join(MIGRATIONS_DIR, '0006_audit_session_id.sql'), 'utf-8');

  it('adds audit_logs.session_id uuid column', () => {
    expect(sql6).toMatch(/ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS session_id uuid;/);
  });

  it('adds FK to sessions(token) ON DELETE SET NULL', () => {
    expect(sql6).toMatch(/audit_logs_session_id_fk/);
    expect(sql6).toMatch(/REFERENCES sessions\(token\) ON DELETE SET NULL/);
  });

  it('is registered in the PGlite migration list', () => {
    const pglite = readFileSync(
      join(process.cwd(), 'src/core/database/adapters/pgliteAdapter.ts'),
      'utf8',
    );
    expect(pglite).toMatch(/0006_audit_session_id\.sql\?raw/);
    expect(pglite).toMatch(/\{ name: '0006_audit_session_id', sql: schemaAuditSessionId \}/);
  });
});

describe('0002_products_opening_date: additive and idempotent', () => {
  const sql2 = readFileSync(join(MIGRATIONS_DIR, '0002_products_opening_date.sql'), 'utf-8');

  it('adds opening_date to products, guarded by IF NOT EXISTS', () => {
    expect(sql2).toMatch(
      /ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "opening_date" date;/,
    );
  });

  it('is registered in the PGlite migration list', () => {
    const pglite = readFileSync(
      join(process.cwd(), 'src/core/database/adapters/pgliteAdapter.ts'),
      'utf8',
    );
    expect(pglite).toMatch(/0002_products_opening_date\.sql\?raw/);
    expect(pglite).toMatch(/\{ name: '0002_products_opening_date', sql: schemaProductsOpeningDate \}/);
  });

  it('Drizzle schema mirrors the column', () => {
    const schema = readFileSync(
      join(process.cwd(), 'src/core/database/schema/inventory.ts'),
      'utf8',
    );
    expect(schema).toMatch(/openingDate:\s*date\('opening_date'\)/);
  });
});

describe('Baseline covers all core business tables', () => {
  const TABLES = [
    // core
    'companies', 'branches', 'users', 'roles', 'currencies', 'settings',
    'product_types', 'units', 'cash_boxes', 'cost_centers',
    'default_accounts', 'document_sequences', 'vat_settings',
    // accounting
    'accounts', 'transactions', 'journal_entries', 'accounting_periods', 'fixed_assets',
    // sales
    'customers', 'sales_invoices', 'sales_invoice_lines', 'quotations',
    'quotation_lines', 'sales_returns', 'sales_return_lines', 'receipt_vouchers',
    // purchases
    'suppliers', 'purchase_invoices', 'purchase_invoice_lines',
    'purchase_orders', 'purchase_order_lines', 'purchase_returns',
    'purchase_return_lines', 'payment_vouchers',
    // inventory
    'products', 'product_categories', 'product_product_categories',
    'warehouses', 'stock', 'stock_movements', 'stock_adjustments',
    'product_units', 'inventory_layers',
    // manufacturing
    'boms', 'bom_lines', 'work_orders', 'work_order_consumptions',
    // hr
    'employees', 'departments', 'attendance', 'payroll_runs',
    'payroll_lines', 'leaves', 'end_of_service', 'payroll_components',
    // crm
    'leads', 'opportunities', 'tasks', 'activities',
    // warehouse transfers
    'warehouse_transfers', 'warehouse_transfer_lines',
    // tax (SQL-only table — intentionally not in the Drizzle schema)
    'tax_periods',
    // system / audit / ai
    'audit_logs', 'ai_chat_sessions', 'ai_chat_messages',
    'ai_job_batches', 'ai_job_items',
    // pos
    'pos_shifts', 'pos_payments',
  ];

  it('the list is complete (no missing, no typo)', () => {
    expect(TABLES).toHaveLength(69);
    const created = [...sql.matchAll(/CREATE TABLE "([a-z_0-9]+)"/g)].map((m) => m[1]);
    expect(created).toHaveLength(69);
    expect(TABLES.filter((t) => !created.includes(t))).toEqual([]);
  });

  for (const t of TABLES) {
    it(`creates table "${t}"`, () => {
      const re = new RegExp(`CREATE TABLE (IF NOT EXISTS )?"${t}"`);
      expect(sql).toMatch(re);
    });
  }
});

describe('Baseline includes critical feature columns', () => {
  const CASES: Array<[string, RegExp]> = [
    // multi-currency
    ['invoices currency_code', /"currency_code" varchar\(3\)/],
    ['invoices exchange_rate', /"exchange_rate" numeric/],
    // payment allocation
    ['receipt_vouchers.invoice_id', /"invoice_id" uuid/],
    ['payment_vouchers.invoice_id', /"invoice_id" uuid/],
    ['amount_applied', /"amount_applied"/],
    ['base_currency_applied', /"base_currency_applied"/],
    // attachments
    ['sales_invoices.attachments jsonb', /"attachments" jsonb DEFAULT '\[\]'::jsonb NOT NULL/],
    // opening balances (0013 dates)
    ['customers.opening_balance', /"opening_balance"/],
    ['accounts.opening_amount', /"opening_amount"/],
    ['accounts.opening_direction', /"opening_direction"/],
    ['opening_date on 4 party tables', /"opening_date" date/],
    ['products.opening_stock_qty', /"opening_stock_qty"/],
    ['products.opening_warehouse_id', /"opening_warehouse_id"/],
    // hr extras
    ['employees.photo_url', /"photo_url"/],
    ['attendance.check_in nullable (0016)', /"check_in" timestamp,\n/],
    // manufacturing
    ['work_order_consumptions.actual_unit_cost', /"actual_unit_cost"/],
    ['work_orders.supervisor_id', /"supervisor_id" uuid/],
    // payment type
    ['sales_invoices.payment_type', /"payment_type"/],
    // POS (0027)
    ['sales_invoices.is_pos', /"is_pos" boolean DEFAULT false NOT NULL/],
    ['sales_invoices.shift_id', /"shift_id" uuid/],
    // inventory valuation (0032)
    ['products.standard_cost', /"standard_cost" numeric\(18, 4\)/],
    ['sales_invoice_lines.unit_cost NOT NULL DEFAULT 0', /"unit_cost" numeric\(18, 4\) DEFAULT 0 NOT NULL/],
    // FX revaluation (0033)
    ['sales_invoices.last_reval_rate', /"last_reval_rate" numeric\(18, 6\)/],
    ['purchase_invoices.last_reval_rate', /"last_reval_rate" numeric\(18, 6\)/],
    // multi-unit products (0021)
    ['product_units.factor', /"factor" numeric\(18, 6\) DEFAULT 1 NOT NULL/],
    ['product_units.is_base', /"is_base" boolean DEFAULT false NOT NULL/],
    // AI queue (0022/0024/0025/0028)
    ['ai_job_items.idempotency_key', /"idempotency_key" varchar\(200\)/],
    ['ai_job_items.label', /"label" varchar\(200\)/],
    ['ai_job_items.ref', /"ref" varchar\(100\)/],
    ['ai_job_items.result_data', /"result_data" jsonb/],
    ['ai_job_items.claimed_by', /"claimed_by" varchar\(64\)/],
    ['ai_job_items.claim_expires_at', /"claim_expires_at" timestamp with time zone/],
    ['ai_chat_messages.attachments', /"attachments" jsonb DEFAULT '\[\]'::jsonb NOT NULL/],
    // tax periods (0034 — multi-country VAT)
    ['tax_periods.country_code', /"country_code" varchar\(2\) DEFAULT 'YE' NOT NULL/],
    ['tax_periods.period_type', /"period_type" varchar\(20\) DEFAULT 'manual' NOT NULL/],
    ['tax_periods.filed_at', /"filed_at" timestamp with time zone/],
    // accounting periods + fixed assets (0035)
    ['accounting_periods.year', /"year" integer/],
    ['fixed_assets.accumulated_depreciation', /"accumulated_depreciation" numeric/],
    // inventory layers (0032)
    ['inventory_layers.qty_remaining', /"qty_remaining" numeric\(18, 4\) DEFAULT 0 NOT NULL/],
  ];

  for (const [name, re] of CASES) {
    it(`has ${name}`, () => {
      expect(sql).toMatch(re);
    });
  }

  it('0041 relaxed audit_logs.user_id (nullable — survives on the baseline)', () => {
    const block = /CREATE TABLE "audit_logs" \(([\s\S]*?)\n\);/.exec(sql)?.[1] ?? '';
    expect(block).toMatch(/"user_id" uuid,\n/);
    expect(block).not.toMatch(/"user_id" uuid NOT NULL/);
  });
});

describe('Baseline includes hand-maintained performance/partial indexes', () => {
  it('journal_entries composite index (company_id, account_id)', () => {
    expect(sql).toMatch(
      /idx_journal_entries_company_id" ON "journal_entries" \(company_id, account_id\)/
    );
  });

  it('partial invoice indexes on both voucher tables', () => {
    expect(sql).toMatch(
      /idx_receipt_vouchers_invoice" ON "receipt_vouchers" \(company_id, invoice_id\)\s*WHERE \(invoice_id IS NOT NULL\)/
    );
    expect(sql).toMatch(
      /idx_payment_vouchers_invoice" ON "payment_vouchers" \(company_id, invoice_id\)\s*WHERE \(invoice_id IS NOT NULL\)/
    );
  });

  it('attachments expression index', () => {
    expect(sql).toMatch(/idx_sales_invoices_attachments" ON "sales_invoices" \(\(attachments IS NOT NULL\)\)/);
  });

  it('stock one-row-per-product-warehouse unique index (0026)', () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS "stock_company_product_warehouse_uidx" ON "stock" \(company_id, product_id, warehouse_id\)/
    );
  });

  it('one open shift per cashier per company (0027)', () => {
    expect(sql).toMatch(
      /uq_pos_shifts_open_per_user" ON "pos_shifts" \(company_id, user_id\) WHERE/
    );
  });

  it('payroll period uniqueness applies to live periods only (0014)', () => {
    expect(sql).toMatch(
      /uq_payroll_runs_period" ON "payroll_runs" \(company_id, month, year\) WHERE/
    );
  });

  it('AI queue claim-lease + queued pick indexes (0022/0028)', () => {
    expect(sql).toMatch(/idx_ai_job_items_lease" ON "ai_job_items" \(batch_id, status, claim_expires_at\) WHERE/);
    expect(sql).toMatch(/idx_ai_job_items_queued" ON "ai_job_items" \(batch_id, seq\) WHERE/);
  });

  // Phase-23 queue v2 (migration 0015 — additive file, not the baseline):
  // draft status + completeness columns + materialized dependency edges.
  // Phase-24 (migration 0016): persisted posting intent on the batch row.
  it('0017 adds year-aware numbering + config OCC + the four missed code uniques (no dedupe deletes)', () => {
    const m0017 = readFileSync(join(MIGRATIONS_DIR, '0017_numbering_year_reset_and_uniques.sql'), 'utf-8');
    expect(m0017).toMatch(/ADD COLUMN IF NOT EXISTS period_year integer/);
    expect(m0017).toMatch(/ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1/);
    expect(m0017).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uq_products_company_code/);
    expect(m0017).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uq_employees_company_number/);
    expect(m0017).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_adjustments_company_number/);
    expect(m0017).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uq_warehouse_transfers_company_number/);
    // Deliberate: fail loudly on duplicates instead of 0005-style deletes.
    expect(m0017).not.toMatch(/^\s*DELETE FROM/m);
  });

  it('0016 adds ai_job_batches.post_requested (nullable, fail-closed)', () => {
    const m0016 = readFileSync(join(MIGRATIONS_DIR, '0016_ai_batch_post_intent.sql'), 'utf-8');
    expect(m0016).toMatch(/ADD COLUMN IF NOT EXISTS post_requested boolean/);
    expect(m0016).not.toMatch(/post_requested boolean NOT NULL/);
  });

  it('0018 adds soft-delete columns + reason CHECKs + partial indexes to the 8 document tables', () => {
    const m0018 = readFileSync(join(MIGRATIONS_DIR, '0018_soft_delete_documents.sql'), 'utf-8');
    for (const t of ['transactions', 'receipt_vouchers', 'payment_vouchers', 'sales_invoices', 'purchase_invoices', 'sales_returns', 'purchase_returns', 'work_orders']) {
      expect(m0018).toMatch(new RegExp(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS deleted_at timestamp with time zone`));
      expect(m0018).toMatch(new RegExp(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS deleted_by uuid`));
      expect(m0018).toMatch(new RegExp(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS deleted_reason text`));
      expect(m0018).toMatch(new RegExp(`ADD CONSTRAINT ${t}_deleted_reason_chk`));
      expect(m0018).toMatch(new RegExp(`CREATE INDEX IF NOT EXISTS idx_${t}_deleted .* WHERE deleted_at IS NOT NULL`));
    }
    // No physical deletes in the soft-delete migration.
    expect(m0018).not.toMatch(/^\s*DELETE FROM/m);
  });

  it('0015 adds draft status, expected_count, request_hash, sealed_at', () => {
    const m0015 = readFileSync(join(MIGRATIONS_DIR, '0015_ai_batch_queue_v2.sql'), 'utf-8');
    expect(m0015).toMatch(/ADD COLUMN IF NOT EXISTS expected_count integer/);
    expect(m0015).toMatch(/ADD COLUMN IF NOT EXISTS request_hash varchar\(64\)/);
    expect(m0015).toMatch(/ADD COLUMN IF NOT EXISTS sealed_at timestamp with time zone/);
    expect(m0015).toMatch(/'draft', 'pending', 'running', 'paused', 'done', 'partial', 'cancelled'/);
    expect(m0015).toMatch(/CREATE TABLE IF NOT EXISTS ai_job_item_deps/);
    expect(m0015).toMatch(/idx_ai_job_items_done_key/);
    expect(m0015).toMatch(/idx_ai_job_batches_request_hash/);
  });

  it('product_units one-base/default-per-product partial uniques (0021)', () => {
    for (const idx of ['uq_product_units_base', 'uq_product_units_default_sale', 'uq_product_units_default_purchase']) {
      expect(sql).toMatch(new RegExp(`${idx}" ON "product_units" \\(product_id\\) WHERE`));
    }
  });

  it('work-order batch uniqueness only when set (0004 era)', () => {
    expect(sql).toMatch(
      /idx_work_orders_company_batch" ON "work_orders" \(company_id, batch_number\) WHERE \(batch_number IS NOT NULL\)/
    );
  });

  it('FIFO layers partial index (0032)', () => {
    expect(sql).toMatch(/idx_layers_fifo_order" ON "inventory_layers" \(company_id, product_id, received_date, created_at\) WHERE/);
  });
});

describe('FK integrity spot-checks (baseline + the 0038–0042 hardening)', () => {
  it('invoice lines cascade from their invoices', () => {
    expect(sql).toMatch(
      /ALTER TABLE "sales_invoice_lines" ADD CONSTRAINT "sales_invoice_lines_invoice_id_sales_invoices_id_fk" FOREIGN KEY \("invoice_id"\) REFERENCES "public"\."sales_invoices"\("id"\) ON DELETE cascade ON UPDATE no action/
    );
    expect(sql).toMatch(
      /ALTER TABLE "purchase_invoice_lines" ADD CONSTRAINT "purchase_invoice_lines_invoice_id_purchase_invoices_id_fk" FOREIGN KEY \("invoice_id"\) REFERENCES "public"\."purchase_invoices"\("id"\) ON DELETE cascade ON UPDATE no action/
    );
  });

  it('0038: invoice-line product FKs are CASCADE (engine-level rejection of phantom products)', () => {
    expect(sql).toMatch(
      /ALTER TABLE "sales_invoice_lines" ADD CONSTRAINT "sales_invoice_lines_product_id_products_id_fk" FOREIGN KEY \("product_id"\) REFERENCES "public"\."products"\("id"\) ON DELETE cascade ON UPDATE no action/
    );
    expect(sql).toMatch(
      /ALTER TABLE "purchase_invoice_lines" ADD CONSTRAINT "purchase_invoice_lines_product_id_products_id_fk" FOREIGN KEY \("product_id"\) REFERENCES "public"\."products"\("id"\) ON DELETE cascade ON UPDATE no action/
    );
  });

  it('0039: a party that owns documents is never cascaded away (RESTRICT)', () => {
    for (const con of [
      'sales_invoices_customer_id_customers_fk',
      'purchase_invoices_supplier_id_suppliers_fk',
      'receipt_vouchers_customer_id_customers_fk',
      'payment_vouchers_supplier_id_suppliers_fk',
    ]) {
      expect(sql).toMatch(new RegExp(`ADD CONSTRAINT "${con}"[\\s\\S]*?ON DELETE restrict ON UPDATE no action`));
    }
  });

  it('0040: a warehouse holding inventory is never cascaded away (RESTRICT)', () => {
    for (const con of [
      'stock_warehouse_id_warehouses_fk',
      'stock_movements_warehouse_id_warehouses_fk',
      'stock_adjustments_warehouse_id_warehouses_fk',
      'warehouse_transfers_from_warehouse_id_warehouses_fk',
      'warehouse_transfers_to_warehouse_id_warehouses_fk',
    ]) {
      expect(sql).toMatch(new RegExp(`ADD CONSTRAINT "${con}"[\\s\\S]*?ON DELETE restrict ON UPDATE no action`));
    }
  });

  it('0041: production references RESTRICT, audit attribution is SET NULL', () => {
    expect(sql).toMatch(
      /ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_user_id_users_fk" FOREIGN KEY \("user_id"\) REFERENCES "public"\."users"\("id"\) ON DELETE set null ON UPDATE no action/
    );
    for (const con of ['work_orders_product_id_products_fk', 'boms_product_id_products_fk']) {
      expect(sql).toMatch(new RegExp(`ADD CONSTRAINT "${con}"[\\s\\S]*?ON DELETE restrict ON UPDATE no action`));
    }
  });

  it('0042: hierarchy trees cascade from their root', () => {
    for (const con of [
      'accounts_parent_id_self_fk',
      'product_categories_parent_id_self_fk',
      'cost_centers_parent_id_self_fk',
    ]) {
      expect(sql).toMatch(new RegExp(`ADD CONSTRAINT "${con}"[\\s\\S]*?ON DELETE cascade ON UPDATE no action`));
    }
  });

  it('stock movements are company-scoped with cascade', () => {
    expect(sql).toMatch(
      /ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_company_id_companies_id_fk" FOREIGN KEY \("company_id"\) REFERENCES "public"\."companies"\("id"\) ON DELETE cascade ON UPDATE no action/
    );
  });
});

describe('Drizzle schema mirrors the key FK decisions (no SQL drift)', () => {
  it('invoice-line product references are CASCADE in Drizzle too', () => {
    const sales = readFileSync(join(process.cwd(), 'src/core/database/schema/sales.ts'), 'utf8');
    const purchases = readFileSync(join(process.cwd(), 'src/core/database/schema/purchases.ts'), 'utf8');
    const invoiceLines = /export const salesInvoiceLines = pgTable\([\s\S]*?\n\}\);/.exec(sales)?.[0] ?? '';
    const purchaseLines = /export const purchaseInvoiceLines = pgTable\([\s\S]*?\n\}\);/.exec(purchases)?.[0] ?? '';
    expect(invoiceLines).toMatch(/productId: uuid\('product_id'\)\.notNull\(\)\.references\(\(\) => products\.id, \{ onDelete: 'cascade' \}\)/);
    expect(purchaseLines).toMatch(/productId: uuid\('product_id'\)\.references\(\(\) => products\.id, \{ onDelete: 'cascade' \}\)/);
  });

  it('work-order/BOM product references are RESTRICT and audit user is SET NULL', () => {
    const mfg = readFileSync(join(process.cwd(), 'src/core/database/schema/manufacturing.ts'), 'utf8');
    const audit = readFileSync(join(process.cwd(), 'src/core/database/schema/audit.ts'), 'utf8');
    expect((mfg.match(/productId: uuid\('product_id'\)\.notNull\(\)\.references\(\(\) => products\.id, \{ onDelete: 'restrict' \}\)/g) ?? []).length).toBe(2);
    expect(audit).toMatch(/userId: uuid\('user_id'\)\.references\(\(\) => users\.id, \{ onDelete: 'set null' \}\)/);
  });

  it('the three hierarchy self-references are CASCADE in Drizzle', () => {
    const files = {
      'src/core/database/schema/accounting.ts': /parentId: uuid\('parent_id'\)\.references\(\(\): AnyPgColumn => accounts\.id, \{ onDelete: 'cascade' \}\)/,
      'src/core/database/schema/inventory.ts': /parentId: uuid\('parent_id'\)\.references\(\(\): AnyPgColumn => productCategories\.id, \{ onDelete: 'cascade' \}\)/,
      'src/core/database/schema/settings.ts': /parentId: uuid\('parent_id'\)\.references\(\(\): AnyPgColumn => costCenters\.id, \{ onDelete: 'cascade' \}\)/,
    };
    for (const [file, re] of Object.entries(files)) {
      expect(readFileSync(join(process.cwd(), file), 'utf8'), file).toMatch(re);
    }
  });
});

describe('0019 analytics detail views (Phase 1)', () => {
  const m0019 = readFileSync(join(MIGRATIONS_DIR, '0019_analytics_views.sql'), 'utf-8');

  it('creates every core detail view with CREATE OR REPLACE (idempotent)', () => {
    for (const v of [
      'v_sales_invoices_full', 'v_sales_invoice_lines_full', 'v_sales_returns_full', 'v_sales_return_lines_full',
      'v_quotations_full', 'v_quotation_lines_full',
      'v_purchase_invoices_full', 'v_purchase_invoice_lines_full', 'v_purchase_returns_full', 'v_purchase_return_lines_full',
      'v_purchase_orders_full', 'v_purchase_order_lines_full',
      'v_customers_full', 'v_suppliers_full', 'v_products_full', 'v_product_categories_full',
      'v_stock_by_warehouse', 'v_stock_movements_full', 'v_inventory_layers_full',
      'v_stock_adjustments_full', 'v_stock_adjustment_lines_full', 'v_warehouse_transfers_full', 'v_warehouse_transfer_lines_full',
      'v_accounts_full', 'v_transactions_full', 'v_journal_entries_full',
      'v_receipts_full', 'v_payments_full', 'v_cash_boxes_full', 'v_cash_box_movements',
      'v_employees_full', 'v_attendance_full', 'v_leaves_full', 'v_payroll_runs_full', 'v_payroll_lines_full',
      'v_end_of_service_full', 'v_departments_full',
      'v_pos_shifts_full', 'v_pos_payments_full',
      'v_boms_full', 'v_bom_lines_full', 'v_work_orders_full', 'v_work_order_consumptions_full',
      'v_leads_full', 'v_opportunities_full', 'v_tasks_full', 'v_activities_full',
      'v_tax_periods_full',
    ]) {
      expect(m0019, v).toMatch(new RegExp(`CREATE OR REPLACE VIEW ${v} AS`));
    }
  });

  it('no hard tenant filter inside views (callers bind company_id=$1) and no destructive DDL', () => {
    expect(m0019).not.toMatch(/DROP VIEW|DROP TABLE|TRUNCATE|DELETE FROM/);
    expect(m0019).not.toMatch(/company_id\s*=\s*'/);
  });

  it('adds the Phase-0 supporting indexes idempotently', () => {
    for (const idx of ['idx_sales_invoices_company_date', 'idx_purchase_invoices_company_supplier_date', 'idx_transactions_company_reference', 'idx_stock_movements_company_product_date']) {
      expect(m0019).toMatch(new RegExp(`CREATE INDEX IF NOT EXISTS ${idx}`));
    }
  });

  it('taxPeriods Drizzle definition mirrors the 0000 baseline (closes Phase-0 §7 drift)', () => {
    const tax = readFileSync(join(process.cwd(), 'src/core/database/schema/tax.ts'), 'utf8');
    expect(tax).toMatch(/pgTable\('tax_periods'/);
    expect(tax).toMatch(/countryCode: varchar\('country_code', \{ length: 2 \}\)/);
    expect(tax).toMatch(/periodType: varchar\('period_type', \{ length: 20 \}\)/);
    expect(tax).toMatch(/filedAt: timestamp\('filed_at'/);
  });
});

describe('0020 analytics aggregates + saved queries (Phase 2)', () => {
  const m0020 = readFileSync(join(MIGRATIONS_DIR, '0020_analytics_aggregates.sql'), 'utf-8');

  it('creates every aggregate view idempotently', () => {
    for (const v of [
      'v_account_monthly_movements', 'v_account_ledger', 'v_monthly_financial_summary',
      'v_customer_ledger', 'v_supplier_ledger', 'v_ar_aging', 'v_ap_aging',
      'v_product_performance', 'v_product_ledger',
      'v_monthly_sales_summary', 'v_monthly_purchases_summary', 'v_monthly_sales_by_product',
      'v_vat_operations', 'v_cash_box_monthly_summary', 'v_business_documents',
    ]) {
      expect(m0020, v).toMatch(new RegExp(`CREATE OR REPLACE VIEW ${v} AS`));
    }
  });

  it('saved_analytics_queries table + owner-name unique + FK cascades', () => {
    expect(m0020).toMatch(/CREATE TABLE IF NOT EXISTS saved_analytics_queries/);
    expect(m0020).toMatch(/uq_saved_queries_owner_name ON saved_analytics_queries \(company_id, owner_user_id, lower\(name\)\)/);
    expect(m0020).toMatch(/saved_analytics_queries_company_fk FOREIGN KEY \(company_id\) REFERENCES companies\(id\) ON DELETE cascade/);
    expect(m0020).toMatch(/saved_analytics_queries_owner_fk FOREIGN KEY \(owner_user_id\) REFERENCES users\(id\) ON DELETE cascade/);
    expect(m0020).toMatch(/spec jsonb NOT NULL/);
  });

  it('aggregates are posted-only (drafts/deleted excluded)', () => {
    expect(m0020).toMatch(/v_ar_aging[\s\S]*?status IN \('posted','partially_paid'\) AND i\.deleted_at IS NULL/);
    expect(m0020).toMatch(/v_vat_operations[\s\S]*?status = 'posted' AND deleted_at IS NULL/);
  });

  it('savedAnalyticsQueries Drizzle definition mirrors the SQL table', () => {
    const an = readFileSync(join(process.cwd(), 'src/core/database/schema/analytics.ts'), 'utf8');
    expect(an).toMatch(/pgTable\('saved_analytics_queries'/);
    expect(an).toMatch(/spec: jsonb\('spec'\)\.notNull\(\)/);
    expect(an).toMatch(/viewName: varchar\('view_name', \{ length: 100 \}\)\.notNull\(\)/);
  });
});

describe('0021 journal source link (Phase 5)', () => {
  const m0021 = readFileSync(join(MIGRATIONS_DIR, '0021_journal_source_link.sql'), 'utf-8');

  it('adds typed source columns + index and backfills all six document kinds idempotently', () => {
    expect(m0021).toMatch(/ADD COLUMN IF NOT EXISTS source_type varchar\(40\)/);
    expect(m0021).toMatch(/ADD COLUMN IF NOT EXISTS source_id uuid/);
    expect(m0021).toMatch(/idx_transactions_source/);
    for (const t of ['sales_invoice', 'purchase_invoice', 'sales_return', 'purchase_return', 'receipt_voucher', 'payment_voucher']) {
      expect(m0021, t).toContain(`source_type = '${t}'`);
    }
    expect(m0021).toMatch(/t\.source_id IS NULL/);
  });

  it('invoice views link source-first with reference fallback', () => {
    expect(m0021).toMatch(/t\.source_id = i\.id AND t\.source_type IN \('sales_invoice','sales_invoice_cogs'\)/);
    expect(m0021).toMatch(/t\.source_id = i\.id AND t\.source_type = 'purchase_invoice'/);
    expect(m0021).toMatch(/t\.source_id IS NULL AND t\.reference IN/);
  });

  it('transactions Drizzle schema carries the source link columns', () => {
    const acc = readFileSync(join(process.cwd(), 'src/core/database/schema/accounting.ts'), 'utf8');
    expect(acc).toMatch(/sourceType: varchar\('source_type', \{ length: 40 \}\)/);
    expect(acc).toMatch(/sourceId: uuid\('source_id'\)/);
  });
});

describe('0022 party dimension (customer/supplier/employee)', () => {
  const m0022 = readFileSync(join(MIGRATIONS_DIR, '0022_party_dimension.sql'), 'utf-8');

  it('adds party pair columns + pair checks + party indexes idempotently', () => {
    expect(m0022).toMatch(/journal_entries ADD COLUMN IF NOT EXISTS party_type varchar\(20\)/);
    expect(m0022).toMatch(/journal_entries ADD COLUMN IF NOT EXISTS party_id uuid/);
    expect(m0022).toMatch(/payment_vouchers ADD COLUMN IF NOT EXISTS party_type varchar\(20\)/);
    expect(m0022).toMatch(/payment_vouchers ADD COLUMN IF NOT EXISTS party_id uuid/);
    expect(m0022).toMatch(/je_party_pair_chk/);
    expect(m0022).toMatch(/pv_party_pair_chk/);
    expect(m0022).toMatch(/CREATE INDEX IF NOT EXISTS idx_je_party ON journal_entries \(company_id, party_type, party_id\)/);
    expect(m0022).toMatch(/CREATE INDEX IF NOT EXISTS idx_pv_party ON payment_vouchers \(company_id, party_type, party_id\)/);
  });

  it('backfills journal lines from the 0021 source link and voucher headers', () => {
    expect(m0022).toContain("t.source_type IN ('sales_invoice', 'sales_invoice_cogs')");
    for (const t of ['sales_return', 'receipt_voucher', 'purchase_invoice', 'purchase_return', 'payment_voucher']) {
      expect(m0022, t).toContain(`t.source_type = '${t}'`);
    }
    expect(m0022).toMatch(/je\.party_id IS NULL/);
    expect(m0022).toMatch(/UPDATE payment_vouchers SET party_type = 'supplier', party_id = supplier_id/);
    expect(m0022).toMatch(/UPDATE receipt_vouchers SET party_type = 'customer', party_id = customer_id/);
  });

  it('journal view appends party columns last (shape-safe replay)', () => {
    expect(m0022).toMatch(/je\.party_type, je\.party_id,/);
    expect(m0022).toMatch(/END AS party_name/);
  });

  it('Drizzle schemas carry the party columns', () => {
    const acc = readFileSync(join(process.cwd(), 'src/core/database/schema/accounting.ts'), 'utf8');
    expect(acc).toMatch(/partyType: varchar\('party_type', \{ length: 20 \}\)/);
    expect(acc).toMatch(/partyId: uuid\('party_id'\)/);
    const vou = readFileSync(join(process.cwd(), 'src/core/database/schema/vouchers.ts'), 'utf8');
    expect(vou.match(/partyType: varchar\('party_type', \{ length: 20 \}\)/g)).toHaveLength(2);
    expect(vou.match(/partyId: uuid\('party_id'\)/g)).toHaveLength(2);
  });
});
