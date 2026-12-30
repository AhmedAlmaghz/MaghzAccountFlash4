/* eslint-disable @typescript-eslint/no-explicit-any */
import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import type { DbAdapter, CompanySeedProfile } from './types';
import { normalizeRow, pgliteAdapter, withoutInternalMigration } from './pgliteAdapter';
import { ensureRemoteSchema, isWakeRetryableError } from './remoteSchema';
import { withQueryTimeout } from './pgliteTransport';
import { classifyPgFailure, pgFailureMessage } from '@/core/utils/pgErrors';

/**
 * Neon HTTP Adapter — remote Postgres for platforms without TCP sockets
 * (web browsers incl. mobile, and optionally Electron).
 *
 * Uses the official `@neondatabase/serverless` fetch driver: queries AND
 * multi-statement transactions travel over HTTPS as a single
 * non-interactive transaction, so financial atomicity holds exactly like
 * the direct-TCP path. Only Neon-compatible endpoints are routable here
 * (the driver rewrites the host to Neon's SQL-over-HTTPS endpoint) —
 * other providers on web get an explicit capability error, never a
 * cryptic network failure. See `connection.resolveDriver`.
 *
 * Security: the connection string lives only in module memory + the
 * connection vault (safeStorage on desktop, device storage on web). It is
 * never logged, never interpolated into SQL, and never returned by ping().
 */

type NeonSql = NeonQueryFunction<false, false>;

let sql: NeonSql | null = null;
let activeUrl = '';
let activeTimeoutMs = 0;

/**
 * Fetch budget for one-time setup (schema replay + seed). The replay is
 * hundreds of sequential HTTPS round-trips against a compute that may
 * still be waking; a cold Neon routinely needs over two minutes before the
 * first statement lands, and the interactive 60s cap below turns that into
 * a TimeoutError inside 0000_init. Seeding happens once per database —
 * waiting beats failing.
 */
export const MIGRATE_TIMEOUT_MS = 180_000;

/** (Re)bind the adapter to a connection string. Throws on empty input. */
export function configureNeonHttp(databaseUrl: string, timeoutMs = 60000): void {
  const url = (databaseUrl || '').trim();
  if (!url) throw new Error('DATABASE_URL is empty');
  if (url !== activeUrl || !sql || timeoutMs !== activeTimeoutMs) {
    // NOTE: no AbortSignal here — DELIBERATELY. An AbortSignal.timeout()
    // created once at configure time expires once and then aborts EVERY
    // later fetch instantly ("TimeoutError: signal timed out" on all
    // operations ~60s after load, fixed only by reload). The driver spreads
    // this object into every fetch, so a single deadline poisons the whole
    // session. Budgets are enforced per call below (fresh deadline each
    // time) via withQueryTimeout instead.
    sql = neon(url, { disableWarningInBrowsers: true });
    activeUrl = url;
    activeTimeoutMs = timeoutMs;
  }
}

/** Raise the fetch budget for one-time setup. No-op before configure. */
export function applyMigrateTimeout(): void {
  if (activeUrl) configureNeonHttp(activeUrl, MIGRATE_TIMEOUT_MS);
}

/** Forget the bound connection (tests + explicit disconnect). */
export function resetNeonHttp(): void {
  sql = null;
  activeUrl = '';
  activeTimeoutMs = 0;
}

function requireSql(): { ok: true; fn: NeonSql } | { ok: false; error: string } {
  if (!sql) {
    return {
      ok: false,
      error: 'Neon connection is not configured. Open Settings → Database and add a Neon DATABASE_URL.',
    };
  }
  return { ok: true, fn: sql };
}

function neonErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  // Defense-in-depth: never let a secret leak through a driver error.
  if (activeUrl) {
    try {
      const u = new URL(activeUrl);
      if (u.password && msg.includes(u.password)) return msg.replaceAll(u.password, '****');
    } catch {
      /* ignore */
    }
  }
  return msg;
}

/**
 * A Neon failure is a PostgreSQL failure with the same SQLSTATEs, so it gets
 * the same sentence — with the secret-redacting message as the fallback for
 * anything the table does not recognise.
 *
 * Diagnostics are NEVER swallowed: the sentence stays first (clean toasts),
 * but the SQLSTATE/constraint/table (or a redacted raw snippet when the
 * driver did not parse them) rides along in parentheses. A bare sentence
 * like "خطأ في قاعدة البيانات" on a failed migration names nothing and
 * wastes a whole debug round-trip — this is what turned a trivial constraint
 * failure into a mystery during Neon onboarding.
 */
