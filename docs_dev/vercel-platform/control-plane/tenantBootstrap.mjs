/**
 * Tenant database bootstrap — company + first admin user + canonical reference seed.
 *
 * Why this module exists:
 *   In managed mode the data-plane relay refuses `migrate` and `bootstrap-users`
 *   (`managed-forbidden`) because "the platform owns them", and handoff SSO looks
 *   the user up by `email` in the tenant `users` table. `runDrizzleMigrations()`
 *   creates the schema only — without this step a newly provisioned tenant is
 *   `active` yet nobody can log in (`401 user-not-found` / `bad-credentials`).
 *
 * What it does (in ONE PostgreSQL transaction on a single client):
 *   1. Acquires a transaction-scoped advisory lock so concurrent/duplicate
 *      provisioning runs on the same database serialize safely.
 *   2. Ensures exactly ONE company (creates it when the DB is fresh with
 *      `companyName` / `currency`, never overwrites an existing company's name).
 *      Refuses databases that already have >1 company.
 *   3. Ensures the bootstrap admin user (`username` defaults to `'admin'` — the
 *      canonical username expected by `relayLogin` — and `email` set to
 *      `adminEmail` for handoff SSO) with `role = 'admin'` and a PBKDF2 hash from
 *      `api/_lib/dbPasswords.js` (the exact envelope `relayHandler` verifies).
 *      - If the admin already exists, it is left untouched: password is NEVER
 *        reset by a replay/retry, and no second admin is inserted on a DB that
 *        already has users.
 *      - Never creates a second demo `accountant` account with a shared password.
 *   4. Executes the repository's canonical reference seed
 *      `drizzle/seeds/default_seed.sql` (chart of accounts, currencies, VAT
 *      settings, branches, product types, units, cost centers, cash boxes,
 *      default accounts, product categories, payroll components, document
 *      sequences and system roles) inside our outer transaction — the file's
 *      outermost `BEGIN;` / `COMMIT;` lines are unwrapped so everything commits
 *      or rolls back atomically.
 *
 * Secret hygiene:
 *   - The plaintext initial password is returned in the result object ONLY when
 *     this call created the admin user (`initialPassword`), never logged, never
 *     written into errors, and never stored in tenant records by this module.
 *   - Database URLs inside thrown error messages are credential-redacted.
 */

import { readFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPasswordNode } from '../../../api/_lib/dbPasswords.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_SEED_SQL_PATH = path.resolve(__dirname, '../../../drizzle/seeds/default_seed.sql');
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[A-Za-z0-9._-]{2,50}$/;
const ADVISORY_LOCK_KEY = 'maghz:tenant-bootstrap:v1';

let cachedSeedSql = null;

function redactUrl(text) {
  return String(text || '').replace(/:\/\/[^@\s/]*@/g, '://***@');
}

function loadDefaultSeedSql() {
  if (!cachedSeedSql) cachedSeedSql = readFileSync(DEFAULT_SEED_SQL_PATH, 'utf8');
  return cachedSeedSql;
}

/**
 * Generate a cryptographically random initial password (default 20 chars).
 * Always contains uppercase, lowercase and digits and satisfies the app's
 * 12+ chars letter+number policy. No ambiguous characters (0/O, 1/l/I).
 */
