import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import {
  createSandboxHandlers,
} from '../../../docs_dev/vercel-platform/control-plane/handlers.mjs';
import {
  createTenantDataBridge,
  normalizeImportRows,
  EXPORT_DATASETS,
} from '../../../docs_dev/vercel-platform/control-plane/tenantDataBridge.mjs';
import { createMemoryStore } from '../../../docs_dev/vercel-platform/control-plane/store.mjs';

function loadEnvFile() {
  const out = {};
  const file = join(process.cwd(), '.env.local');
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^['"]|['"]$/g, '').trim();
  }
  return out;
}

function resolveDbConfig() {
  const file = loadEnvFile();
  const pick = (key, fallback) => process.env[key] || file[key] || fallback;
  return {
    host: pick('DB_HOST', 'localhost'),
    port: Number(pick('DB_PORT', '5432')),
    user: pick('DB_USER', 'postgres'),
    password: pick('DB_PASSWORD', ''),
    database: 'postgres',
  };
}

const dbConfig = resolveDbConfig();
const dbAvailable = await (async () => {
  const client = new pg.Client({ ...dbConfig, connectionTimeoutMillis: 2500 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    await client.end();
    return true;
  } catch {
    try { await client.end(); } catch { /* ignore */ }
    return false;
  }
})();
const describeDb = dbAvailable ? describe : describe.skip;

/** Runs the REAL runner scripts in Node (sandbox networkPolicy is asserted). */
function localSandboxFactory(track) {
  const state = { dir: '' };
  const createSandbox = vi.fn(async (options) => {
    const dir = mkdtempSync(join(tmpdir(), 'maghz-bridge-sbx-')).replace(/\\/g, '/');
    state.dir = dir;
    track.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    return {
      options,
      async writeFiles(files) {
        for (const f of files) writeFileSync(f.path, f.content);
      },
      async runCommand({ cmd, args }) {
        return new Promise((resolve) => {
          execFile(cmd, args, { cwd: dir, encoding: 'utf8', timeout: 15_000 }, (err, stdout, stderr) => {
            resolve({
              exitCode: err ? (Number.isInteger(err.code) ? err.code : 1) : 0,
              stdout: async () => String(stdout || ''),
              stderr: async () => String(stderr || (err ? err.message : '')),
            });
          });
        });
      },
      async stop() {
        return { activeCpuDurationMs: 900, networkTransfer: { ingress: 10, egress: 20 } };
      },
    };
  });
  // `workdir` is stringified per job by createSandboxHandlers — bind it to the active microVM dir.
  return { createSandbox, workdir: { toString: () => state.dir || '/workspace' } };
}

const temps = [];
afterAll(() => {
  for (const fn of temps.splice(0)) {
    try { fn(); } catch { /* ignore */ }
  }
});

function job(kind, payload, over = {}) {
  return {
    id: `job_${kind}_1`,
    tenantId: 'ten_b',
    userId: '11111111-1111-4111-8111-111111111111',
    companyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    kind,
    estMinutes: 2,
    status: 'running',
    payload,
    ...over,
  };
}

describe('tenant data bridge — offline contracts & handler wiring', () => {
  it('normalizes import aliases to canonical columns and drops tenant-controlled fields', () => {
    const out = normalizeImportRows('products', [{ code: ' P1 ', nameAr: 'منتج', companyId: 'evil', company_id: 'evil', costPrice: '12.5' }]);
    expect(out).toEqual([{ code: 'P1', name_ar: 'منتج', unit: 'piece', cost_price: 12.5, sale_price: 0, barcode: null, sku: null }]);
    expect(JSON.stringify(out)).not.toContain('evil');
    expect(() => normalizeImportRows('admins', [])).toThrow(/unsupported import entity/);
    expect(Object.keys(EXPORT_DATASETS).sort()).toEqual(['customers', 'products', 'sales-invoices']);
  });

  it('fails fast BEFORE creating a paid microVM on invalid or unbridged dataset/import jobs', async () => {
    const createSandbox = vi.fn();
    const bare = createSandboxHandlers({ createSandbox });
    await expect(bare['report-export'](job('report-export', { dataset: 'passwords' }))).rejects.toThrow(/unknown dataset/);
    await expect(bare['report-export'](job('report-export', { dataset: 'products' }))).rejects.toThrow(/data bridge/);
    await expect(bare['excel-import'](job('excel-import', { entity: 'products', dryRun: false, rows: [{ code: 'A' }] })))
      .rejects.toThrow(/data bridge/);
    await expect(bare['excel-import'](job('excel-import', { dryRun: false, rows: [{ code: 'A' }] }))).rejects.toThrow(/entity/);
    await expect(bare['excel-import'](job('excel-import', { entity: 'admins', rows: [{ a: 1 }] }))).rejects.toThrow(/unsupported import entity/);
    expect(createSandbox).not.toHaveBeenCalled();
  });

  it('exports DB rows inside a network-denied secret-free sandbox and imports only after sandbox validation', async () => {
    const { createSandbox, workdir } = localSandboxFactory(temps);
    const bridge = {
      exportDataset: vi.fn(async () => ({ rows: [{ invoice_number: 'INV-1', total_amount: 250 }], truncated: true, dataset: 'sales-invoices' })),
      commitImport: vi.fn(async () => ({ entity: 'products', inserted: 1, skipped: 0, skippedRows: [] })),
    };
    const handlers = createSandboxHandlers({ createSandbox, dataBridge: bridge, workdir });

    const exp = await handlers['report-export'](job('report-export', { dataset: 'sales-invoices', format: 'csv' }));
    expect(exp).toMatchObject({ simulated: false, sandbox: true, dataset: 'sales-invoices', source: 'tenant-db', truncated: true });
    expect(Buffer.from(exp.content, 'base64').toString('utf8')).toContain('INV-1');
    expect(bridge.exportDataset).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'ten_b', companyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', dataset: 'sales-invoices',
    }));

    // Dry run (default) never commits to DB.
    const dry = await handlers['excel-import'](job('excel-import', {
      entity: 'products',
      rows: [{ code: 'A1', nameAr: 'منتج 1' }, { code: 'B2' }],
    }));
    expect(dry).toMatchObject({ entity: 'products', dryRun: true, valid: 1, invalid: 1 });
    expect(dry.applied).toBeUndefined();
    expect(bridge.commitImport).not.toHaveBeenCalled();

    // Apply mode passes ONLY sandbox-valid rows and job.companyId to commit.
    const applied = await handlers['excel-import'](job('excel-import', {
      entity: 'products',
      rows: [{ code: 'A1', nameAr: 'منتج 1', company_id: 'evil-uuid' }, { code: 'B2' }],
      dryRun: false,
    }));
    expect(applied).toMatchObject({ entity: 'products', dryRun: false, applied: true, inserted: 1 });
    expect(bridge.commitImport).toHaveBeenCalledTimes(1);
    const commitArgs = bridge.commitImport.mock.calls[0][0];
    expect(commitArgs).toMatchObject({ tenantId: 'ten_b', companyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', entity: 'products' });
    expect(commitArgs.rows).toHaveLength(1);
    expect(JSON.stringify(commitArgs.rows)).not.toContain('evil-uuid');

    const createCalls = createSandbox.mock.calls.map((c) => c[0]);
    for (const opts of createCalls) {
      expect(opts.networkPolicy).toBe('deny-all');
      expect(opts.env).toBeUndefined();
      expect(opts.persistent).toBe(false);
    }
  });
});

