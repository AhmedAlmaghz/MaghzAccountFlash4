/**
 * Trusted tenant-data bridge for managed Sandbox jobs (Phase D).
 *
 * Sandboxes never receive a database URL, credentials, or network access
 * (`networkPolicy: 'deny-all'`). Instead, the trusted control-plane worker
 * runs this bridge OUTSIDE the microVM:
 *
 *   - `report-export` (`payload.dataset`): fetches bounded rows from an
 *     ALLOWLISTED read-only dataset scoped to `job.companyId` using
 *     `BEGIN READ ONLY` + parameterized SQL, hands the rows to the sandbox
 *     as `/workspace/input.json` to format, and returns the formatted file.
 *   - `excel-import` (`payload.entity`): normalizes input rows to canonical
 *     column names before validation, lets the sandbox validate them, and —
 *     only when `dryRun === false` (or `apply === true`) — inserts the
 *     validated rows OUTSIDE the sandbox inside a single DB transaction.
 *
 * Isolation guarantees:
 *   - Tenant status is re-checked against `store.getTenant()` at execution
 *     time (suspended / archived / provisioning / failed tenants are rejected
 *     even if the job was queued earlier).
 *   - `companyId` always comes from `job.companyId` (set by `/api/jobs` from
 *     the verified session), never from user payload or row values. Rows are
 *     stripped of `company_id` / `companyId` keys and DB columns are fixed by
 *     per-entity allowlists — no arbitrary SQL, tables or columns possible.
 *   - Errors are scrubbed of connection strings before surfacing to jobs.
 *
 * This module has NO top-level dependency on `pg` so offline tests and
 * bundlers can import its pure helpers (`normalizeImportRows`, allowlists)
 * without loading a PostgreSQL driver. `pg` is only imported lazily when no
 * `poolFactory` is injected.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_EXPORT_LIMIT = 2_000;
const MAX_EXPORT_LIMIT = 50_000;
const MAX_IMPORT_COMMIT_ROWS = 20_000;

export const EXPORT_DATASETS = Object.freeze({
  'sales-invoices': {
    dateFilters: true,
    sql: `SELECT invoice_number, "date", status, payment_type, subtotal, vat_amount, total_amount, paid_amount, currency_code, reference
          FROM sales_invoices
          WHERE company_id = $1
            AND ($3::date IS NULL OR "date" >= $3::date)
            AND ($4::date IS NULL OR "date" <= $4::date)
          ORDER BY "date" DESC, created_at DESC
          LIMIT $2`,
    numeric: ['subtotal', 'vat_amount', 'total_amount', 'paid_amount'],
  },
  customers: {
    sql: `SELECT code, name, phone, email, tax_number, credit_limit, balance, is_active
          FROM customers
          WHERE company_id = $1
          ORDER BY name ASC
          LIMIT $2`,
    numeric: ['credit_limit', 'balance'],
  },
  products: {
    sql: `SELECT code, name_ar, name_en, sku, barcode, unit, cost_price, sale_price, min_stock, is_active
          FROM products
          WHERE company_id = $1
          ORDER BY name_ar ASC
          LIMIT $2`,
    numeric: ['cost_price', 'sale_price', 'min_stock'],
  },
});

function str(value, max = 255) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s ? s.slice(0, max) : null;
}

function numOrRaw(value) {
  if (value === undefined || value === null || value === '') return value;
  const n = Number(value);
  return Number.isFinite(n) ? n : value;
}

export const IMPORT_ENTITIES = Object.freeze({
  products: {
    required: ['code', 'name_ar'],
    // Row keys are already normalized to canonical DB snake_case before
    // reaching the sandbox; commit maps ONLY these fixed columns.
    normalize(row) {
      const r = row && typeof row === 'object' && !Array.isArray(row) ? row : {};
      return {
        code: str(r.code ?? r.sku_code, 50),
        name_ar: str(r.name_ar ?? r.nameAr ?? r.name, 255),
        unit: str(r.unit, 50) || 'piece',
        cost_price: numOrRaw(r.cost_price ?? r.costPrice ?? 0),
        sale_price: numOrRaw(r.sale_price ?? r.salePrice ?? 0),
        barcode: str(r.barcode, 100),
        sku: str(r.sku, 100),
      };
    },
    key: 'code',
    insertSql: `INSERT INTO products
      (id, company_id, code, name_ar, unit, cost_price, sale_price, barcode, sku)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id`,
    values(companyId, row) {
      return [companyId, row.code, row.name_ar, row.unit || 'piece', row.cost_price ?? 0, row.sale_price ?? 0, row.barcode ?? null, row.sku ?? null];
    },
    validate(row) {
      if (!Number.isFinite(Number(row.cost_price)) || Number(row.cost_price) < 0) return 'cost_price must be a non-negative number';
      if (!Number.isFinite(Number(row.sale_price)) || Number(row.sale_price) < 0) return 'sale_price must be a non-negative number';
      return null;
    },
    dupQuery: 'SELECT code AS k FROM products WHERE company_id = $1 AND code = ANY($2::text[])',
  },
  customers: {
    required: ['name'],
    normalize(row) {
      const r = row && typeof row === 'object' && !Array.isArray(row) ? row : {};
      return {
        code: str(r.code, 50),
        name: str(r.name ?? r.name_ar ?? r.nameAr, 255),
        phone: str(r.phone, 50),
        email: str(r.email, 255),
        address: str(r.address, 500),
        tax_number: str(r.tax_number ?? r.taxNumber, 50),
        credit_limit: r.credit_limit === undefined && r.creditLimit === undefined
          ? null
          : numOrRaw(r.credit_limit ?? r.creditLimit),
      };
    },
    key: 'code',
    insertSql: `INSERT INTO customers
      (id, company_id, code, name, phone, email, address, tax_number, credit_limit)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id`,
    values(companyId, row) {
      return [companyId, row.code ?? null, row.name, row.phone ?? null, row.email ?? null, row.address ?? null, row.tax_number ?? null, row.credit_limit ?? null];
    },
    validate(row) {
      if (row.credit_limit !== null && row.credit_limit !== undefined
        && (!Number.isFinite(Number(row.credit_limit)) || Number(row.credit_limit) < 0)) {
        return 'credit_limit must be a non-negative number';
      }
      if (row.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(row.email)) return 'invalid email';
      return null;
    },
    dupQuery: "SELECT code AS k FROM customers WHERE company_id = $1 AND code = ANY($2::text[]) AND code IS NOT NULL",
  },
});

/** Pure helper shared by `handlers.mjs` before writing `input.json`. */
export function normalizeImportRows(entity, rows) {
  const spec = IMPORT_ENTITIES[entity];
  if (!spec) throw new Error(`unsupported import entity: ${String(entity)}`);
  return (Array.isArray(rows) ? rows : []).map((r) => spec.normalize(r));
}