function neonFailure(err: unknown): { success: false; error: string; errorCode?: string } {
  const failure = classifyPgFailure(err);
  if (!failure) return { success: false, error: neonErrorMessage(err) };
  const parts = [failure.constraint, failure.table, failure.pgCode].filter(
    (p): p is string => typeof p === 'string' && p.length > 0,
  );
  const detail = parts.length > 0 ? parts.join(' · ') : neonErrorMessage(failure.message).slice(0, 160);
  // Syntax errors (42601): the generic sentence names nothing. Append the
  // driver's own message — PG pinpoints the failing token (e.g.
  // `syntax error at or near "users"`), which is the actual diagnostic for
  // broken statements (the migration-replay path in remoteSchema.ts shows
  // the same context).
  const raw = String(failure.message || '').trim();
  const rawAppended = raw && !detail.includes(raw) ? ` — ${raw.slice(0, 300)}` : '';
  return { success: false, error: `${pgFailureMessage(failure)} (${detail}${rawAppended})`, errorCode: failure.code };
}

/**
 * Interactive-path resilience for serverless Postgres (Neon scale-to-zero
 * over high-latency links): the compute sleeps after minutes idle, and the
 * first touch pays the whole wake cycle inside one fetch budget.
 *
 * Two cooperating mechanisms, both bounded and best-effort:
 *  - kickWarmup: after 4 idle minutes, fire one `SELECT 1` WITHOUT waiting —
 *    the wake happens in parallel with the real work instead of inside it.
 *  - guardedCall: a SINGLE retry on transport-class failures only (cold wake,
 *    reset sockets, timeouts — matched by isWakeRetryableError, the same
 *    classifier the migrate path uses). A PG error means the server ANSWERED
 *    and must never replay: replaying an applied write would double-post it,
 *    exactly as a manual retry by the user would. Timeouts overwhelmingly
 *    happen pre-execution (connect/wake), so the retry converts a dead
 *    save-button into a slow one — strictly better than the status quo.
 */
const WARM_IDLE_MS = 4 * 60 * 1000;
const INTERACTIVE_RETRY_PAUSE_MS = 2000;
let lastOkAt = 0;

function kickWarmup(fn: NeonSql): void {
  const now = Date.now();
  if (now - lastOkAt < WARM_IDLE_MS) return;
  void Promise.resolve()
    .then(() => fn.query('SELECT 1'))
    .then(() => {
      lastOkAt = Date.now();
    })
    .catch(() => {
      /* cold compute still waking; the real call carries its own retry */
    });
}

async function guardedCall<T>(fn: () => Promise<T>, label: string): Promise<T> {
  // Fresh deadline on EVERY call (see configureNeonHttp): a shared
  // AbortSignal can never expire mid-session again.
  const budget = activeTimeoutMs > 0 ? activeTimeoutMs : 60000;
  const run = () => withQueryTimeout(fn(), budget, label);
  try {
    const out = await run();
    lastOkAt = Date.now();
    return out;
  } catch (err) {
    if (!isWakeRetryableError(err)) throw err;
    await new Promise((resolve) => setTimeout(resolve, INTERACTIVE_RETRY_PAUSE_MS));
    const out = await run();
    lastOkAt = Date.now();
    return out;
  }
}