describeDb('tenant data bridge — real PostgreSQL + real runner scripts', () => {
  const dbName = `maghz_bridge_${randomBytes(4).toString('hex')}`;
  const C1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const C2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let adminClient = null;
  let dbUrl = '';
  let bridge = null;
  let store = null;

  beforeAll(async () => {
    adminClient = new pg.Client(dbConfig);
    await adminClient.connect();
    await adminClient.query(`CREATE DATABASE "${dbName}"`);
    dbUrl = `postgresql://${encodeURIComponent(dbConfig.user)}:${encodeURIComponent(dbConfig.password)}@${dbConfig.host}:${dbConfig.port}/${dbName}`;

    const setup = new pg.Client({ connectionString: dbUrl });
    await setup.connect();
    await setup.query(`
      CREATE TABLE companies (id uuid PRIMARY KEY);
      CREATE TABLE products (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id uuid NOT NULL REFERENCES companies(id),
        code varchar(50) NOT NULL,
        name_ar varchar(255) NOT NULL,
        name_en varchar(255),
        sku varchar(100),
        barcode varchar(100),
        unit varchar(50) NOT NULL DEFAULT 'piece',
        cost_price numeric(18,4) NOT NULL DEFAULT 0,
        sale_price numeric(18,4) NOT NULL DEFAULT 0,
        min_stock numeric(18,4),
        is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE customers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id uuid NOT NULL REFERENCES companies(id),
        code varchar(50),
        name varchar(255) NOT NULL,
        phone varchar(50),
        email varchar(255),
        address text,
        tax_number varchar(50),
        credit_limit numeric(18,4),
        balance numeric(18,4) NOT NULL DEFAULT 0,
        is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE sales_invoices (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id uuid NOT NULL REFERENCES companies(id),
        invoice_number varchar(50) NOT NULL,
        reference varchar(100),
        "date" date NOT NULL,
        status varchar(20),
        payment_type varchar(10) NOT NULL DEFAULT 'credit',
        subtotal numeric(18,4) NOT NULL DEFAULT 0,
        vat_amount numeric(18,4) DEFAULT 0,
        total_amount numeric(18,4) NOT NULL DEFAULT 0,
        paid_amount numeric(18,4) DEFAULT 0,
        currency_code varchar(3) NOT NULL DEFAULT 'YER',
        created_at timestamptz DEFAULT now()
      );
      INSERT INTO companies (id) VALUES ('${C1}'), ('${C2}');
      INSERT INTO products (company_id, code, name_ar, cost_price, sale_price) VALUES
        ('${C1}', 'P-C1-1', 'منتج أول للشركة 1', 10, 20),
        ('${C1}', 'P-C1-2', 'منتج ثان للشركة 1', 5, 15),
        ('${C2}', 'P-C2-1', 'منتج الشركة 2 السري', 999, 1999);
      INSERT INTO customers (company_id, code, name, phone, balance) VALUES
        ('${C1}', 'CU-1', 'عميل الشركة 1', '770000001', 50),
        ('${C2}', 'CU-2', 'عميل الشركة 2', '770000002', 900);
      INSERT INTO sales_invoices (company_id, invoice_number, "date", subtotal, vat_amount, total_amount, status) VALUES
        ('${C1}', 'INV-C1-1', '2026-12-10', 100, 5, 105, 'posted'),
        ('${C1}', 'INV-C1-2', '2026-12-20', 200, 10, 210, 'draft'),
        ('${C2}', 'INV-C2-1', '2026-12-15', 5000, 250, 5250, 'posted');
    `);
    await setup.end();

    store = createMemoryStore({
      tenants: [{ id: 'ten_b', slug: 'b', name: 'Tenant B', status: 'active', dbUrl }],
    });
    bridge = createTenantDataBridge({
      store,
      poolFactory: (cs) => new pg.Pool({ connectionString: cs, max: 3 }),
    });
  }, 60_000);

  afterAll(async () => {
    if (bridge) await bridge.close();
    if (adminClient) {
      await adminClient.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await adminClient.end();
    }
  }, 30_000);

  it('scopes dataset exports to job.companyId (never leaking sibling companies) with typed values & date filters', async () => {
    const p = await bridge.exportDataset({ tenantId: 'ten_b', companyId: C1, dataset: 'products' });
    expect(p.truncated).toBe(false);
    expect(p.rows.map((r) => r.code).sort()).toEqual(['P-C1-1', 'P-C1-2']);
    expect(typeof p.rows[0].sale_price).toBe('number');
    expect(JSON.stringify(p.rows)).not.toContain('P-C2-1');

    const inv = await bridge.exportDataset({
      tenantId: 'ten_b', companyId: C1, dataset: 'sales-invoices', filters: { fromDate: '2026-12-15', toDate: '2026-12-31' },
    });
    expect(inv.rows.map((r) => r.invoice_number)).toEqual(['INV-C1-2']);

    const c2Customers = await bridge.exportDataset({ tenantId: 'ten_b', companyId: C2, dataset: 'customers' });
    expect(c2Customers.rows.map((r) => r.code)).toEqual(['CU-2']);

    await expect(bridge.exportDataset({ tenantId: 'ten_b', companyId: 'not-a-uuid', dataset: 'products' })).rejects.toThrow(/companyId/);
    await expect(bridge.exportDataset({ tenantId: 'ten_b', companyId: C1, dataset: 'secrets' })).rejects.toThrow(/unknown dataset/);
    await expect(bridge.exportDataset({ tenantId: 'ten_b', companyId: C1, dataset: 'sales-invoices', filters: { fromDate: "2026-01-01'; DROP TABLE products;--" } }))
      .rejects.toThrow(/invalid date filter/);
  });

  it('runs full DB-to-sandbox report export and sandbox-to-DB import with atomic rollback and duplicate rules', async () => {
    const { createSandbox, workdir } = localSandboxFactory(temps);
    const handlers = createSandboxHandlers({ createSandbox, dataBridge: bridge, workdir });
    const verify = new pg.Client({ connectionString: dbUrl });
    await verify.connect();
    try {
      // 1. Full report-export job through createSandboxHandlers + sandbox runner
      const exp = await handlers['report-export'](job('report-export', { dataset: 'products', format: 'json' }));
      expect(exp).toMatchObject({ dataset: 'products', source: 'tenant-db', rows: 2, simulated: false });
      const exported = JSON.parse(Buffer.from(exp.content, 'base64').toString('utf8'));
      expect(exported.map((r) => r.code).sort()).toEqual(['P-C1-1', 'P-C1-2']);

      // 2. Dry run does not write
      const dry = await handlers['excel-import'](job('excel-import', {
        entity: 'products',
        rows: [{ code: 'DRY-1', name_ar: 'مسودة' }],
      }));
      expect(dry).toMatchObject({ valid: 1, invalid: 0, dryRun: true });
      expect(dry.inserted).toBeUndefined();
      let count = await verify.query("SELECT COUNT(*)::int AS n FROM products WHERE code = 'DRY-1'");
      expect(count.rows[0].n).toBe(0);

      // 3. Real import commits only valid rows under job.companyId
      const applied = await handlers['excel-import'](job('excel-import', {
        entity: 'products',
        rows: [
          { code: 'IMP-1', nameAr: 'مستورد 1', salePrice: 30, companyId: C2 },
          { code: 'IMP-2' }, // missing name_ar → filtered by sandbox validation
          { code: 'IMP-3', nameAr: 'مستورد 3', salePrice: 45 },
        ],
        dryRun: false,
      }));
      expect(applied).toMatchObject({ valid: 2, invalid: 1, inserted: 2, applied: true, dryRun: false });
      const insertedRows = (await verify.query("SELECT company_id, code, sale_price::float8 AS sp FROM products WHERE code LIKE 'IMP-%' ORDER BY code")).rows;
      expect(insertedRows).toEqual([
        { company_id: C1, code: 'IMP-1', sp: 30 },
        { company_id: C1, code: 'IMP-3', sp: 45 },
      ]);

      // 4. Negative price fails outside sandbox and rolls back the ENTIRE batch atomically
      await expect(handlers['excel-import'](job('excel-import', {
        entity: 'products',
        rows: [{ code: 'ROLL-OK', name_ar: 'صالح' }, { code: 'ROLL-BAD', name_ar: 'سعر سالب', sale_price: -5 }],
        dryRun: false,
      }))).rejects.toThrow(/cost_price|sale_price/);
      count = await verify.query("SELECT COUNT(*)::int AS n FROM products WHERE code LIKE 'ROLL-%'");
      expect(count.rows[0].n).toBe(0);

      // 5. Duplicate code aborts all-or-nothing by default; skip mode imports non-duplicates only
      await expect(handlers['excel-import'](job('excel-import', {
        entity: 'products',
        rows: [{ code: 'NEW-A', name_ar: 'جديد' }, { code: 'IMP-1', name_ar: 'مكرر' }],
        dryRun: false,
      }))).rejects.toThrow(/duplicate code/);
      count = await verify.query("SELECT COUNT(*)::int AS n FROM products WHERE code = 'NEW-A'");
      expect(count.rows[0].n).toBe(0);

      const skipRes = await handlers['excel-import'](job('excel-import', {
        entity: 'products',
        rows: [
          { code: 'NEW-A', name_ar: 'جديد' },
          { code: 'NEW-A', name_ar: 'تكرار داخل الدفعة' },
          { code: 'IMP-1', name_ar: 'موجود مسبقاً' },
        ],
        dryRun: false,
        onDuplicate: 'skip',
      }));
      expect(skipRes).toMatchObject({ inserted: 1, skipped: 2 });
      count = await verify.query("SELECT COUNT(*)::int AS n FROM products WHERE code = 'NEW-A'");
      expect(count.rows[0].n).toBe(1);

      // 6. Customers import with entity column allowlist + email validation
      const cust = await handlers['excel-import'](job('excel-import', {
        entity: 'customers',
        rows: [{ code: 'NC-1', name: 'عميل جديد', email: 'ok@example.com', phone: '777123456' }],
        dryRun: false,
      }));
      expect(cust).toMatchObject({ entity: 'customers', inserted: 1 });
      await expect(handlers['excel-import'](job('excel-import', {
        entity: 'customers',
        rows: [{ name: 'بريد خاطئ', email: 'not-an-email' }],
        dryRun: false,
      }))).rejects.toThrow(/email/);
    } finally {
      await verify.end();
    }
  }, 90_000);

  it('re-checks tenant status at execution time and refuses suspended/archived tenants', async () => {
    store.updateTenant('ten_b', { status: 'suspended' });
    try {
      await expect(bridge.exportDataset({ tenantId: 'ten_b', companyId: C1, dataset: 'products' }))
        .rejects.toThrow(/tenant is not active \(suspended\)/);
    } finally {
      store.updateTenant('ten_b', { status: 'active' });
    }
  });
});