/** Strip connection strings / passwords from error text before returning to jobs. */
function safeError(err) {
  const raw = String(err && err.message ? err.message : err || 'data bridge error');
  return raw.replace(/postgres(?:ql)?:\/\/[^\s'"@]+@/gi, 'postgres://***@');
}

function normalizeCell(value, numericFields, key) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (numericFields.includes(key)) {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

export function createTenantDataBridge({
  store,
  poolFactory = null,
  poolMax = 2,
  defaultLimit = DEFAULT_EXPORT_LIMIT,
  maxLimit = MAX_EXPORT_LIMIT,
  ssl = undefined,
} = {}) {
  if (!store || typeof store.getTenant !== 'function') {
    throw new Error('tenant data bridge requires a store with getTenant()');
  }
  const pools = new Map();
  let pgModulePromise = null;

  async function defaultPoolFactory(connectionString) {
    if (!pgModulePromise) pgModulePromise = import('pg').then((m) => m.default || m);
    const pg = await pgModulePromise;
    return new pg.Pool({
      connectionString,
      max: poolMax,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ...(ssl ? { ssl } : {}),
    });
  }

  async function poolForTenant(tenantId) {
    const tenant = await store.getTenant(String(tenantId || ''));
    if (!tenant) throw new Error('tenant not found for data bridge');
    const status = String(tenant.status || 'active');
    if (!['active', 'trialing'].includes(status)) {
      throw new Error(`tenant is not active (${status}) — refusing data bridge access`);
    }
    const dbUrl = typeof tenant.dbUrl === 'string' ? tenant.dbUrl.trim() : '';
    if (!dbUrl || !/^postgres(?:ql)?:\/\//i.test(dbUrl)) {
      throw new Error('tenant database is not provisioned yet');
    }
    if (!pools.has(dbUrl)) {
      const factory = poolFactory || defaultPoolFactory;
      pools.set(dbUrl, Promise.resolve(factory(dbUrl)));
    }
    return pools.get(dbUrl);
  }

  function requireCompanyId(jobOrArgs) {
    const companyId = jobOrArgs && typeof jobOrArgs.companyId === 'string' ? jobOrArgs.companyId.trim() : '';
    if (!companyId || !/^[0-9a-f-]{36}$/i.test(companyId)) {
      throw new Error('a valid job companyId is required for tenant data access');
    }
    return companyId;
  }

  async function exportDataset({ tenantId, companyId, dataset, limit, filters = {} } = {}) {
    const spec = EXPORT_DATASETS[String(dataset || '')];
    if (!spec) throw new Error(`unknown dataset: ${String(dataset || '')} (allowed: ${Object.keys(EXPORT_DATASETS).join(', ')})`);
    const cid = requireCompanyId({ companyId });
    const capLimit = Math.max(1, Math.min(maxLimit, Math.floor(Number(limit) || defaultLimit)));
    const fromDate = filters && filters.fromDate ? String(filters.fromDate) : null;
    const toDate = filters && filters.toDate ? String(filters.toDate) : null;
    if ((fromDate && !DATE_RE.test(fromDate)) || (toDate && !DATE_RE.test(toDate))) {
      throw new Error('invalid date filter — expected YYYY-MM-DD');
    }

    const pool = await poolForTenant(tenantId);
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SET LOCAL statement_timeout = '30s'");
      const params = spec.dateFilters ? [cid, capLimit + 1, fromDate, toDate] : [cid, capLimit + 1];
      const res = await client.query(spec.sql, params);
      await client.query('COMMIT');
      const raw = res.rows || [];
      const truncated = raw.length > capLimit;
      const rows = raw.slice(0, capLimit).map((row) => {
        const out = {};
        for (const [k, v] of Object.entries(row)) out[k] = normalizeCell(v, spec.numeric, k);
        return out;
      });
      return { rows, truncated, dataset: String(dataset) };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
      throw new Error(`dataset export failed: ${safeError(err)}`);
    } finally {
      client.release();
    }
  }

  async function commitImport({ tenantId, companyId, entity, rows, onDuplicate = 'error' } = {}) {
    const spec = IMPORT_ENTITIES[String(entity || '')];
    if (!spec) throw new Error(`unsupported import entity: ${String(entity || '')}`);
    const cid = requireCompanyId({ companyId });
    const list = Array.isArray(rows) ? rows : [];
    if (list.length > MAX_IMPORT_COMMIT_ROWS) throw new Error(`import exceeds ${MAX_IMPORT_COMMIT_ROWS} rows per job`);

    const pool = await poolForTenant(tenantId);
    const client = await pool.connect();
    const skippedRows = [];
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '60s'");
      const companyCheck = await client.query('SELECT id FROM companies WHERE id = $1', [cid]);
      if (companyCheck.rowCount === 0) {
        throw new Error('companyId does not exist in the tenant database');
      }

      // Validate field types/ranges before writing anything (all-or-nothing).
      for (let i = 0; i < list.length; i++) {
        const msg = spec.validate(list[i]);
        if (msg) throw new Error(`row ${i + 1}: ${msg}`);
      }

      // Duplicate detection by entity natural key (within batch and DB).
      const seen = new Set();
      const dupKeysInBatch = new Set();
      for (const row of list) {
        const k = row[spec.key];
        if (!k) continue;
        if (seen.has(k)) dupKeysInBatch.add(k);
        seen.add(k);
      }
      let existing = new Set();
      if (seen.size) {
        const dupRes = await client.query(spec.dupQuery, [cid, [...seen]]);
        existing = new Set((dupRes.rows || []).map((r) => r.k));
      }

      const toInsert = [];
      const seenInsert = new Set();
      const allConflicts = new Set([...existing, ...dupKeysInBatch]);
      for (let i = 0; i < list.length; i++) {
        const k = list[i][spec.key];
        if (onDuplicate === 'skip') {
          if (k && (existing.has(k) || seenInsert.has(k))) {
            skippedRows.push({ row: i + 1, reason: `duplicate ${spec.key}: ${k}` });
            continue;
          }
        } else if (k && allConflicts.has(k)) {
          continue; // reported together below; nothing is committed
        }
        if (k) seenInsert.add(k);
        toInsert.push(list[i]);
      }
      if (onDuplicate !== 'skip' && allConflicts.size) {
        throw new Error(`duplicate ${spec.key} values already exist: ${[...allConflicts].slice(0, 10).join(', ')}`);
      }

      const ids = [];
      for (const row of toInsert) {
        const res = await client.query(spec.insertSql, spec.values(cid, row));
        ids.push(res.rows[0]?.id);
      }
      await client.query('COMMIT');
      return {
        entity: String(entity),
        inserted: ids.length,
        skipped: skippedRows.length,
        skippedRows: skippedRows.slice(0, 50),
      };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
      throw new Error(safeError(err));
    } finally {
      client.release();
    }
  }

  async function close() {
    const all = [...pools.values()];
    pools.clear();
    const resolved = await Promise.allSettled(all);
    await Promise.allSettled(resolved.map((r) => (r.status === 'fulfilled' && r.value && typeof r.value.end === 'function' ? r.value.end() : null)));
  }

  return { exportDataset, commitImport, close };
}