export const neonHttpAdapter: DbAdapter = {
  async ensureSchema() {
    applyMigrateTimeout();
    const schema = await ensureRemoteSchema(this);
    return schema.success ? { success: true } : { success: false, error: schema.error };
  },

  async ping() {
    const s = requireSql();
    if (!s.ok) return { success: false, message: s.error };
    kickWarmup(s.fn);
    try {
      const rows = (await guardedCall(
        () => s.fn.query('SELECT current_database() AS db, version() AS version'),
        'Neon ping',
      )) as unknown as Record<string, unknown>[];
      return { success: true, db: String(rows?.[0]?.db ?? 'neon') };
    } catch (err) {
      return { success: false, message: neonErrorMessage(err) };
    }
  },

  async query<T = any>(sqlText: string, params?: any[]) {
    const s = requireSql();
    if (!s.ok) return { success: false, error: s.error };
    kickWarmup(s.fn);
    try {
      const rows = (await guardedCall(() => s.fn.query(sqlText, params ?? []), 'Neon query')) as unknown as Record<string, unknown>[];
      return { success: true, rows: (rows ?? []).map(normalizeRow) as unknown as T[] };
    } catch (err) {
      return neonFailure(err);
    }
  },

  async transaction(queries: { sql: string; params?: any[] }[]) {
    const s = requireSql();
    if (!s.ok) return { success: false, error: s.error };
    kickWarmup(s.fn);
    try {
      // One HTTPS round-trip, one non-interactive Postgres transaction.
      const results = (await guardedCall(
        () => s.fn.transaction(queries.map((q) => s.fn.query(q.sql, q.params ?? []))),
        'Neon transaction',
      )) as unknown as Record<string, unknown>[][];
      return {
        success: true,
        results: (results ?? []).map((rows) => ({ rows: (rows ?? []).map(normalizeRow) })),
      };
    } catch (err) {
      return neonFailure(err);
    }
  },

  async getLedger(payload: { accountId: string; companyId: string; startDate?: string | null; endDate?: string | null }) {
    // One SQL definition for every driver: the statement is plain
    // PostgreSQL, so Neon runs the exact text PGlite runs — REBOUND to this
    // adapter (`.call(this, …)`), otherwise the PGlite implementation reads
    // the LOCAL embedded database and every ledger comes back empty/zero
    // (the previous bare call was exactly that bug).
    return pgliteAdapter.getLedger.call(this, payload);
  },

  async getCompany() {
    const result = await this.query('SELECT * FROM companies LIMIT 1');
    if (result.success && result.rows && result.rows.length > 0) {
      return { success: true, data: result.rows[0] };
    }
    return { success: false, error: 'No company found' };
  },

  async updateCompany(data: any, updatedBy?: string) {
    if (!data?.id) return { success: false, error: 'Company id required' };
    return this.query(
      `UPDATE companies SET name = $1, name_en = COALESCE($2, name_en), currency = COALESCE($3, currency),
              tax_number = COALESCE($4, tax_number), address = COALESCE($5, address), phone = COALESCE($6, phone),
              email = COALESCE($7, email), logo_url = COALESCE($8, logo_url), date_format = COALESCE($9, date_format),
              decimal_places = COALESCE($10::numeric, decimal_places), calendar = COALESCE($11, calendar),
              fiscal_year_start = COALESCE($12::date, fiscal_year_start),
              updated_by = $13, updated_at = NOW() WHERE id = $14`,
      [data.name, data.nameEn ?? null, data.currency ?? null, data.taxNumber ?? null, data.address ?? null, data.phone ?? null,
        data.email ?? null, data.logoUrl ?? null, data.dateFormat ?? null, data.decimalPlaces ?? null, data.calendar ?? null,
        data.fiscalYearStart ?? null, updatedBy || null, data.id],
    );
  },

  async getAccounts(companyId: string) {
    const result = await this.query(
      `SELECT a.*, COALESCE((SELECT SUM(je.debit - je.credit)
         FROM journal_entries je JOIN transactions t ON je.transaction_id = t.id AND t.company_id = $1
         WHERE je.account_id = a.id AND je.company_id = $1 AND t.status = 'posted' AND t.deleted_at IS NULL), 0) AS running_balance
       FROM accounts a WHERE a.company_id = $1 ORDER BY a.code`,
      [companyId],
    );
    return { success: result.success, data: result.rows, error: result.error };
  },

  async createAccount(data: any) {
    const result = await this.query(
      `INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [data.companyId, data.code, data.nameAr, data.nameEn, data.parentId, data.type, data.nature, data.isGroup, data.balance || 0],
    );
    if (result.success && result.rows?.length && (result.rows[0] as { id?: unknown }).id) {
      return { success: true, id: String((result.rows[0] as { id: unknown }).id) };
    }
    return { success: false, error: result.error };
  },

  async getTransactions(companyId: string) {
    const txResult = await this.query('SELECT * FROM transactions WHERE company_id = $1 AND deleted_at IS NULL ORDER BY date DESC', [companyId]);
    if (!txResult.success) return { success: false, error: txResult.error };
    const transactions = (txResult.rows || []) as Record<string, unknown>[];
    if (transactions.length === 0) return { success: true, data: [] };
    const txIds = transactions.map((t) => String(t.id));
    const entriesResult = await this.query(
      `SELECT je.*, a.name_ar as account_name, a.code as account_code
       FROM journal_entries je
       LEFT JOIN accounts a ON je.account_id = a.id
       WHERE je.transaction_id = ANY($1)`,
      [txIds],
    );
    const allEntries = (entriesResult.rows || []) as Record<string, unknown>[];
    const entriesByTx = new Map<string, Record<string, unknown>[]>();
    for (const entry of allEntries) {
      const txId = String(entry.transaction_id || entry.transactionId);
      if (!entriesByTx.has(txId)) entriesByTx.set(txId, []);
      entriesByTx.get(txId)!.push(entry);
    }
    for (const tx of transactions) {
      const txEntries = entriesByTx.get(String(tx.id)) || [];
      tx.entries = txEntries.map((row: Record<string, unknown>) => ({
        id: row.id,
        transactionId: row.transaction_id || row.transactionId,
        accountId: row.account_id || row.accountId,
        account: row.account_name ? {
          id: row.account_id || row.accountId,
          nameAr: row.account_name || row.accountName,
          code: row.account_code || row.accountCode,
        } : undefined,
        debit: Number(row.debit) || 0,
        credit: Number(row.credit) || 0,
        memo: row.memo,
      }));
    }
    return { success: true, data: transactions };
  },

  async createTransaction(data: any) {
    const entries = data.entries || [];
    if (entries.length === 0) return { success: false, error: 'No journal entries provided' };
    const entryValues: string[] = [];
    const params: unknown[] = [
      data.companyId, data.date, data.reference, data.description,
      data.totalAmount, data.status || 'posted',
    ];
    let paramIdx = 7;
    for (const entry of entries) {
      entryValues.push(`((SELECT id FROM new_tx), $${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, $${paramIdx + 3}, $${paramIdx + 4}, $${paramIdx + 5}, $${paramIdx + 6}::uuid)`);
      const pt = ['customer', 'supplier', 'employee'].includes(String(entry.partyType || '')) ? String(entry.partyType) : null;
      params.push(entry.accountId, entry.debit, entry.credit, entry.memo, data.companyId, pt, pt && entry.partyId ? String(entry.partyId) : null);
      paramIdx += 7;
    }
    const result = await this.query(
      `WITH new_tx AS (
         INSERT INTO transactions (company_id, date, reference, description, total_amount, status)
         VALUES ($1, $2::timestamptz, $3, $4, $5, $6)
         RETURNING id
       )
       INSERT INTO journal_entries (transaction_id, account_id, debit, credit, memo, company_id, party_type, party_id)
       VALUES ${entryValues.join(', ')}
       RETURNING transaction_id`,
      params,
    );
    if (result.success && result.rows?.[0]) {
      return { success: true, id: String((result.rows[0] as { transaction_id: unknown }).transaction_id) };
    }
    return { success: false, error: result.error || 'Failed to create transaction' };
  },

  async getProducts(companyId: string) {
    const result = await this.query(
      `SELECT p.*, COALESCE(
        (SELECT json_agg(ppc.category_id)
         FROM product_product_categories ppc
         WHERE ppc.product_id = p.id), '[]'::json
      ) AS category_ids
      FROM products p
      WHERE p.company_id = $1
      ORDER BY p.name_ar`,
      [companyId],
    );
    if (!result.success) return { success: false, error: result.error };
    const rows = (result.rows || []).map((r: Record<string, unknown>) => ({
      ...r,
      categoryIds: Array.isArray(r.category_ids) ? r.category_ids : [],
    }));
    return { success: true, data: rows };
  },

  async createProduct(data: any) {
    const result = await this.query(
      `INSERT INTO products (company_id, code, name_ar, name_en, barcode, sku, unit, category_id, product_type_id, cost_price, sale_price, is_active, created_by, updated_by, image, min_stock, max_stock, reorder_point, standard_cost)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING id`,
      [data.companyId, data.code, data.nameAr, data.nameEn, data.barcode, data.sku, data.unit, data.categoryId ?? null, data.productTypeId ?? null, data.costPrice, data.salePrice, data.isActive ?? true, data.createdBy ?? null, data.updatedBy ?? null, data.image ?? null, data.minStock ?? null, data.maxStock ?? null, data.reorderPoint ?? null, data.standardCost ?? null],
    );
    if (result.success && result.rows?.length && (result.rows[0] as { id?: unknown }).id) {
      const productId = String((result.rows[0] as { id: unknown }).id);
      if (Array.isArray(data.categoryIds) && data.categoryIds.length > 0) {
        const catValues = data.categoryIds.map((_: string, i: number) => `($${i * 2 + 1}, $${i * 2 + 2})`).join(', ');
        const catParams = data.categoryIds.flatMap((cid: string) => [productId, cid]);
        await this.query(
          `INSERT INTO product_product_categories (product_id, category_id) VALUES ${catValues} ON CONFLICT DO NOTHING`,
          catParams,
        );
      }
      return { success: true, id: productId };
    }
    return { success: false, error: result.error };
  },

  async getContacts(companyId: string, type?: string) {
    const finalSql = (!type || type === 'customer')
      ? `SELECT id, company_id, 'customer' AS type, name, phone, email, address,
                tax_number, balance, is_active, created_at, updated_at
                FROM customers WHERE company_id = $1 ORDER BY name`
      : `SELECT id, company_id, 'supplier' AS type, name, phone, email, address,
                tax_number, balance, is_active, created_at, updated_at
                FROM suppliers WHERE company_id = $1 ORDER BY name`;
    const result = await this.query(finalSql, [companyId]);
    return { success: result.success, data: result.rows, error: result.error };
  },

  async createContact(data: any) {
    const table = data.type === 'supplier' ? 'suppliers' : 'customers';
    const result = await this.query(
      `INSERT INTO ${table} (company_id, code, name, phone, email, address, tax_number, balance)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [data.companyId, data.code ?? null, data.name, data.phone ?? null, data.email ?? null, data.address ?? null, data.taxNumber ?? null, data.balance || 0],
    );
    return result.success && result.rows?.length && (result.rows[0] as { id?: unknown }).id
      ? { success: true, id: String((result.rows[0] as { id: unknown }).id) }
      : { success: false, error: result.error };
  },

  async updateConfig(config: { host?: string; port?: number | string; database?: string; user?: string; password?: string; databaseUrl?: string }) {
    try {
      if (config.databaseUrl) {
        configureNeonHttp(config.databaseUrl);
        // Persist so the connection survives reloads (in-memory alone would
        // drop it on the next boot → "no remote connection" error screen).
        const { parseDatabaseUrl, providerLabel } = await import('../connection');
        const { saveRemoteConnection, setStoredActiveRemoteId } = await import('../connectionVault');
        const parsed = parseDatabaseUrl(config.databaseUrl);
        const saved = await saveRemoteConnection({
          name: `${providerLabel(parsed.provider)} · ${parsed.host}`,
          databaseUrl: parsed.raw,
        });
        if (saved.success && saved.connection) setStoredActiveRemoteId(saved.connection.id);
        return { success: true };
      }
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  async clearAll(payload?: { confirm?: boolean; username?: string; password?: string }) {
    try {
      if (!payload?.confirm) {
        return { success: false, error: 'Confirmation required to clear all data.' };
      }
      const tablesResult = await this.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '__pglite_migrations'`,
      );
      if (!tablesResult.success) return { success: false, error: tablesResult.error };
      const tables = ((tablesResult.rows || []) as Record<string, unknown>[])
        .map((r) => String(r.tablename))
        .filter(Boolean);
      if (tables.length === 0) return { success: true };
      const truncateList = tables.map((t) => `"${t.replace(/"/g, '')}"`).join(', ');
      return this.transaction([{ sql: `TRUNCATE ${truncateList} CASCADE` }]).then((r) =>
        r.success ? { success: true } : { success: false, error: r.error },
      );
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  async seedDefault(adminPassword?: string, company?: CompanySeedProfile) {
    applyMigrateTimeout();
    const schema = await ensureRemoteSchema(this);
    if (!schema.success) return { success: false, error: schema.error };
    return withoutInternalMigration(() => pgliteAdapter.seedDefault.call(neonHttpAdapter, adminPassword, company));
  },

  async seedDemo(adminPassword?: string, company?: CompanySeedProfile) {
    applyMigrateTimeout();
    const schema = await ensureRemoteSchema(this);
    if (!schema.success) return { success: false, error: schema.error };
    return withoutInternalMigration(() => pgliteAdapter.seedDemo.call(neonHttpAdapter, adminPassword, company));
  },
};