export function generateInitialPassword(length = 20) {
  const n = Math.max(12, Math.floor(Number(length) || 20));
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const pick = (set) => set[randomInt(set.length)];
  const chars = [pick(upper), pick(lower), pick(digits)];
  while (chars.length < n) chars.push(PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

/** Validate an explicitly supplied admin password against app policy (12+, letter + digit). */
export function isValidAdminPassword(pw) {
  const s = typeof pw === 'string' ? pw : '';
  return s.length >= 12 && s.length <= 1024 && /[A-Za-z]/.test(s) && /[0-9]/.test(s);
}

/**
 * Remove ONLY the file's top-level standalone `BEGIN;` and `COMMIT;` lines so
 * the caller's transaction owns the commit/rollback boundary. Refuses to run
 * if the shape is unexpected (so we never double-COMMIT silently).
 */
export function unwrapSeedTransaction(sqlText) {
  const text = String(sqlText || '');
  const beginMatches = text.match(/^BEGIN;\s*$/gm) || [];
  const commitMatches = text.match(/^COMMIT;\s*$/gm) || [];
  if (beginMatches.length !== 1 || commitMatches.length !== 1) {
    throw new Error('default seed SQL must contain exactly one standalone BEGIN; and one COMMIT; line');
  }
  return text.replace(/^BEGIN;\s*$/m, '').replace(/^COMMIT;\s*$/m, '');
}

async function defaultPoolFactory({ connectionString, ssl, max }) {
  const { default: pg } = await import('pg');
  return new pg.Pool({ connectionString, max: max || 1, connectionTimeoutMillis: 15_000, ...(ssl ? { ssl } : {}) });
}

/**
 * Bootstrap one tenant database after Drizzle migrations have been applied.
 *
 * Options:
 *   - databaseUrl (string, required)      tenant PostgreSQL URL
 *   - companyName (string, optional)      initial company display name
 *   - companyNameEn (string, optional)    initial English company name
 *   - adminEmail (string|null, optional)  admin email (used by handoff SSO + login display)
 *   - adminUsername (string, default 'admin')
 *   - adminPassword (string, optional)    explicit initial password (12+, letter+digit);
 *                                         omitted → strong random password generated in memory
 *   - currency (string, default 'YER')
 *   - poolFactory (optional async fn({ connectionString, ssl, max }) -> Pool) for tests
 *   - ssl (optional pg ssl config)
 *   - seedSqlOverride (string, optional — tests only)
 *
 * Returns `{ ok, companyId, adminId, adminUsername, adminEmail, companyCreated,
 *           adminCreated, alreadyBootstrapped, initialPassword }`.
 */
export async function bootstrapTenantDatabase({
  databaseUrl,
  companyName = '',
  companyNameEn = '',
  adminEmail = null,
  adminUsername = 'admin',
  adminPassword,
  currency = 'YER',
  poolFactory = null,
  ssl = undefined,
  seedSqlOverride,
} = {}) {
  const url = String(databaseUrl || '').trim();
  if (!/^postgres(?:ql)?:\/\//i.test(url)) {
    throw new Error('databaseUrl must be a postgres:// or postgresql:// URL');
  }
  const username = String(adminUsername || 'admin').trim();
  if (!USERNAME_RE.test(username)) {
    throw new Error('adminUsername is invalid (2-50 chars: letters, digits, dot, dash, underscore)');
  }
  const cleanEmail = adminEmail === null || adminEmail === undefined || String(adminEmail).trim() === ''
    ? null
    : String(adminEmail).trim().toLowerCase();
  if (cleanEmail && (!EMAIL_RE.test(cleanEmail) || cleanEmail.length > 254)) {
    throw new Error('adminEmail is invalid');
  }
  const hasExplicitPassword = adminPassword !== undefined && adminPassword !== null && String(adminPassword) !== '';
  if (hasExplicitPassword && !isValidAdminPassword(String(adminPassword))) {
    throw new Error('adminPassword must be 12-1024 characters and include letters and numbers');
  }
  const cleanCurrency = String(currency || 'YER').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(cleanCurrency)) throw new Error('currency must be a 3-letter ISO code');
  const cleanCompanyName = String(companyName || '').trim() || 'الشركة الرئيسية';
  const cleanCompanyNameEn = String(companyNameEn || '').trim() || null;

  const seedBody = unwrapSeedTransaction(seedSqlOverride ?? loadDefaultSeedSql());
  const factory = poolFactory || defaultPoolFactory;
  const pool = await factory({ connectionString: url, ssl, max: 1 });
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [ADVISORY_LOCK_KEY]);

    const companiesRes = await client.query('SELECT id FROM companies ORDER BY created_at ASC LIMIT 2');
    if (companiesRes.rows.length > 1) {
      throw new Error('tenant database has multiple companies — expected a single-company tenant database');
    }

    let companyId;
    let companyCreated = false;
    if (companiesRes.rows.length === 1) {
      companyId = companiesRes.rows[0].id;
    } else {
      const fiscalYearStart = `${new Date().getFullYear()}-01-01`;
      const insertedCompany = await client.query(
        `INSERT INTO companies (name, name_en, currency, tax_number, address, phone, email, date_format, decimal_places, calendar, fiscal_year_start)
         VALUES ($1, $2, $3, '', '', '', $4, 'yyyy-MM-dd', 2, 'gregorian', $5)
         RETURNING id`,
        [cleanCompanyName.slice(0, 255), cleanCompanyNameEn ? cleanCompanyNameEn.slice(0, 255) : null, cleanCurrency, cleanEmail || '', fiscalYearStart],
      );
      companyId = insertedCompany.rows[0].id;
      companyCreated = true;
    }

    const existingByUsername = await client.query(
      `SELECT id, username, email FROM users WHERE company_id = $1::uuid AND username = $2 LIMIT 1`,
      [companyId, username],
    );
    const userCountRes = await client.query('SELECT count(*)::int AS n FROM users WHERE company_id = $1::uuid', [companyId]);

    let adminRow = null;
    let adminCreated = false;
    let initialPassword = null;

    if (existingByUsername.rows.length > 0) {
      const row = existingByUsername.rows[0];
      if (cleanEmail && row.email && String(row.email).toLowerCase() !== cleanEmail) {
        throw new Error(`adminUsername "${username}" already exists with a different email in this tenant`);
      }
      adminRow = row;
      if (cleanEmail && !row.email) {
        await client.query('UPDATE users SET email = $2 WHERE id = $1 AND email IS NULL', [row.id, cleanEmail]);
        adminRow = { ...row, email: cleanEmail };
      }
    } else if (cleanEmail) {
      const byEmail = await client.query(
        `SELECT id, username, email FROM users WHERE company_id = $1::uuid AND lower(email) = lower($2) LIMIT 1`,
        [companyId, cleanEmail],
      );
      if (byEmail.rows.length > 0) adminRow = byEmail.rows[0];
    }

    if (adminRow) {
      adminRow = adminRow.id ? adminRow : { id: adminRow.id };
      // Fetch normalized username/email straight from the row for truthfulness.
      const fresh = await client.query('SELECT id, username, email FROM users WHERE id = $1', [adminRow.id]);
      adminRow = fresh.rows[0];
    } else {
      if (Number(userCountRes.rows[0]?.n || 0) > 0) {
        throw new Error('tenant database already has users — refusing to create a second bootstrap admin');
      }
      const plainPassword = hasExplicitPassword ? String(adminPassword) : generateInitialPassword(20);
      const passwordHash = hashPasswordNode(plainPassword);
      const insertedUser = await client.query(
        `INSERT INTO users (company_id, username, email, full_name, password_hash, role, is_active)
         VALUES ($1::uuid, $2, $3, 'مدير النظام', $4, 'admin', TRUE)
         RETURNING id, username, email`,
        [companyId, username, cleanEmail, passwordHash],
      );
      adminRow = insertedUser.rows[0];
      adminCreated = true;
      // Plaintext stays in this return value only — never stored on the DB row.
      initialPassword = plainPassword;
    }

    const adminId = adminRow.id;

    // Canonical reference seed (idempotent WHERE NOT EXISTS guards) — runs on
    // the same client and commits together with company + admin above.
    await client.query(seedBody);

    await client.query('COMMIT');
    return {
      ok: true,
      companyId: String(companyId),
      adminId: String(adminId),
      adminUsername: String(adminRow.username),
      adminEmail: adminRow.email ? String(adminRow.email) : null,
      companyCreated,
      adminCreated,
      alreadyBootstrapped: !adminCreated,
      initialPassword,
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore rollback failure */ }
    const msg = err instanceof Error ? err.message : String(err);
    const safe = new Error(redactUrl(msg));
    safe.cause = undefined;
    throw safe;
  } finally {
    client.release();
    if (pool && typeof pool.end === 'function') {
      try { await pool.end(); } catch { /* ignore */ }
    }
  }
}
