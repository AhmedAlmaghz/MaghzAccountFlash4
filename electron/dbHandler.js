import { ipcMain, app, safeStorage, BrowserWindow } from 'electron';
import pg from 'pg';
import { randomBytes, createHash, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { seedComprehensiveDemoData } from './seedDemoData.js';
// Single-source database primitives (URL parsing, pool config, password
// hashing) live in api/_lib/dbCore.js + dbPasswords.js — this file consumes
// them like every other runtime instead of mirroring them.
import { parseDbUrl, poolConfigFromParsed } from '../api/_lib/dbCore.js';
import { hashPasswordNode, verifyPasswordNode } from '../api/_lib/dbPasswords.js';

// Generate a strong random password (20 chars, mixed sets) when the operator
// does not supply one — so no known default credential ever exists.
function crypto_randPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(20);
  let out = '';
  for (let i = 0; i < 20; i++) out += chars[bytes[i] % chars.length];
  return out;
}

const { Pool } = pg;

let pool = null;
let querySeq = 0;
export const sessions = new Map();
const SESSION_TTL_MS = 30 * 60 * 1000;
// Sliding TTL alone would keep a stolen session alive forever as long as it
// stays active. Cap the absolute lifetime (8h) and sweep expired entries so a
// crashed renderer cannot leak tokens indefinitely.
const SESSION_MAX_LIFETIME_MS = 8 * 60 * 60 * 1000;
const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;
let sessionSweepTimer = null;

function sweepExpiredSessions() {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (session.expiresAt <= now || session.absoluteExpiresAt <= now) sessions.delete(token);
  }
  // Also sweep expired/revoked rows from the authoritative `sessions` table
  // so a stale session row never outlives its expiry (it does not affect
  // open sessions — they keep a DB row in the hot path via Map cache).
  pool.query('DELETE FROM sessions WHERE revoked_at IS NOT NULL OR expires_at < NOW()').catch((e) => {
    console.warn('[Sessions] sweep expired sessions (DB):', e?.message);
  });
}

function ensureSessionSweeper() {
  if (sessionSweepTimer) return sessionSweepTimer;
  sessionSweepTimer = setInterval(sweepExpiredSessions, SESSION_SWEEP_INTERVAL_MS);
  if (typeof sessionSweepTimer.unref === 'function') sessionSweepTimer.unref();
  return sessionSweepTimer;
}

// Canonical password policy — identical to passwordPolicyChecks in
// src/modules/auth/api.ts: 12+ chars, a letter (Latin/Arabic), a digit
// (ASCII or Arabic-Indic/Persian — Arabic keyboards emit the latter).
function validateNewPassword(password) {
  return typeof password === 'string'
    && password.length >= 12
    && /[A-Za-z\u0600-\u06FF]/.test(password)
    && /[\d\u0660-\u0669\u06F0-\u06F9]/.test(password);
}

// Authoritative session creation: inserts into `sessions` table (000003_sessions
// migration) + keeps the in-memory Map as a hot-path cache (per-call reads hit
// Map first). Token format stays base64url(randomBytes(32)) for backward compat.
export async function createSession(webContentsId, user, permissions, request = {}) {
  // Token is the DB uuid (same string serves as Map key + sessionToken payload)
  const token = randomUUID();
  const now = Date.now();
  const expiresAt = new Date(now + SESSION_TTL_MS);
  const absoluteExpiresAt = new Date(now + SESSION_MAX_LIFETIME_MS);
  sessions.set(token, {
    webContentsId,
    user,
    permissions,
    token,
    expiresAt,
    absoluteExpiresAt,
  });
  try {
    await pool.query(
      'INSERT INTO sessions (token, user_id, company_id, fingerprint, ip_address, user_agent, expires_at, absolute_expires_at, last_activity_at) ' +
      'VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, NOW()) ' +
      'ON CONFLICT (token) DO NOTHING',
      [token, user.id, user.companyId, request.fingerprint ?? null, request.ip_address ?? null, request.user_agent ?? null, expiresAt, absoluteExpiresAt],
    );
  } catch (err) {
    // Don't break login if the insert hits transient issues — session still works in memory.
    console.warn('[Sessions] createSession DB insert failed:', err?.message);
  }
  ensureSessionSweeper();
  return token;
}

// Shared cache+DB row builder (maps sessions table rows to the in-memory shape).
function parseRolePermissions(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  }
  return [];
}

export function mapUserRow(row) {
  return {
    id: row.id,
    companyId: row.company_id,
    username: row.username ?? null,
    email: row.email ?? null,
    fullName: row.full_name ?? null,
    phone: row.phone ?? null,
    photoUrl: row.photo_url ?? null,
    role: row.role ?? null,
    branchId: row.branch_id ?? null,
    isActive: row.is_active ?? false,
  };
}

export function mapSessionRow(row) {
  return {
    webContentsId: null,
    token: row.token,
    user: {
      id: row.user_id,
      companyId: row.company_id,
      username: row.username ?? null,
      email: row.email ?? null,
      fullName: row.full_name ?? null,
      phone: row.phone ?? null,
      photoUrl: row.photo_url ?? null,
      role: row.role ?? null,
      branchId: row.branch_id ?? null,
      isActive: row.is_active ?? true,
    },
    permissions: Array.isArray(row.permissions) ? row.permissions : [],
    expiresAt: new Date(row.expires_at).getTime(),
    absoluteExpiresAt: new Date(row.absolute_expires_at).getTime(),
  };
}

export function getSession(webContentsId, token) {
  // Token-based lookup (explicit sessionToken from preload) survives reloads:
  // after a renderer reload the webContentsId changes, but the token stays
  // valid. We migrate the session to the new webContentsId instead of
  // rejecting it — otherwise every reload would force a re-login and every
  // in-flight AI batch would die with "Authentication required".
  if (token) {
    const session = sessions.get(token);
    if (!session || session.expiresAt <= Date.now() || session.absoluteExpiresAt <= Date.now()) {
      if (token) sessions.delete(token);
      return null;
    }
    // Migrate session to the current webContents (reload / window recreation)
    if (session.webContentsId !== webContentsId) session.webContentsId = webContentsId;
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    return session;
  }
  const session = [...sessions.values()].find((candidate) => candidate.webContentsId === webContentsId);
  if (
    !session ||
    session.expiresAt <= Date.now() ||
    session.absoluteExpiresAt <= Date.now()
  ) {
    return null;
  }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  return session;
}

// Hydration: on app start (or re-attach), load active sessions from the
// `sessions` table into the Map (sessions := hot-path). Called from createPool().
export async function hydrateSessionsFromDb() {
  try {
    const res = await pool.query(
      'SELECT s.token, u.id AS user_id, u.company_id, u.username, u.email, u.full_name, u.phone, u.photo_url, u.role, u.branch_id, u.is_active, s.permissions, s.expires_at, s.absolute_expires_at ' +
      'FROM sessions s JOIN users u ON u.id = s.user_id ' +
      'WHERE s.revoked_at IS NULL AND s.expires_at > NOW() AND s.absolute_expires_at > NOW()',
    );
    const now = Date.now();
    for (const row of res.rows || []) {
      if (sessions.has(row.token)) continue;
      const sess = mapSessionRow(row);
      if (sess.expiresAt <= now || sess.absoluteExpiresAt <= now) continue;
      sess.webContentsId = -1;
      sessions.set(row.token, sess);
    }
  } catch (err) {
    console.warn('[Sessions] hydrateSessionsFromDb failed:', err?.message);
  }
}

// Invalidate every session belonging to a user (password change / deactivation /
// deletion must cut off all existing access immediately).
export async function revokeUserSessions(userId) {
  // Authoritative: mark DB rows revoked. Map entries are removed after.
  try {
    await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1::uuid AND revoked_at IS NULL', [userId]);
  } catch (err) {
    console.warn('[Sessions] revokeUserSessions DB update failed:', err?.message);
  }
  for (const [token, session] of sessions) {
    if (session.user.id === userId) sessions.delete(token);
  }
}

// Mirrors src/modules/auth/store.ts FALLBACK_PERMISSIONS so role-based users
// whose DB record has no explicit permissions still get the same access in the
// main process as they do in the renderer. Without this, SQL authorization in
// the main process would deny legitimate reads for manager/accountant/... roles.
// Canonical fallback matrix — MUST stay identical to
// src/modules/auth/store.ts FALLBACK_PERMISSIONS and pgliteAdapter
// SYSTEM_ROLES (parity pinned by src/test/permissionsParity.test.ts).
const FALLBACK_PERMISSIONS = {
  manager: [
    'core.view', 'accounting.view', 'accounting.create', 'accounting.edit', 'accounting.post',
    'inventory.view', 'inventory.create', 'inventory.edit', 'inventory.post',
    'sales.view', 'sales.create', 'sales.edit', 'sales.post',
    'pos.view', 'pos.create', 'pos.post',
    'purchases.view', 'purchases.create', 'purchases.edit', 'purchases.post',
    'manufacturing.view', 'manufacturing.create', 'manufacturing.edit', 'manufacturing.post',
    'hr.view', 'hr.create', 'hr.edit', 'hr.post',
    'crm.view', 'crm.create', 'crm.edit',
    'reports.view', 'reports.export',
    'settings.view',
    'ai.use',
  ],
  accountant: [
    'core.view',
    'accounting.view', 'accounting.create', 'accounting.edit', 'accounting.post',
    'inventory.view', 'inventory.post',
    'sales.view', 'sales.create', 'sales.edit',
    'purchases.view', 'purchases.create', 'purchases.edit', 'purchases.post',
    'manufacturing.view',
    'reports.view', 'reports.export',
    'ai.use',
  ],
  sales_rep: [
    'sales.own', 'sales.create', 'sales.edit',
    'pos.own', 'pos.create', 'pos.post',
    'inventory.own',
    'crm.own', 'crm.create', 'crm.edit',
    'reports.view',
    'ai.use',
  ],
  viewer: [
    'core.view', 'accounting.view', 'inventory.view', 'sales.view',
    'purchases.view', 'manufacturing.view', 'pos.view', 'reports.view',
  ],
};

function hasPermission(session, permission) {
  if (session.user.role === 'super_admin') return true;
  if (session.user.role === 'admin') {
    const restricted = ['core.edit'];
    if (restricted.includes(permission)) return false;
    return true;
  }
  if (session.permissions.includes(permission)) return true;
  const fallback = FALLBACK_PERMISSIONS[session.user.role];
  return !!fallback && fallback.includes(permission);
}

function hasAnyPermission(session, permissions) {
  return permissions.some((permission) => hasPermission(session, permission));
}

function isOwnOnly(session, module) {
  return hasPermission(session, `${module}.own`) && !hasPermission(session, `${module}.view`);
}

function canAccessOwnedRow(session, module, ownerId) {
  return !isOwnOnly(session, module) || String(ownerId || '') === String(session.user.id);
}

const COMPANY_REFERENCE_TABLES = new Set([
  'products', 'customers', 'suppliers', 'sales_invoices', 'boms', 'employees',
  'cash_boxes', 'product_types', 'product_categories', 'units', 'departments', 'accounts', 'users',
]);

async function assertCompanyReferences(table, values, companyId, errorMessage) {
  const ids = [...new Set((Array.isArray(values) ? values : [values])
    .map((value) => String(value || '').trim())
    .filter(Boolean))];
  if (ids.length === 0) return;
  if (!COMPANY_REFERENCE_TABLES.has(table)) throw new Error('Invalid company reference table');
  const result = await execQuery(
    pool,
    `SELECT id FROM ${table} WHERE company_id = $1::uuid AND id = ANY($2::uuid[])`,
    [companyId, ids],
  );
  if ((result.rows || []).length !== ids.length) throw new Error(errorMessage);
}

// ── PostgreSQL failure extraction ─────────────────────────────────────
// The SQLSTATE is the only machine-readable part of a driver error, and it
// dies at the IPC boundary: `error: err.message` shipped the English text
// ("violates foreign key constraint x_parent_id_fkey") and nothing else, so a
// renderer-side classifier could only pattern-match locale-dependent prose.
// This is the last place that still holds the real error object — extract the
// state here and ship a STABLE key. The wording lives in the renderer
// (src/core/utils/pgErrors.ts), so changing a message never has to be mirrored
// in this file, and PGlite (which never crosses this boundary) classifies the
// same SQLSTATEs through the same table.
const PG_STATE_CODES = {
  '23503': 'FK_VIOLATION',
  '23505': 'UNIQUE_VIOLATION',
  '23502': 'NOT_NULL_VIOLATION',
  '23514': 'CHECK_VIOLATION',
  '22001': 'VALUE_TOO_LONG',
  '22P02': 'INVALID_TEXT_REPRESENTATION',
  '40001': 'SERIALIZATION_FAILURE',
  '40P01': 'DEADLOCK_DETECTED',
  // 42601 is the class that covered the "LIMIT #,# syntax is not supported"
  // regression: it was falling into the generic DB_ERROR bucket, i.e. the user
  // saw "خطأ في قاعدة البيانات" for a malformed statement the code owned.
  '42601': 'SYNTAX_ERROR',
  // 42P10 = "no unique or exclusion constraint matching ON CONFLICT". A code
  // defect, not a data problem — it must never read as a generic DB failure.
  '42P10': 'INVALID_CONFLICT_TARGET',
  // Drift behind the shipped migrations (self-heal acts on exactly these two).
  '42703': 'UNDEFINED_COLUMN',
  '42P01': 'UNDEFINED_TABLE',
};

function pgFailurePayload(err) {
  if (!err || typeof err !== 'object') return null;
  // Five characters, digits for class 00-42 and letters beyond it (XX000,
  // P0001) — a digits-only test would drop half of SQLSTATE.
  const sqlState = typeof err.code === 'string' && /^[0-9A-Za-z]{5}$/.test(err.code) ? err.code : null;
  if (!sqlState) return null;
  return {
    code: PG_STATE_CODES[sqlState] || 'DB_ERROR',
    pgCode: sqlState,
    constraint: err.constraint ? String(err.constraint) : null,
    table: err.table ? String(err.table) : null,
    message: err.message ? String(err.message) : 'Database error',
  };
}

/** Failure envelope for every DB channel: raw message + machine key. */
function failureResponse(err) {
  const message = err && err.message ? String(err.message) : String(err);
  const pgFailure = pgFailurePayload(err);
  return pgFailure ? { success: false, error: pgFailure.message, pgFailure } : { success: false, error: message };
}

function sessionPublicData(session) {
  return { user: session.user, permissions: session.permissions };
}

// Privileged roles may never be created, granted, or reset by a plain admin —
// only super_admins manage them. Prevents settings.edit holders from
// escalating themselves or others to admin.
function canManageRole(session, role) {
  if (!role || !isAdminRole(role)) return true;
  return session.user.role === 'super_admin';
}

async function ensureAtLeastOneAdmin(companyId, excludeUserId = null) {
  const params = [companyId];
  let sql = `SELECT COUNT(*)::int AS cnt FROM users WHERE company_id = $1 AND is_active = true AND role IN ('admin','super_admin')`;
  if (excludeUserId) {
    sql += ` AND id <> $${params.length + 1}::uuid`;
    params.push(excludeUserId);
  }
  const res = await pool.query(sql, params);
  return Number(res.rows[0]?.cnt || 0) > 0;
}

async function assertBranchBelongsToCompany(branchId, companyId) {
  if (!branchId) return true;
  const res = await pool.query('SELECT 1 FROM branches WHERE id = $1::uuid AND company_id = $2', [branchId, companyId]);
  return res.rows.length > 0;
}

async function assertPostingPeriodsOpen(session, date) {
  const day = String(date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Posting date is required');
  const result = await pool.query(
    `SELECT 'tax' AS source, start_date, end_date, status
       FROM tax_periods
      WHERE company_id = $1::uuid AND $2::date BETWEEN start_date AND end_date
        AND status IN ('closed', 'filed')
     UNION ALL
     SELECT 'accounting' AS source, start_date, end_date, status
       FROM accounting_periods
      WHERE company_id = $1::uuid AND $2::date BETWEEN start_date AND end_date
        AND status = 'closed'
      LIMIT 1`,
    [session.user.companyId, day],
  );
  if (result.rows?.length) {
    const row = result.rows[0];
    throw new Error(`Posting period is closed (${row.source}: ${row.start_date} – ${row.end_date})`);
  }
}

function postingDateOnly(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  const match = String(value || '').match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] || '';
}

async function assertPostingPeriodsOpenOnClient(client, session, date) {
  const day = postingDateOnly(date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Posting date is required');
  await execQuery(client, 'LOCK TABLE tax_periods, accounting_periods IN SHARE MODE', []);

  const taxSql = `SELECT tp.start_date, tp.end_date, tp.status
                    FROM tax_periods tp
                   WHERE tp.company_id = $1::uuid
                     AND $2::date BETWEEN tp.start_date AND tp.end_date
                     AND tp.status IN ('closed', 'filed')
                   FOR UPDATE`;
  assertSqlAuthorized(session, taxSql, [session.user.companyId, day], { rawSql: true });
  const taxResult = await execQuery(client, taxSql, [session.user.companyId, day]);
  if (taxResult.rows?.length) {
    const row = taxResult.rows[0];
    throw new Error(`Posting period is closed (tax: ${row.start_date} – ${row.end_date})`);
  }

  const fiscalSql = `SELECT ap.start_date, ap.end_date, ap.status
                       FROM accounting_periods ap
                      WHERE ap.company_id = $1::uuid
                        AND $2::date BETWEEN ap.start_date AND ap.end_date
                        AND ap.status = 'closed'
                      FOR UPDATE`;
  assertSqlAuthorized(session, fiscalSql, [session.user.companyId, day], { rawSql: true });
  const fiscalResult = await execQuery(client, fiscalSql, [session.user.companyId, day]);
  if (fiscalResult.rows?.length) {
    const row = fiscalResult.rows[0];
    throw new Error(`Posting period is closed (accounting: ${row.start_date} – ${row.end_date})`);
  }
}

export async function deleteSession(session) {
  for (const [token, candidate] of sessions) {
    if (candidate === session) sessions.delete(token);
  }
  if (session?.token) {
    try {
      await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE token = $1', [session.token]);
    } catch (err) {
      console.warn('[Sessions] deleteSession DB delete failed:', err?.message);
    }
  }
}

// Shared session gate for cross-process handlers (AI harness). Validates the
// token against the sender's webContents and optionally enforces a permission.
// Returns { ok: true, session } or { ok: false, error }.
export function authenticateIpcSession(event, sessionToken, { permission } = {}) {
  const session = getSession(event.sender.id, sessionToken);
  if (!session) return { ok: false, error: 'Login required' };
  if (permission && !hasPermission(session, permission)) {
    return { ok: false, error: 'Permission denied' };
  }
  return { ok: true, session };
}

// ─── Destructive / onboarding channel guards ─────────────────────────────────
// These channels reconfigure the DB connection or wipe/seed data. DENY BY
// DEFAULT — they are only reachable by:
//   1. an authenticated admin session, or
//   2. during first-run bootstrap (no company exists yet — an unreachable DB
//      cannot hold company data, so a failing pool counts as bootstrap too), or
//   3. development mode.
// `confirm` + admin password re-entry is additionally required for the
// destructive "clear all" path.

function isDevMode() {
  return process.env.NODE_ENV === 'development' || process.argv.includes('--dev');
}

async function hasAnyCompany() {
  const res = await pool.query('SELECT 1 FROM companies LIMIT 1');
  return res.rows.length > 0;
}

function isAdminRole(role) {
  return role === 'admin' || role === 'super_admin';
}

function isAdminSession(session) {
  return !!session && isAdminRole(session.user.role);
}

// Deny-by-default gate: once a company exists, only an authenticated admin
// (or dev mode) may invoke onboarding channels. Previously this function
// returned silently when `requireNoCompany` was false, letting unauthenticated
// renderer code reconfigure the DB pool or seed data.
async function assertOnboardingAllowed(event, sessionToken) {
  const session = getSession(event.sender.id, sessionToken);
  if (isAdminSession(session)) return session;
  if (isDevMode()) return session || null;
  let companyExists = false;
  try {
    companyExists = await hasAnyCompany();
  } catch {
    // Pool broken / DB unreachable — cannot contain company data. The
    // onboarding channels exist precisely to (re)establish this connection.
    companyExists = false;
  }
  if (companyExists) {
    // Phase-25 recovery valve: a company WITHOUT any user (e.g. demo seed
    // committed the company then its own transaction failed) can never be
    // logged into, yet this lock made every retry permanently impossible.
    // A userless company is by definition an unfinished setup — allow the
    // onboarding channels to finish it. A company WITH users stays locked.
    try {
      const users = await pool.query('SELECT 1 FROM users LIMIT 1');
      if (users.rows.length > 0) {
        const err = new Error('Not allowed after initial setup');
        err.code = 'setup-locked';
        throw err;
      }
    } catch (err) {
      if (err && err.code === 'setup-locked') throw err;
      // Users table unreadable (fresh schema) — treat as unfinished setup.
    }
  }
  return session || null;
}

/**
 * Vault-channel gate (saved connections: list/save/remove/set-active).
 *
 * Deliberately OPEN without a session. These channels manage WHERE the pool
 * points on this machine — they never return row data and never hand out a
 * secret:
 *   - list → metadata only (host/user/database; the secret stays encrypted)
 *   - save → persists a URL the renderer already holds (the user pasted it)
 *   - remove → deletes a local entry
 *   - set-active → repoints the pool; every subsequent DATA access still
 *     needs a session (db:internal-query, db:rpc:*, auth:*) and logging in
 *     to the new target needs its own valid credentials there.
 * Pointing the app at an attacker server harvests nothing by itself: the
 * victim's real database is untouched, and reading anything requires a
 * login the attacker cannot forge. (A renderer already running attacker
 * code can keylog anyway — the vault gate was never that boundary.)
 * The vault file itself is per-OS-user (app.getPath('userData')), so one
 * machine user's repointing cannot move another's.
 *
 * The strict gate made this a deadlock: a fresh install runs PGlite, so the
 * renderer never calls electronAuth.login (mainAuthBridge returns null below
 * mode 'pg') and the preload sessionToken stays null. With no session and a
 * server already holding a company, assertOnboardingAllowed threw
 * 'setup-locked' — so the one action that ESCAPES PGlite required the
 * session that only leaving PGlite can create. Verified on desktop with a
 * configured .env.local pointing at a seeded database.
 *
 * Mutating the DATABASE ITSELF (db:update-config, db:clear-all, db:seed-*)
 * keeps the strict admin-or-fresh gate: those write rows, not just a target.
 */
async function assertVaultAllowed(event, sessionToken, opts = {}) {
  const session = getSession(event.sender.id, sessionToken);
  if (opts.mutate) {
    // Repointing the pool (save/remove/set-active) picks WHICH database the
    // whole app talks to — a viewer-grade live session must not do that:
    // settings.edit required whenever a session exists. With NO session we
    // keep the documented bootstrap path (fresh PGlite installs have no
    // main-process session by construction — requiring one deadlocked the
    // escape hatch once already, Phase-28 note above); the vault file is
    // per-OS-user and switching still demands a target-DB login.
    if (session) {
      if (!hasPermission(session, 'settings.edit')) {
        throw Object.assign(new Error('Permission denied'), { code: 'PERMISSION_DENIED' });
      }
      return session;
    }
    return null;
  }
  // Read-only list: any live session is identified; without one this is the
  // bootstrap move out of PGlite and is allowed by construction (note above).
  return session || null;
}

/**
 * Stable denial envelope for onboarding-gated channels: the renderer maps
 * `code` (not prose) to guidance — e.g. `setup-locked` tells the settings
 * UI to ask for an admin server login instead of showing a dead end.
 */
function gateDenied(err) {
  const code = err && typeof err.code === 'string' ? err.code : undefined;
  return { success: false, error: err instanceof Error ? err.message : String(err), ...(code ? { code } : {}) };
}

/**
 * Weaker gate for read-only probes (db:test-connection): any authenticated
 * main-process session may test connectivity — admins AND regular users.
 * Unauthenticated callers still fall back to the onboarding rule, so a
 * renderer with no session cannot probe the network on a set-up machine.
 * Mutations (save/set-active/seed/clear) keep the strict admin-or-fresh
 * assertOnboardingAllowed below.
 */
async function assertSessionOrSetup(event, sessionToken) {
  const session = getSession(event.sender.id, sessionToken);
  if (session) return session;
  return assertOnboardingAllowed(event, sessionToken);
}

async function verifyAdminPassword(username, password, companyId) {
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
    return { ok: false, error: 'Invalid admin credentials' };
  }
  // usernames are unique only per company — scope the lookup to the caller's
  // company so a same-named admin from another tenant can never authorize.
  const params = [username.trim()];
  let scope = '';
  if (companyId) {
    scope = ' AND company_id = $2';
    params.push(companyId);
  }
  const res = await pool.query(
    `SELECT id, password_hash, role FROM users WHERE username = $1${scope} AND is_active = TRUE LIMIT 1`,
    params
  );
  const row = res.rows[0];
  if (!row || (row.role !== 'admin' && row.role !== 'super_admin') || !verifyPasswordNode(password, row.password_hash)) {
    return { ok: false, error: 'Invalid admin credentials' };
  }
  return { ok: true, user: row };
}

function writeSecurityAudit(entry) {
  try {
    const logPath = path.join(app.getPath('userData'), 'security-audit.log');
    fs.appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch (err) {
    console.error('[SEC] Failed to write security audit:', err.message);
  }
}

// ─── Login rate limiting ─────────────────────────────────────────────────────
// Brute-force protection keyed by sender (webContents) AND by username. The
// username bucket is what matters across app restarts within a session — an
// attacker cannot escape it by rotating windows.
const LOGIN_LIMIT_PER_WINDOW = 5;
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_LOCKOUT_MS = 5 * 60 * 1000;
const loginAttempts = new Map();

function checkLoginAttempt(key) {
  const now = Date.now();
  const bucket = loginAttempts.get(key);
  if (!bucket || now >= bucket.resetAt) return { allowed: true, remaining: LOGIN_LIMIT_PER_WINDOW };
  if (bucket.count >= LOGIN_LIMIT_PER_WINDOW) {
    return { allowed: false, retryAfterMs: bucket.resetAt - now };
  }
  return { allowed: true, remaining: LOGIN_LIMIT_PER_WINDOW - bucket.count };
}

function recordFailedLogin(key) {
  const now = Date.now();
  const bucket = loginAttempts.get(key);
  if (!bucket || now >= bucket.resetAt) {
    loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS + (bucket ? LOGIN_LOCKOUT_MS : 0) });
    return;
  }
  bucket.count += 1;
  if (bucket.count >= LOGIN_LIMIT_PER_WINDOW) {
    // Threshold reached: extend the window into a lockout.
    bucket.resetAt = now + LOGIN_LOCKOUT_MS;
  }
}

function clearLoginAttempts(usernameKey, senderKey) {
  loginAttempts.delete(usernameKey);
  loginAttempts.delete(senderKey);
}

function loginAttemptDenied(event, username) {
  const senderKey = `wc:${event.sender.id}`;
  const usernameKey = `u:${String(username || '').trim().toLowerCase()}`;
  const senderCheck = checkLoginAttempt(senderKey);
  if (!senderCheck.allowed) return senderCheck;
  const userCheck = checkLoginAttempt(usernameKey);
  if (!userCheck.allowed) return userCheck;
  recordFailedLogin(senderKey);
  recordFailedLogin(usernameKey);
  return null;
}

// Whitelist mapping EVERY business table (exact names) to its owning module.
// Tables are extracted from the SQL text itself (FROM/JOIN/INSERT INTO/UPDATE
// targets; CTE aliases are excluded), so renaming or joining a table always
// resolves to an explicit rule. A table with no rule can never be reached
// through the renderer SQL channel.
//
// Semantics:
// - READ:  requires module.view — or module.own, so roles scoped to their own
//   records (e.g. sales_rep) can still run list pages and resolve JOINed
//   display names.
// - WRITE: accepts any of module.create/.edit/.post (posting an invoice is a
//   sales flow even though it touches accounting tables too).
// - readAny/writeAny: cross-module reference & configuration data used by
//   every business flow (currency formatting, journal generation, voucher
//   forms, user JOINs). audit_logs stays append-only from business flows.
const SQL_MODULE_TABLE_RULES = [
  { module: 'settings', tables: ['roles'] },
  { module: 'settings', tables: ['audit_logs'], writeAny: true },
  { module: 'settings', tables: ['settings', 'companies', 'branches', 'currencies', 'users', 'units', 'cash_boxes', 'vat_settings', 'default_accounts'], readAny: true, writePermissions: ['settings.create', 'settings.edit', 'settings.post'] },
  // Document numbering is consumed by every create flow (invoices, products,
  // employees, work orders, ...) — writers only need to hold ANY create right.
  {
    module: 'settings',
    tables: ['document_sequences'],
    readAny: true,
    writePermissions: [
      'settings.edit', 'accounting.create', 'sales.create', 'purchases.create',
      'inventory.create', 'hr.create', 'manufacturing.create', 'crm.create',
      'pos.create',
    ],
  },
  { module: 'accounting', tables: ['accounts'], readAny: true },
  { module: 'accounting', tables: ['cost_centers', 'receipt_vouchers', 'payment_vouchers', 'fixed_assets', 'accounting_periods'] },
  {
    module: 'accounting',
    tables: ['tax_periods'],
    readAny: true,
    writePermissions: ['accounting.create', 'accounting.edit', 'accounting.post'],
  },
  // GL tables are ALSO written by cross-module posting flows: HR payroll runs
  // (gross-up entry), end-of-service accrual/settlement and POS checkout
  // (mixed cash/credit sale entry) book through the same journal machinery.
  // READS of transactions/journal_entries stay accounting.view/own — POS
  // cashiers never read the GL.
  {
    module: 'accounting',
    tables: ['transactions', 'journal_entries'],
    readPermissions: ['accounting.view', 'accounting.own', 'reports.view'],
    writePermissions: [
      'accounting.create', 'accounting.edit', 'accounting.post',
      'hr.create', 'hr.edit',
      'sales.create', 'sales.edit', 'sales.post',
      'purchases.create', 'purchases.edit', 'purchases.post',
      'inventory.create', 'inventory.edit', 'inventory.post',
      'manufacturing.create', 'manufacturing.edit', 'manufacturing.post',
      'pos.create', 'pos.post',
    ],
  },
  // products is the POS catalog (grid + barcode search) — cashiers hold no
  // inventory right, so reads also accept pos.view/pos.own. Writes stay
  // inventory-only.
  {
    module: 'inventory',
    tables: ['products', 'product_types', 'product_categories', 'product_product_categories', 'product_units'],
    readPermissions: ['inventory.view', 'inventory.own', 'pos.view', 'pos.own'],
  },
  // stock is touched by the POS checkout batch (ensure rows + decrement) —
  // same cross-module write precedent as stock_movements below.
  { module: 'inventory', tables: ['stock', 'stock_adjustments', 'stock_adjustment_lines', 'warehouse_transfers', 'warehouse_transfer_lines', 'inventory_layers'], writePermissions: ['inventory.create', 'inventory.edit', 'inventory.post', 'manufacturing.create', 'manufacturing.edit', 'manufacturing.post', 'pos.create', 'pos.post'] },
  // Warehouses & stock movements are touched by cross-module posting flows:
  // completing a work order books material consumption (out) and finished
  // goods (in) against the first warehouse; POS checkout decrements stock
  // renderer-composed through the transaction channel — same precedent.
  { module: 'inventory', tables: ['warehouses'], readAny: true, writePermissions: ['inventory.create', 'inventory.edit', 'inventory.post', 'manufacturing.create', 'manufacturing.edit', 'manufacturing.post'] },
  { module: 'inventory', tables: ['stock', 'stock_movements', 'warehouses'], writePermissions: ['inventory.create', 'inventory.edit', 'inventory.post', 'manufacturing.create', 'manufacturing.edit', 'manufacturing.post', 'pos.create', 'pos.post'] },
  // sales_invoices + lines must be listed BEFORE the general sales rule:
  // assertSqlAuthorized uses .find() (first matching rule wins). POS cashiers
  // write invoices through composed RPC handlers holding pos.create/pos.post
  // instead of sales.*; reads stay gated on sales.view/sales.own (cashier
  // roles carry sales.own — see FALLBACK_PERMISSIONS).
  {
    module: 'sales',
    tables: ['sales_invoices', 'sales_invoice_lines'],
    readPermissions: ['sales.view', 'sales.own', 'pos.view', 'pos.own', 'reports.view'],
    writePermissions: ['sales.create', 'sales.edit', 'sales.post', 'pos.create', 'pos.post'],
  },
  // customers BEFORE the general rule: POS cashiers pick a customer for
  // credit sales with only pos.view/pos.own (no sales right).
  // customers — read by POS cashiers (credit-sale picker) with pos.view/own;
  // balance writes come from the POS checkout batch (credit part → Debtors
  // ledger column), same cross-module precedent as the JE/stock rules.
  { module: 'sales', tables: ['customers'], readPermissions: ['sales.view', 'sales.own', 'pos.view', 'pos.own'], writePermissions: ['sales.create', 'sales.edit', 'sales.post', 'pos.create', 'pos.post'] },
  { module: 'sales', tables: ['sales_returns', 'sales_return_lines', 'quotations', 'quotation_lines', 'customers'] },
  // POS shifts + payments are owned by the pos module; the checkout RPC runs
  // main-process-side with its own guards, this rule covers direct reads.
  // Reports also need to read shifts/payments for POS analytics.
  { module: 'pos', tables: ['pos_shifts', 'pos_payments'], readPermissions: ['pos.view', 'pos.own', 'reports.view'] },
  { module: 'purchases', tables: ['purchase_invoices', 'purchase_invoice_lines', 'purchase_orders', 'purchase_order_lines', 'purchase_returns', 'purchase_return_lines', 'suppliers'] },
  { module: 'hr', tables: ['employees', 'payroll_runs', 'payroll_lines', 'payroll_components', 'departments', 'attendance', 'leaves', 'end_of_service'] },
  { module: 'crm', tables: ['leads', 'opportunities', 'tasks', 'activities'] },
  { module: 'manufacturing', tables: ['boms', 'bom_lines', 'work_orders', 'work_order_consumptions'] },
  // Sessions/messages ride dedicated ai:* IPC channels (own pool + session
  // auth), but the durable USAGE LEDGER and the JOB QUEUE are written from the
  // renderer through getDbAdapter() → db:internal-query → this guard. Without
  // them here every such statement died with "SQL operation not permitted":
  // ai_usage_log swallowed its own error (fire-and-forget metering) so the
  // usage ledger was silently dead in desktop-PG, and the batch worker could
  // not run at all. `ai.use` is the permission the chat engine already holds
  // — it is what the tools carry, so the two surfaces agree.
  {
    module: 'ai',
    tables: ['ai_usage_log', 'ai_job_batches', 'ai_job_items', 'ai_job_item_deps'],
    readPermissions: ['ai.use'],
    writePermissions: ['ai.use'],
  },
  { module: 'ai', tables: ['ai_chat_sessions', 'ai_chat_messages'] },
  // Analytics views (migrations 0019/0020): read-only projections.
  // writePermissions [] denies every write at this layer (views are not
  // updatable anyway); reads accept the owning module view/own or reports.view.
  { module: 'sales', tables: ['v_sales_invoices_full', 'v_sales_invoice_lines_full', 'v_sales_returns_full', 'v_sales_return_lines_full', 'v_quotations_full', 'v_quotation_lines_full', 'v_customers_full', 'v_customer_ledger', 'v_ar_aging', 'v_monthly_sales_summary', 'v_monthly_sales_by_product'], readPermissions: ['sales.view', 'sales.own', 'reports.view'], writePermissions: [] },
  { module: 'purchases', tables: ['v_purchase_invoices_full', 'v_purchase_invoice_lines_full', 'v_purchase_returns_full', 'v_purchase_return_lines_full', 'v_purchase_orders_full', 'v_purchase_order_lines_full', 'v_suppliers_full', 'v_supplier_ledger', 'v_ap_aging', 'v_monthly_purchases_summary'], readPermissions: ['purchases.view', 'purchases.own', 'reports.view'], writePermissions: [] },
  { module: 'accounting', tables: ['v_accounts_full', 'v_transactions_full', 'v_journal_entries_full', 'v_receipts_full', 'v_payments_full', 'v_cash_boxes_full', 'v_cash_box_movements', 'v_account_monthly_movements', 'v_account_ledger', 'v_monthly_financial_summary', 'v_vat_operations', 'v_cash_box_monthly_summary', 'v_business_documents', 'v_tax_periods_full'], readPermissions: ['accounting.view', 'accounting.own', 'reports.view'], writePermissions: [] },
  { module: 'inventory', tables: ['v_products_full', 'v_product_categories_full', 'v_stock_by_warehouse', 'v_stock_movements_full', 'v_inventory_layers_full', 'v_stock_adjustments_full', 'v_stock_adjustment_lines_full', 'v_warehouse_transfers_full', 'v_warehouse_transfer_lines_full', 'v_product_performance', 'v_product_ledger'], readPermissions: ['inventory.view', 'inventory.own', 'reports.view'], writePermissions: [] },
  { module: 'hr', tables: ['v_employees_full', 'v_attendance_full', 'v_leaves_full', 'v_payroll_runs_full', 'v_payroll_lines_full', 'v_end_of_service_full', 'v_departments_full'], readPermissions: ['hr.view', 'hr.own', 'reports.view'], writePermissions: [] },
  { module: 'pos', tables: ['v_pos_shifts_full', 'v_pos_payments_full'], readPermissions: ['pos.view', 'pos.own', 'reports.view'], writePermissions: [] },
  { module: 'manufacturing', tables: ['v_boms_full', 'v_bom_lines_full', 'v_work_orders_full', 'v_work_order_consumptions_full'], readPermissions: ['manufacturing.view', 'manufacturing.own', 'reports.view'], writePermissions: [] },
  { module: 'crm', tables: ['v_leads_full', 'v_opportunities_full', 'v_tasks_full', 'v_activities_full'], readPermissions: ['crm.view', 'crm.own', 'reports.view'], writePermissions: [] },
  { module: 'settings', tables: ['v_units_full', 'v_product_types_full', 'v_branches_full'], readPermissions: ['settings.view', 'reports.view'], writePermissions: [] },
  // Saved explorer queries: small CRUD through the generic channel; owner
  // scoping stays in the SQL predicates (owner_user_id = session user).
  { module: 'reports', tables: ['saved_analytics_queries'], readPermissions: ['reports.view', 'reports.custom'], writePermissions: ['reports.view', 'reports.custom'] },
];

const TABLE_TARGET_PATTERN = /\b(?:from|join|into|update)\s+([a-z_][a-z0-9_]*)/gi;
const WRITE_TARGET_PATTERN = /\b(?:insert\s+into|update|delete\s+from|merge\s+into)\s+([a-z_][a-z0-9_]*)/gi;
// A CTE name is only a definition after WITH or after a comma separating
// sibling CTEs (`WITH a AS (...), b AS (...)`). Requiring a word boundary
// before the comma missed every sibling CTE — the second and later names
// leaked into extractTableNames as tables and were rejected as rule-less
// tables ("SQL operation not permitted"). A comma can never precede an
// identifier in `name AS (` form outside a CTE list, so this is exact.
// `,ins AS (` — a sibling CTE whose comma is NOT followed by whitespace — was
// read as a table (`FROM ins`), had no module rule, and killed the statement
// with "SQL operation not permitted" (the invoice-creation RPCs end with
// `,ins AS (SELECT id FROM inv)`). Whitespace after the comma is optional.
const CTE_NAME_PATTERN = /(?:\bwith\s+|,\s*)([a-z_][a-z0-9_]*)\s+as\s*\(/gi;
const SQL_NON_TABLE_TOKENS = new Set(['select', 'values', 'lateral', 'only', 'where', 'returning', 'set', 'unnest']);
const RAW_SQL_FORBIDDEN_TABLES = new Set();
const RAW_SQL_APPEND_ONLY_TABLES = new Set(['audit_logs']);
const RAW_SQL_CHILD_TABLES = new Set([
  'product_product_categories', 'warehouse_transfer_lines', 'quotation_lines',
  'sales_invoice_lines', 'sales_return_lines', 'purchase_invoice_lines',
  'purchase_order_lines', 'purchase_return_lines', 'bom_lines',
  'work_order_consumptions', 'payroll_lines', 'stock_adjustment_lines',
]);
const RAW_SQL_TENANT_TABLES = new Set(
  SQL_MODULE_TABLE_RULES.flatMap((rule) => rule.tables).filter((table) => !RAW_SQL_CHILD_TABLES.has(table)),
);
const RAW_SQL_CHILD_PARENT_RULES = new Map([
  ['product_product_categories', { parentTable: 'products', foreignKey: 'product_id' }],
  ['warehouse_transfer_lines', { parentTable: 'warehouse_transfers', foreignKey: 'transfer_id' }],
  ['quotation_lines', { parentTable: 'quotations', foreignKey: 'quotation_id' }],
  ['sales_invoice_lines', { parentTable: 'sales_invoices', foreignKey: 'invoice_id' }],
  ['sales_return_lines', { parentTable: 'sales_returns', foreignKey: 'return_id' }],
  ['purchase_invoice_lines', { parentTable: 'purchase_invoices', foreignKey: 'invoice_id' }],
  ['purchase_order_lines', { parentTable: 'purchase_orders', foreignKey: 'order_id' }],
  ['purchase_return_lines', { parentTable: 'purchase_returns', foreignKey: 'return_id' }],
  ['bom_lines', { parentTable: 'boms', foreignKey: 'bom_id' }],
  ['work_order_consumptions', { parentTable: 'work_orders', foreignKey: 'work_order_id' }],
  ['payroll_lines', { parentTable: 'payroll_runs', foreignKey: 'payroll_run_id' }],
  ['stock_adjustment_lines', { parentTable: 'stock_adjustments', foreignKey: 'adjustment_id' }],
]);
const RAW_SQL_FORBIDDEN_COLUMN_PATTERN = /\b(?:password_hash|secret|private_key|api_key)\b/i;
const DELETE_AS_EDIT_TABLES = new Set([
  'sales_invoice_lines', 'quotation_lines', 'sales_return_lines',
  'purchase_invoice_lines', 'purchase_order_lines', 'purchase_return_lines',
  'bom_lines', 'work_order_consumptions', 'payroll_lines',
  'product_product_categories', 'warehouse_transfer_lines', 'pos_payments',
  'stock_adjustment_lines',
]);
const FINANCIAL_UPDATE_RULES = new Map([
  ['sales_invoices', { permission: 'sales.post', fields: /\b(?:status|paid_amount|base_currency_paid|payment_type|subtotal|discount_amount|vat_amount|total_amount)\b/ }],
  ['sales_invoice_lines', { permission: 'sales.post', fields: /\b(?:quantity|unit_price|line_total|base_currency_line_total|unit_cost)\b/ }],
  ['sales_returns', { permission: 'sales.post', fields: /\b(?:status|total_amount|vat_amount|payment_type)\b/ }],
  ['sales_return_lines', { permission: 'sales.post', fields: /\b(?:quantity|unit_price|line_total|base_quantity)\b/ }],
  ['receipt_vouchers', { permission: 'accounting.post', fields: /\b(?:status|amount|amount_applied|base_currency_applied)\b/ }],
  ['payment_vouchers', { permission: 'accounting.post', fields: /\b(?:status|amount|amount_applied|base_currency_applied)\b/ }],
  ['transactions', { permission: 'accounting.post', fields: /\b(?:status|total_amount)\b/ }],
  ['tax_periods', { permission: 'accounting.post', fields: /\bstatus\b/ }],
  ['accounting_periods', { permission: 'accounting.post', fields: /\bstatus\b/ }],
  ['pos_shifts', { permission: 'pos.post', fields: /\b(?:status|closing_amount|expected_amount|difference)\b/ }],
  ['work_orders', { permission: 'manufacturing.post', fields: /\b(?:status|produced_quantity|total_cost)\b/ }],
  ['stock_adjustments', { permission: 'inventory.post', fields: /\b(?:status|system_qty|actual_qty|difference)\b/ }],
]);
// Statement-level commands. Anchored at statement start so `UPDATE ... SET`
// (legitimate everywhere) is not confused with the PG `SET` configuration
// command — the previous unanchored /\bset\b/ silently blocked every UPDATE.
const FORBIDDEN_STATEMENT_PATTERN = /^\s*(set|show|begin|commit|rollback|copy|listen|notify|vacuum|analyze|explain|prepare|execute|deallocate|create|drop|alter|truncate|grant|revoke|merge|do|call|refresh|reindex|comment)\b/i;

function extractTableNames(sql) {
  const normalized = String(sql || '').toLowerCase();
  const ctes = new Set();
  for (const m of normalized.matchAll(CTE_NAME_PATTERN)) ctes.add(m[1]);
  // Phase-54: defined aliases — EXTRACT(YEAR FROM NOW()) / FROM a.date
  // must not read the function/alias as a table. Collect FROM/JOIN and
  // subquery aliases first; a capture followed by '.' is a qualified
  // column ref when it is an alias, else schema.table -> table.
  const aliases = new Set();
  for (const m of normalized.matchAll(/\b(?:from|join)\s+(?:lateral\s+)?([a-z_][a-z0-9_]*)(?:\s+(?:as\s+)?([a-z_][a-z0-9_]*))?/gi)) {
    if (m[2] && !['on', 'where', 'group', 'order', 'limit', 'offset', 'left', 'right', 'inner', 'join', 'union'].includes(m[2])) aliases.add(m[2]);
  }
  for (const m of normalized.matchAll(/\)\s+(?:as\s+)?([a-z_][a-z0-9_]*)/gi)) aliases.add(m[1]);
  const names = new Set();
  for (const m of normalized.matchAll(TABLE_TARGET_PATTERN)) {
    let name = m[1];
    if (ctes.has(name) || SQL_NON_TABLE_TOKENS.has(name)) continue;
    const after = normalized[m.index + m[0].length];
    if (after === '(') continue; // function in FROM/JOIN position (unnest(...), now() via EXTRACT)
    if (after === '.') {
      if (aliases.has(name)) continue; // qualified column via alias: EXTRACT(MONTH FROM a.date)
      const mm = /^\.([a-z_][a-z0-9_]*)/.exec(normalized.slice(m.index + m[0].length));
      if (mm) name = mm[1]; // schema-qualified ref: schema.table -> table
    }
    if (ctes.has(name) || SQL_NON_TABLE_TOKENS.has(name)) continue;
    names.add(name);
  }
  return names;
}

function moduleWritePermissions(module) {
  return [`${module}.create`, `${module}.edit`, `${module}.post`];
}

/**
 * Scan helpers for INSERT tenant scoping. VALUES tuples and SELECT lists
 * may embed parenthesized subqueries — `(SELECT id FROM new_tx)` leads
 * every journal_entries insert — whose commas/parens must neither split
 * the list nor terminate it. The previous `[^)]*` regex truncated every
 * JE insert at the CTE subquery, so rawTenantScopeIsValid rejected every
 * desktop document posting with "Cross-company access denied".
 */
function scanSqlFragment(s, { stopAtTopLevelWords = [] } = {}) {
  const items = [];
  let depth = 0;
  let inQuote = false;
  let current = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuote) {
      current += ch;
      if (ch === "'") {
        if (s[i + 1] === "'") { current += s[++i]; } else { inQuote = false; }
      }
      continue;
    }
    if (ch === "'") { inQuote = true; current += ch; continue; }
    if (ch === '(') { depth++; current += ch; continue; }
    if (ch === ')') {
      if (depth === 0) { items.push(current); return { items, rest: s.slice(i) }; }
      depth--; current += ch; continue;
    }
    if (depth === 0 && ch === ',') { items.push(current); current = ''; continue; }
    if (depth === 0 && stopAtTopLevelWords.length > 0) {
      const rest = s.slice(i).toLowerCase();
      const hit = stopAtTopLevelWords.find((w) => rest.startsWith(w));
      if (hit) { items.push(current); return { items, rest: s.slice(i) }; }
    }
    current += ch;
  }
  items.push(current);
  return { items, rest: '' };
}

/**
 * Positional INSERT scoping: the placeholder sitting in the company_id
 * column position (VALUES tuples — every row — or a bare SELECT list
 * item) must bind the session company. Fail-closed on any shape the
 * scanner cannot prove.
 */
function insertCompanyScopeValid(normalized, table, params, companyId) {
  const escapedTable = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const insertMatch = new RegExp(`\\binsert\\s+into\\s+${escapedTable}\\s*\\(([^)]*)\\)`, 'i').exec(normalized);
  if (!insertMatch) return false;
  const columns = insertMatch[1].split(',').map((c) => c.trim());
  const companyColumnIndex = columns.indexOf('company_id');
  if (companyColumnIndex < 0) return false;
  const rest = normalized.slice(insertMatch.index + insertMatch[0].length);
  const bindOk = (placeholderIdx) => String(params[placeholderIdx - 1] || '') === String(companyId);

  const valuesMatch = /^\s*values\b/i.exec(rest);
  if (valuesMatch) {
    // Parse every top-level tuple; each row's company slot must bind.
    let tail = rest.slice(valuesMatch[0].length);
    let tuples = 0;
    for (;;) {
      const trimmed = tail.replace(/^\s+/, '');
      if (!trimmed.startsWith('(')) break;
      const { items, rest: after } = scanSqlFragment(trimmed.slice(1));
      tuples++;
      const item = (items[companyColumnIndex] || '').trim();
      const m = /\$(\d+)/.exec(item);
      if (!m || !bindOk(Number(m[1]))) return false;
      tail = after.replace(/^\s*(,)?\s*/, '');
      if (!tail.startsWith('(')) break;
    }
    return tuples > 0;
  }

  const selectMatch = /^\s*select\b/i.exec(rest);
  if (selectMatch) {
    const listSql = rest.slice(selectMatch[0].length);
    const { items } = scanSqlFragment(listSql, { stopAtTopLevelWords: [' from ', ' where ', ' returning ', ' on conflict '] });
    const item = (items[companyColumnIndex] || '').trim();
    const m = /^\$(\d+)(::[a-z_][a-z0-9_]*)?$/.exec(item);
    return !!m && bindOk(Number(m[1]));
  }
  return false;
}

function rawTenantScopeIsValid(sql, params, companyId, tenantTables) {
  if (tenantTables.length === 0) return true;
  if (!params.some((value) => String(value || '') === String(companyId))) return false;

  const normalized = String(sql || '').toLowerCase();
  const isMutation = /\bupdate\b|\bdelete\s+from\b/.test(normalized);
  const whereIndex = isMutation ? normalized.indexOf(' where ') : -1;
  const predicateSql = whereIndex >= 0 ? normalized.slice(whereIndex + 1) : normalized;
  if (isMutation && whereIndex < 0) return false;

  if (tenantTables.length === 1 && tenantTables[0] === 'companies') {
    const idPredicates = [...predicateSql.matchAll(/\b(?:companies\s*\.\s*)?id\s*=\s*\$(\d+)/gi)];
    return idPredicates.length > 0 && idPredicates.every((match) => String(params[Number(match[1]) - 1] || '') === String(companyId));
  }

  const subqueryScopes = [...normalized.matchAll(/\$(\d+)(?:\s*::\s*[a-z_][a-z0-9_]*(?:\[\])?)?\s*=\s*\(\s*select\s+company_id\s+from\s+([a-z_][a-z0-9_]*)/gi)];
  const subqueryTables = new Set(subqueryScopes.map((match) => match[2]));
  const subqueryParamsValid = subqueryScopes.length === 0 || subqueryScopes.every((match) => String(params[Number(match[1]) - 1] || '') === String(companyId));
  if (subqueryParamsValid && tenantTables.every((table) => subqueryTables.has(table))) return true;

  const companyPredicates = [
    ...predicateSql.matchAll(/\b(?:([a-z_][a-z0-9_]*)\s*\.\s*)?company_id\s*(?:=|\bin\s*\()\s*\$(\d+)/gi),
    ...predicateSql.matchAll(/\b(?:([a-z_][a-z0-9_]*)\s*\.\s*)?company_id\s*=\s*any\s*\(\s*\$(\d+)/gi),
  ];
  if (companyPredicates.length > 0) {
    const validParam = companyPredicates.every((match) => String(params[Number(match[2]) - 1] || '') === String(companyId));
    if (!validParam || companyPredicates.length === 0) return false;

    for (const table of tenantTables) {
      const escapedTable = table.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&');
      const aliases = new Set([table]);
      for (const match of normalized.matchAll(new RegExp(`\\b${escapedTable}\\b\\s+(?:as\\s+)?([a-z_][a-z0-9_]*)`, 'g'))) {
        if (!['on', 'where', 'join', 'left', 'right', 'inner', 'outer', 'set', 'values', 'returning'].includes(match[1])) aliases.add(match[1]);
      }
      const scoped = companyPredicates.some((match) => {
        if (!match[1]) return tenantTables.length === 1;
        return aliases.has(match[1]);
      }) || (subqueryParamsValid && subqueryTables.has(table));
      // Predicate-less multi-table statements (the posting flip CTE:
      // UPDATE parent + INSERT journal_entries ... SELECT) scope their
      // INSERT targets positionally instead — prove it, else fail closed.
      if (!scoped && !insertCompanyScopeValid(normalized, table, params, companyId)) return false;
    }
    return true;
  }

  for (const table of tenantTables) {
    if (!insertCompanyScopeValid(normalized, table, params, companyId)) return false;
  }
  return true;
}

function rawChildScopeIsValid(sql, params, companyId, childTables, scopedTables = []) {
  if (childTables.length === 0) return true;
  if (!params.some((value) => String(value || '') === String(companyId))) return false;

  const normalized = String(sql || '').toLowerCase();
  const alreadyScopedParents = new Set(scopedTables);
  for (const childTable of childTables) {
    const rule = RAW_SQL_CHILD_PARENT_RULES.get(childTable);
    if (!rule) return false;
    if (alreadyScopedParents.has(rule.parentTable)) continue;

    const escapedParent = rule.parentTable.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&');
    if (!new RegExp(`\\b${escapedParent}\\b`, 'i').test(normalized)) return false;

    const aliases = new Set([rule.parentTable]);
    for (const match of normalized.matchAll(new RegExp(`\\b${escapedParent}\\b\\s+(?:as\\s+)?([a-z_][a-z0-9_]*)`, 'g'))) {
      if (!['on', 'where', 'join', 'left', 'right', 'inner', 'outer', 'set', 'values', 'returning'].includes(match[1])) {
        aliases.add(match[1]);
      }
    }

    const scopedByPredicate = [...normalized.matchAll(/\b(?:([a-z_][a-z0-9_]*)\s*\.\s*)?company_id\s*(?:=|\bin\b)\s*\$(\d+)/gi)]
      .some((match) => {
        const validParam = String(params[Number(match[2]) - 1] || '') === String(companyId);
        return validParam && (!match[1] || aliases.has(match[1]));
      });
    if (scopedByPredicate) continue;

    const parentSubquery = new RegExp(
      `\\$\\d+(?:\\s*::\\s*[a-z_][a-z0-9_]*(?:\\[\\])?)?\\s*=\\s*\\(\\s*select\\s+company_id\\s+from\\s+${escapedParent}\\b`,
      'i',
    );
    if (parentSubquery.test(normalized)) continue;
    return false;
  }
  return true;
}

function assertSqlAuthorized(session, sql, params, {
  readOnlyTables = [],
  allowFinancialUpdate = false,
  rawSql = false,
  skipTablePermissions = false,
} = {}) {
  const normalized = String(sql || '').toLowerCase();
  if (!normalized.trim() || /;|--|\/\*|\*\//.test(normalized)) throw new Error('SQL operation not permitted');
  if (FORBIDDEN_STATEMENT_PATTERN.test(normalized)) {
    throw new Error('SQL operation not permitted');
  }
  const write = /\b(insert|update|delete|merge)\b/.test(normalized);
  const isUpdate = /\bupdate\b/.test(normalized);
  const hasDelete = /\bdelete\s+from\b/.test(normalized);
  const locks = /\bfor\s+update\b/.test(normalized);
  const writeTargets = new Set([...normalized.matchAll(WRITE_TARGET_PATTERN)].map((match) => match[1]));
  const tables = extractTableNames(normalized);
  if (rawSql) {
    if (RAW_SQL_FORBIDDEN_COLUMN_PATTERN.test(normalized)) {
      throw new Error('Sensitive columns are not available through the renderer SQL channel');
    }
    if ([...writeTargets].some((name) => RAW_SQL_FORBIDDEN_TABLES.has(name))) {
      throw new Error('SQL operation not permitted');
    }
    if ([...writeTargets].some((name) => RAW_SQL_APPEND_ONLY_TABLES.has(name))) {
      const auditInsertOnly = /^\s*insert\s+into\s+audit_logs\b/i.test(normalized)
        && !/\b(?:update|delete\s+from|merge)\b/i.test(normalized)
        && params.some((value) => String(value || '') === String(session.user.id));
      if (!auditInsertOnly) throw new Error('Audit log writes are append-only');
    }
    const tenantTables = [...tables].filter((name) => RAW_SQL_TENANT_TABLES.has(name));
    if (!rawTenantScopeIsValid(sql, params, session.user.companyId, tenantTables)) {
      throw new Error('Cross-company access denied');
    }
    const childWriteTables = [...writeTargets].filter((name) => RAW_SQL_CHILD_TABLES.has(name));
    if (write && !rawChildScopeIsValid(sql, params, session.user.companyId, childWriteTables, tenantTables)) {
      throw new Error('Cross-company access denied');
    }
  }
  // SQL that touches no known business table at all is refused outright.
  if (tables.size === 0) throw new Error('SQL operation not permitted');
  for (const name of tables) {
    // System catalogs can never be a renderer target.
    if (name.startsWith('pg_') || name.startsWith('information_schema')) throw new Error('SQL operation not permitted');
    const rule = SQL_MODULE_TABLE_RULES.find((r) => r.tables.includes(name));
    if (!rule) throw new Error('SQL operation not permitted');
    const readOnly = !locks && !writeTargets.has(name) && (readOnlyTables.includes(name) || write);
    // skipTablePermissions: fixed main-composed REFERENCE reads (customer/
    // supplier catalogs with computed balances JOINing other modules'
    // tables) are authorized once at the endpoint (registerRpc anyOf);
    // demanding every joined module's view permission there made shared
    // reference data vanish for sales reps (no accounting.view).
    if (skipTablePermissions) continue;
    if (write && !readOnly) {
      if (rule.writeAny && !hasDelete) continue;
      const required = hasDelete
        // saved_analytics_queries: owner-scoped rows deleted with the same
        // reports.view/custom right that created them (no reports.delete exists).
        ? (name === 'saved_analytics_queries'
            ? (rule.writePermissions || [`${rule.module}.edit`])
            : [DELETE_AS_EDIT_TABLES.has(name) ? `${rule.module}.edit` : `${rule.module}.delete`])
        : (rule.writePermissions || moduleWritePermissions(rule.module));
      if (!required.some((p) => hasPermission(session, p))) throw new Error('Permission denied');
    } else if (!rule.readAny) {
      const readers = rule.readPermissions || [`${rule.module}.view`, `${rule.module}.own`];
      if (!readers.some((p) => hasPermission(session, p))) throw new Error('Permission denied');
    }
  }
  if (write && isUpdate && !hasDelete && !allowFinancialUpdate) {
    for (const [name, rule] of FINANCIAL_UPDATE_RULES) {
      if (writeTargets.has(name) && rule.fields.test(normalized) && !hasPermission(session, rule.permission)) {
        throw new Error('Permission denied');
      }
    }
  }
  // Every tenant-scoped request must be tied to the authenticated company.
  if (normalized.includes('company_id') && !params.some((value) => String(value || '') === String(session.user.companyId))) {
    throw new Error('Cross-company access denied');
  }
}

/**
 * Unique counter to tag each SQL query.
 * Adding a unique comment forces node-postgres to always send a fresh Parse
 * message, preventing the "inconsistent types deduced for parameter $N" error
 * that occurs when the same SQL text is reused with different param types.
 */
async function execQuery(target, sql, params) {
  const p = params || [];
  if (p.length > 0) {
    const taggedSql = `/*_q${querySeq++}_*/${sql}`;
    return await target.query(taggedSql, p);
  }
  return await target.query(sql);
}

/**
 * Runtime schema self-healing.
 *
 * If a statement fails because a column/table/relation is missing
 * (SQLSTATE 42P01 undefined_table, 42703 undefined_column), the live database
 * has drifted behind the shipped migrations. Kick off the deterministic
 * schema-sync runner once (single-flight), then let the caller retry.
 * Works against WHATEVER database the app is currently connected to — local,
 * Neon, or any future target — closing the "works on my machine" gap forever.
 */
let schemaHealPromise = null;
let schemaHealKey = '';
function healSchemaDriftOnce() {
  // Cache per connection identity: a SUCCESSFUL heal only proves THAT
  // database is migrated. Switching connections mid-session (saved
  // DATABASE_URL vault) must re-run the sync against the new target —
  // otherwise a stale resolved promise skips healing and the retry fails
  // again with the same 42703 (e.g. missing party_type after 0022).
  const cfg = activeDbConfig || {};
  const key = `${cfg.host || ''}|${cfg.port || ''}|${cfg.database || ''}|${cfg.user || ''}`;
  if (!schemaHealPromise || schemaHealKey !== key) {
    schemaHealKey = key;
    console.warn('[DB] Schema drift detected (42703/42P01) — running self-healing schema sync...');
    schemaHealPromise = import('./migrationRunner.js')
      .then((m) => m.runDrizzleMigrations(activeDbConfig ? { ...activeDbConfig } : undefined))
      .then(() => {
        console.log('[DB] Schema self-heal completed. Retrying operation.');
        // Clear on settle: the cache is only a single-flight guard. Keeping a
        // resolved promise forever would skip healing for later drift (new
        // connection target or a still-missing column) in this session.
        schemaHealPromise = null;
        schemaHealKey = '';
      })
      .catch((e) => {
        console.error('[DB] Schema self-heal failed:', e.message);
        // Allow a later retry on the next drifting call.
        schemaHealPromise = null;
        schemaHealKey = '';
        throw e;
      });
  }
  return schemaHealPromise;
}

function isSchemaDriftError(err) {
  if (!err) return false;
  if (err.code === '42703' || err.code === '42P01') return true;
  const msg = String(err.message || err);
  return msg.includes('does not exist') && (msg.includes('column ') || msg.includes('relation '));
}

/** Execute a statement, healing schema drift once and retrying if needed. */
async function execQueryWithSelfHeal(target, sql, params) {
  try {
    return await execQuery(target, sql, params);
  } catch (err) {
    if (!isSchemaDriftError(err)) throw err;
    await healSchemaDriftOnce();
    // Second attempt after healing; if it still fails, surface the real error.
    return await execQuery(target, sql, params);
  }
}

/**
 * Wrap a pg Client to tag all parameterized queries with a unique comment,
 * preventing type inference conflicts from node-postgres statement caching.
 */
function wrapClient(client) {
  const origQuery = client.query.bind(client);
  client.query = (sql, params) => {
    if (params && params.length > 0) {
      return origQuery(`/*_q${querySeq++}_*/${sql}`, params);
    }
    return origQuery(sql, params);
  };
  return client;
}

function getOptionalEnv(key, fallback = '') {
  const val = process.env[key];
  const trimmed = typeof val === 'string' ? val.replace(/^[\uFEFF\s]+|[\s\r]+$/g, '') : val;
  return trimmed || fallback;
}

/** Config of the ACTIVE pool — used by schema self-heal to connect identically
 *  (same host/credentials/SSL) as the working application connection. */
let activeDbConfig = null;

/** Which input configured the live pool: a saved vault URL, .env.local, or none. */
let activePoolSource = 'none';

/**
 * Is a server database CONFIGURED at all? The env branch of createPool()
 * fills in `localhost` defaults, so "pool exists" says nothing — the check
 * is whether a real database/user was supplied or the vault holds an
 * active connection. Without this the probe would claim every machine has a
 * server and auto-route desktop installs to a dead localhost pool.
 */
function serverConfigured() {
  if (activePoolSource === 'vault') return true;
  return !!getOptionalEnv('DB_NAME') || !!getOptionalEnv('DB_USER');
}

/** 'vault' | 'env' | 'none' — metadata only, safe to cross IPC. */
function poolConfigSource() {
  return activePoolSource;
}

/**
 * Startup schema-sync target: the live pool config when a server database
 * is actually configured (saved vault connection or .env.local), else null
 * (pure PGlite-local installs sync in the renderer at boot). main.js passes
 * this to runDrizzleMigrations() at launch so pending migrations (e.g.
 * 0022_party_dimension) apply on FIRST OPEN instead of waiting for a
 * drift-triggered heal after a posting already failed.
 */
export function getStartupDbConfig() {
  return serverConfigured() && activeDbConfig ? { ...activeDbConfig } : null;
}

/**
 * WAN hardening options for cloud pool targets. Localhost keeps pg
 * defaults; anything else gets a server-side statement cap (a stalled WAN
 * query must fail, never hang the UI forever) and TCP keepalives (NAT and
 * cloud firewalls silently drop idle connections, which then fail only when
 * reused). Opt-in per call site — the relay and the test path pass their
 * own budgets and are untouched.
 */
function cloudPoolOpts(parsed) {
  if (!parsed || parsed.provider === 'localhost') return {};
  return { statementTimeoutMs: 60000, keepAlive: true, keepAliveInitialDelayMillis: 10000 };
}

// Create database connection pool.
//
// Packaged builds ship WITHOUT .env.local (dev-only file), so the env is
// absent on every end-user machine. Throwing here killed startup entirely:
// registerDatabaseHandlers() runs before createWindow(), so a throw meant
// no window ever opened — "the installer produced an empty app that does
// nothing". Instead we fall back to harmless localhost defaults; the pool
// never connects until a query runs, and every IPC handler already
// try/catches query failures into { success: false }. The renderer defaults
// to the local PGlite database, so server features simply report
// "unavailable" instead of crashing the app.
function createPool() {
  // A saved DATABASE_URL (Settings → Database) wins over everything —
  // this is what makes the desktop app work on machines that never had
  // a .env.local, across restarts.
  //
  // Pool target change invalidates EVERY main-process session: sessions
  // carry user/role/companyId authenticated against the OLD database, and
  // letting them authorize queries on the NEW one is cross-database
  // confusion (a companyId from DB-A scoping rows in DB-B). The user simply
  // logs in again against the new target — which is also the UX the
  // database-switch screen promises (back to login, not onboarding).
  // Startup calls this too, when the map is necessarily empty (no-op).
  if (sessions.size > 0) {
    console.log(`[DB] Pool target (re)built — dropping ${sessions.size} stale session(s); re-login required.`);
    sessions.clear();
  }
  try {
    if (rebuildPoolFromVault()) return pool;
  } catch {
    /* fall through to env */
  }
  if (!getOptionalEnv('DB_HOST')) {
    console.warn('[DB] No PostgreSQL configured (.env.local absent) — local PGlite database will serve the app.');
  }
  activePoolSource = 'env';
  activeDbConfig = {
    host: getOptionalEnv('DB_HOST', 'localhost'),
    port: parseInt(getOptionalEnv('DB_PORT', '5432'), 10) || 5432,
    database: getOptionalEnv('DB_NAME', ''),
    user: getOptionalEnv('DB_USER', ''),
    password: getOptionalEnv('DB_PASSWORD', ''),
    // Neon / managed providers require SSL; local does not.
    ssl: /^true$/i.test(process.env.DB_SSL || '') || /neon\.tech/i.test(process.env.DB_HOST || ''),
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 30000,
  };
  pool = new Pool({ ...activeDbConfig });

  pool.on('error', (err) => {
    console.error('[DB] Unexpected pool error:', err.message);
  });

  // Hydrate sessions from the DB table into the Map — on app start or pool
  // recreation, so sessions survive restarts (2-слойная модель sessions).
  hydrateSessionsFromDb().catch((e) => console.warn('[Sessions] hydrate failed:', e?.message));

  return pool;
}

// ─── Connection vault (universal DATABASE_URL) ────────────────────────────
// Packaged apps have no .env.local, and a real user must be able to point
// the desktop app at ANY Postgres (local, Supabase, Neon, GCP, …) by pasting
// one DATABASE_URL — then keep working across restarts. Secrets are
// encrypted with the OS keychain (safeStorage); the renderer only ever sees
// metadata. Env vars remain as a dev-time fallback when the vault is empty.

const CONN_VAULT_FILE = 'connections.json';
const CONN_ENC_PREFIX = 'enc1:';

function connVaultPath() {
  return path.join(app.getPath('userData'), CONN_VAULT_FILE);
}

function loadConnVault() {
  try {
    const raw = fs.readFileSync(connVaultPath(), 'utf8');
    const v = JSON.parse(raw);
    if (v && Array.isArray(v.connections)) {
      return { activeId: typeof v.activeId === 'string' ? v.activeId : null, connections: v.connections };
    }
  } catch {
    /* missing or corrupt — start empty */
  }
  return { activeId: null, connections: [] };
}

function saveConnVault(v) {
  fs.mkdirSync(path.dirname(connVaultPath()), { recursive: true });
  fs.writeFileSync(connVaultPath(), JSON.stringify(v, null, 2), 'utf8');
}

function encryptConnSecret(plain) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('OS keychain unavailable — cannot store the connection securely on this machine');
  }
  return CONN_ENC_PREFIX + safeStorage.encryptString(String(plain)).toString('base64');
}

function decryptConnSecret(stored) {
  if (!stored) return null;
  try {
    if (String(stored).startsWith(CONN_ENC_PREFIX)) {
      return safeStorage.decryptString(Buffer.from(String(stored).slice(CONN_ENC_PREFIX.length), 'base64'));
    }
    // Never silently accept legacy plaintext: a stored secret must be
    // encrypted. Returning null forces re-entry through the UI.
    return null;
  } catch {
    return null;
  }
}

function attachPoolGuard(next) {
  next.on('error', (err) => {
    console.error('[DB] Unexpected pool error:', err.message);
  });
  return next;
}

/**
 * Rebuild the active pool from the vault's active connection. Returns true
 * when a vault connection took over, false when there is nothing stored
 * (caller falls back to env). Never throws — startup must survive.
 */
function rebuildPoolFromVault() {
  try {
    const vault = loadConnVault();
    const active = vault.connections.find((c) => c.id === vault.activeId);
    if (!active) return false;
    const url = decryptConnSecret(active.databaseUrlEnc);
    if (!url) {
      console.warn('[DB] Active connection secret unreadable — re-enter it in Settings → Database.');
      return false;
    }
    const parsed = parseDbUrl(url);
    if (pool) {
      try {
        pool.end();
      } catch {
        /* ignore */
      }
    }
    activePoolSource = 'vault';
    // WAN hardening for cloud targets (Supabase/Neon/…): a server-side
    // statement cap so a stalled query fails instead of hanging the UI
    // forever, plus TCP keepalives against NAT/firewall idle drops.
    // Localhost keeps pg defaults (zero behavior change there).
    activeDbConfig = poolConfigFromParsed(parsed, cloudPoolOpts(parsed));
    pool = attachPoolGuard(new Pool({ ...activeDbConfig }));
    return true;
  } catch (err) {
    console.warn('[DB] Vault pool rebuild skipped:', err.message);
    return false;
  }
}

function connMeta(entry) {
  const { databaseUrlEnc: _secret, ...meta } = entry;
  return meta;
}

// Expose the shared pool to other main-process modules (e.g. aiHandler.js)
export function getPool() {
  return pool;
}

// Initialize IPC handlers for DB operations
export function registerDatabaseHandlers() {
  if (!pool) createPool();

  // Test connection
  // Wake tolerance: a sleeping serverless compute (Neon scale-to-zero)
  // fails the first touch with a timeout, then answers. One retry on
  // timeout-class errors only — auth/DNS/SSL failures return immediately,
  // because retrying a wrong password only wastes the user's time.
  const isWakeClassError = (err) =>
    /ETIMEDOUT|timeout|ECONNRESET|ECONNREFUSED|EPIPE|connection terminated|remaining connection slots|too many clients/i.test(
      err instanceof Error ? err.message : String(err),
    );
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  ipcMain.handle('db:ping', async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleepMs(4000);
      try {
        const client = await pool.connect();
        const result = await client.query('SELECT NOW() as time, current_database() as db');
        client.release();
        return { success: true, time: result.rows[0].time, db: result.rows[0].db };
      } catch (err) {
        if (attempt === 0 && isWakeClassError(err)) continue;
        return { success: false, error: err.message };
      }
    }
    return { success: false, error: 'unreachable' };
  });

  /**
   * Sessionless company-existence probe. The session-scoped
   * db:rpc:core.getCompany cannot distinguish "empty database" from "no
   * session" (both fail) — and the boot layer MUST distinguish them: empty
   * means onboarding, populated means the login page. Returns a bare
   * boolean, never row data (same sensitivity as db:ping's database name,
   * and the onboarding gate already branches on this fact).
   */
  ipcMain.handle('db:has-company', async () => {
    try {
      const res = await pool.query('SELECT 1 FROM companies LIMIT 1');
      return { success: true, exists: res.rows.length > 0 };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Sessionless multi-user probe (existing-DB onboarding: connect + login,
  // no seeding). Same posture as db:has-company — read-only, no secret.
  ipcMain.handle('db:has-users', async () => {
    try {
      const res = await pool.query('SELECT 1 FROM users LIMIT 1');
      return { success: true, hasUsers: res.rows.length > 0 };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Universal PDF renderer (Electron): Chromium's native printToPDF — used by
  // the unified report PDF exporter (no popups, no print dialogs, works the
  // same as the web path). Renderer downloads the bytes as a Blob.
  // IMPORTANT: print the SUPPLIED standalone report HTML in a detached
  // window. Printing the sender window (the app itself) produced a PDF of
  // the visible screen instead of the report data.
  ipcMain.handle('db:print-to-pdf', async (_event, { html, filename } = {}) => {
    if (typeof html !== 'string' || !html) return { success: false, error: 'empty-html' };
    let printWin = null;
    let tmpFile = null;
    try {
      // Via a temp file, not a data URL: reports embed base64 fonts/images
      // and can run to several MB, past safe URL-length limits.
      tmpFile = path.join(app.getPath('temp'), `maghz-print-${randomUUID()}.html`);
      await fs.promises.writeFile(tmpFile, html, 'utf8');

      printWin = new BrowserWindow({
        show: false,
        width: 794,
        height: 1123,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
        },
      });
      printWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      await printWin.loadFile(tmpFile);
      // Let embedded fonts/images (data URLs in the report HTML) settle
      // before rendering to PDF — same wait as the web iframe's fonts.ready.
      await printWin.webContents.executeJavaScript(
        'Promise.race(['
        + 'Promise.all([document.fonts ? document.fonts.ready : Promise.resolve(), '
        + '...Array.from(document.images).map((img) => img.complete ? Promise.resolve() : new Promise((r) => { img.onload = img.onerror = r; }))]), '
        + 'new Promise((r) => setTimeout(() => r(true), 5000))'
        + ']).then(() => true)',
      ).catch(() => {});
      const pdf = await printWin.webContents.printToPDF({
        pageSize: 'A4',
        // Report/document HTML carries its own `@page { size: A4; margin: … }`
        // (like the web print dialog) — honor it instead of edge-to-edge.
        preferCSSPageSize: true,
        printBackground: true,
        landscape: false,
        scale: 1,
      });
      return { success: true, pdf: Buffer.from(pdf).toString('base64'), filename: filename || 'report' };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : 'print-to-pdf-failed' };
    } finally {
      if (printWin && !printWin.isDestroyed()) printWin.close();
      if (tmpFile) await fs.promises.unlink(tmpFile).catch(() => {});
    }
  });

  /**
   * Is a SERVER database actually available? Read-only, session-free (same
   * posture as db:ping — it reveals nothing beyond which database answers),
   * and it never returns a secret: only `current_database()` plus WHICH
   * source configured the pool.
   *
   * The renderer's mode default is 'pglite' and nothing in src/ can read
   * DB_HOST — .env.local lives in the MAIN process only, so the renderer was
   * structurally unable to know a server existed. This channel closes that
   * gap: reachable server + no explicit user choice => route to PG.
   */
  ipcMain.handle('db:probe-server', async () => {
    const source = poolConfigSource();
    if (!serverConfigured()) {
      return { success: true, configured: false, reachable: false, source: 'none' };
    }
    // Same wake tolerance as db:ping: a cold serverless compute answers on
    // the second touch. Without this, auto-routing reads every sleeping
    // Neon as absent and the app boots PGlite despite a live server.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleepMs(4000);
      try {
        const client = await pool.connect();
        const result = await client.query('SELECT current_database() as db');
        client.release();
        return { success: true, configured: true, reachable: true, source, db: result.rows[0].db };
      } catch (err) {
        if (attempt === 0 && isWakeClassError(err)) continue;
        return { success: true, configured: true, reachable: false, source, error: err.message };
      }
    }
    return { success: true, configured: true, reachable: false, source, error: 'unreachable' };
  });

  const FORBIDDEN_SQL_PATTERNS = [
    /\bDROP\b/i,
    /\bALTER\b/i,
    /\bTRUNCATE\b/i,
    /\bGRANT\b/i,
    /\bREVOKE\b/i,
    /\bCREATE\b\s+(?:TABLE|INDEX|DATABASE|USER|ROLE|FUNCTION|PROCEDURE|TRIGGER|VIEW)\b/i,
    /\bINSERT\b\s+INTO\s+(?:pg_|information_schema)\./i,
    /\bDELETE\b\s+FROM\s+(?:pg_|information_schema)\./i,
    /\b(?:call|merge)\b/i,
    /\b(?:pg_sleep|pg_sleep_for|pg_read_file|pg_read_binary_file|pg_ls_dir|lo_import|lo_export|dblink|set_config|current_setting|nextval|setval|currval|pg_advisory_lock|pg_try_advisory_lock|pg_cancel_backend|pg_terminate_backend|pg_reload_conf)\s*\(/i,
  ];

  function isSqlAllowed(sql) {
    const trimmed = (sql || '').trim();
    if (!trimmed) return false;
    for (const pattern of FORBIDDEN_SQL_PATTERNS) {
      if (pattern.test(trimmed)) return false;
    }
    return true;
  }

  // Internal query handler (only accessible via _exec in preload, not exposed publicly)
  ipcMain.handle('db:internal-query', async (event, { sql, params, sessionToken }) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session) return { success: false, error: 'Authentication required' };
      if (!isSqlAllowed(sql)) {
        return { success: false, error: 'SQL operation not permitted' };
      }
      assertSqlAuthorized(session, sql, params || [], { rawSql: true });
      const result = await execQueryWithSelfHeal(pool, sql, params);
      return { success: true, rows: result.rows, rowCount: result.rowCount };
    } catch (err) {
      console.error('[DB] Query error:', err.message, '\nSQL:', sql, '\nParams:', JSON.stringify(params));
      return failureResponse(err);
    }
  });

  // Internal transaction handler (array of { sql, params })
  ipcMain.handle('db:internal-transaction', async (event, { queries, sessionToken }) => {
    const session = getSession(event.sender.id, sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };

    // Run the whole batch on one client; on schema drift, roll back, heal
    // once, then retry the entire batch from scratch.
    const runBatch = async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const results = [];
        for (const { sql, params } of queries) {
          if (!isSqlAllowed(sql)) {
            await client.query('ROLLBACK');
            return { success: false, error: 'SQL operation not permitted in transaction' };
          }
          assertSqlAuthorized(session, sql, params || [], { rawSql: true });
          const res = await execQuery(client, sql, params);
          results.push({ rows: res.rows, rowCount: res.rowCount });
        }
        await client.query('COMMIT');
        return { success: true, results };
      } catch (err) {
        await client.query('ROLLBACK');
        err._inTransaction = true;
        throw err;
      } finally {
        client.release();
      }
    };

    try {
      return await runBatch();
    } catch (err) {
      console.error('[DB] Transaction error:', err.message);
      if (isSchemaDriftError(err)) {
        try {
          await healSchemaDriftOnce();
          return await runBatch(); // single retry after healing
        } catch (retryErr) {
          return failureResponse(retryErr);
        }
      }
      return failureResponse(err);
    }
  });

  // ── Typed RPC handlers ─────────────────────────────────────────────
  // Each `db:rpc:<name>` channel maps to a fixed SQL statement and a fixed
  // parameter count. The renderer sends a structured `payload` (typed by
  // TypeScript) and the main process composes the SQL — so SQL strings
  // never travel the wire. All existing module/table authorization,
  // cross-company checks, and SQL-pattern guards apply automatically.
  const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  // Party pair normalization for JE entry specs (0022): both halves or neither.
  const partyPairOf = (e) => {
    const t = e && ['customer', 'supplier', 'employee'].includes(String(e.partyType || '')) ? String(e.partyType) : null;
    return [t, t && e.partyId ? String(e.partyId) : null];
  };
  // Canonical purchase-order lifecycle (mirrors PurchaseOrder['status']).
  // 'confirmed' was never a real status; 'invoiced' is only set by the
  // convert claim RPC, never by free-form updates.
  const PURCHASE_ORDER_STATUSES = ['draft', 'sent', 'partially_received', 'received', 'invoiced', 'cancelled'];

const registerRpc = (name, { compose, paramCount, validate, mapResult, permission, anyOf, skipTablePermissions }) => {
    ipcMain.handle(`db:rpc:${name}`, async (event, payload = {}) => {
      const request = payload && typeof payload === 'object' ? payload : {};
      const session = getSession(event.sender.id, request.sessionToken);
      if (!session) return { success: false, error: 'Authentication required' };
      if (request.companyId !== undefined && String(request.companyId) !== String(session.user.companyId)) {
        return { success: false, error: 'Cross-company access denied' };
      }
      if (permission && !hasPermission(session, permission)) return { success: false, error: 'Permission denied' };
      if (anyOf && anyOf.length && !hasAnyPermission(session, anyOf)) return { success: false, error: 'Permission denied' };
      try {
        if (validate) await validate(request, session);
        const { sql, params } = compose(request, session);
        // paramCount === null → dynamic parameter count (e.g. partial
        // UPDATE SET clauses). The SQL is still composed entirely in the
        // main process; only scalar values travel from the renderer, so
        // the no-SQL-on-the-wire guarantee holds.
        if (paramCount === null) {
          if (!Array.isArray(params)) {
            return { success: false, error: 'Expected params array' };
          }
        } else if (!Array.isArray(params) || params.length !== paramCount) {
          return { success: false, error: `Expected ${paramCount} parameter(s), got ${Array.isArray(params) ? params.length : 'non-array'}` };
        }
        if (!isSqlAllowed(sql)) return { success: false, error: 'SQL operation not permitted' };
        assertSqlAuthorized(session, sql, params, { skipTablePermissions: !!skipTablePermissions });
        const result = await execQueryWithSelfHeal(pool, sql, params);
        // mapResult: post-process the rows for business-rule failures that
        // SQL alone can't express as errors (e.g. delete-guard references).
        const rows = mapResult ? mapResult(result.rows) : result.rows;
        return { success: true, rows, rowCount: result.rowCount };
      } catch (err) {
        return failureResponse(err);
      }
    });
  };

  // accounting.getAccounts
  // `running_balance` = SUM of ALL posted JEs (opening JEs included) — the
  // single source of truth. `balance` stays as the legacy display column so
  // existing consumers keep working, but every UI that shows a financial
  // balance must read running_balance.
  // accounting.getAccounts — the chart of accounts with the real balance
  // (SUM of all posted legs, opening included) rather than the legacy column.
  // The company comes from the session: the earlier version took companyId
  // from the payload, which is a tenant hole wearing an allow-list.
  registerRpc('accounting.getAccounts', {
    paramCount: 2,
    validate: (p) => {
      if (p.ownedByUserId && !UUID_RE.test(String(p.ownedByUserId))) throw new Error('ownedByUserId must be a uuid');
    },
    compose: (p, session) => ({
      sql: `SELECT a.*, COALESCE((SELECT SUM(je.debit - je.credit)
              FROM journal_entries je JOIN transactions t ON je.transaction_id = t.id AND t.company_id = $1::uuid
              WHERE je.account_id = a.id AND je.company_id = $1::uuid AND t.status = 'posted' AND t.deleted_at IS NULL), 0) AS running_balance
            FROM accounts a
           WHERE a.company_id = $1::uuid
             AND ($2::uuid IS NULL OR a.created_by = $2::uuid OR a.created_by IS NULL)
           ORDER BY a.code`,
      params: [session.user.companyId, p.ownedByUserId ? String(p.ownedByUserId) : null],
    }),
  });

  // Phase-53: server-side account search for the AI tool — token-OR ILIKE
  // matches (≤200) UNION active leaf EXPENSE accounts (≤500 suggestion pool).
  registerRpc('accounting.searchAccounts', {
    paramCount: null,
    compose: (p, session) => {
      const tokens = [...new Set((Array.isArray(p.tokens) ? p.tokens : [])
        .map((t) => String(t).trim())
        .filter((t) => t.length >= 2))].slice(0, 8);
      const params = [session.user.companyId];
      const tokenConds = tokens.map((t) => {
        params.push(`%${t}%`);
        const i = params.length;
        return `(a.code ILIKE $${i} OR a.name_ar ILIKE $${i} OR a.name_en ILIKE $${i})`;
      });
      const matchCond = tokenConds.length ? `(${tokenConds.join(' OR ')})` : 'false';
      return {
        sql: `SELECT * FROM (
          (SELECT a.* FROM accounts a WHERE a.company_id = $1::uuid AND ${matchCond} LIMIT 200)
          UNION ALL
          (SELECT a.* FROM accounts a WHERE a.company_id = $1::uuid AND a.type = 'expense' AND a.is_group = false AND a.is_active = true LIMIT 500)
        ) s`,
        params,
      };
    },
  });

  // accounting.createAccount — 12 columns, not 9.
  // The 9-column version had two silent losses: the caller's is_active was
  // dropped (the column default won, so "create this account disabled" created
  // it enabled), and created_by/updated_by were written as NULL, leaving every
  // account created through this channel unattributed. The id stays
  // database-generated — a renderer-supplied primary key on a write channel is
  // a hole, not a feature — and both audit columns come from the session, so
  // the renderer can no longer attribute a row to another user.
  registerRpc('accounting.createAccount', {
    permission: 'accounting.create',
    paramCount: 12,
    validate: async (p, session) => {
      if (!p.code || !p.nameAr) throw new Error('code and nameAr required');
      if (p.parentId !== undefined && p.parentId !== null) {
        await assertCompanyReferences('accounts', [p.parentId], session.user.companyId, 'Parent account not found in company');
      }
    },
    compose: (p, session) => ({
      sql: `INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance, is_active, created_by, updated_by)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      params: [
        session.user.companyId,
        String(p.code || ''),
        String(p.nameAr || ''),
        p.nameEn ? String(p.nameEn) : null,
        p.parentId ?? null,
        String(p.type || 'asset'),
        String(p.nature || 'debit'),
        p.isGroup ? true : false,
        Number(p.balance || 0),
        p.isActive === false ? false : true,
        session.user.id,
        session.user.id,
      ],
    }),
  });

  // accounting.getLedger — one statement, fixed slots, company from session.
  // The renderer used to build THREE different shapes of this query (no
  // window / start-only / start+end) and renumber the `prior` CTE's parameters
  // by hand ($N -> $N+3), which is the fragile pattern the typed-RPC layer
  // exists to remove. Here the window is two nullable date slots and the SQL
  // guards itself: the opening row only materialises when a start date is
  // present, so a filtered window still ends on the FULL balance while an
  // unfiltered one shows every posting from zero with nothing double-counted.
  registerRpc('accounting.getLedger', {
    // 4 SQL parameters = 3 caller slots (accountId, startDate, endDate) plus
    // the company the session contributes. The static check counts the
    // composed params, so it must be 4.
    paramCount: 4,
    validate: (p) => {
      if (p.accountId && !UUID_RE.test(String(p.accountId))) throw new Error('accountId must be a uuid');
    },
    compose: (p, session) => ({
      sql: `WITH movement AS (
              SELECT t.id, t.date, t.created_at, t.reference, t.description, je.debit, je.credit
              FROM journal_entries je
              JOIN transactions t ON je.transaction_id = t.id
              WHERE je.account_id = $1::uuid
                AND je.company_id = $2::uuid
                AND t.company_id = $2::uuid
                AND t.status = 'posted' AND t.deleted_at IS NULL
                AND ($3::date IS NULL OR t.date >= $3::date)
                AND ($4::date IS NULL OR t.date <= $4::date)
            ),
            prior AS (
              SELECT COALESCE(SUM(je.debit - je.credit), 0) AS opening
              FROM journal_entries je
              JOIN transactions t ON je.transaction_id = t.id
              WHERE je.account_id = $1::uuid
                AND je.company_id = $2::uuid
                AND t.company_id = $2::uuid
                AND t.status = 'posted' AND t.deleted_at IS NULL
                AND $3::date IS NOT NULL
                AND t.date < $3::date
            )
            SELECT id::text AS id, date, reference, description, debit, credit, opening, sort_type FROM (
              SELECT 'OPENING' AS id, NULL::date AS date, NULL::text AS reference,
                     NULL::text AS description, 0::numeric AS debit, 0::numeric AS credit,
                     (SELECT opening FROM prior) AS opening, 0 AS sort_type
              WHERE $3::date IS NOT NULL
              UNION ALL
              SELECT m.id::text, m.date, m.reference, m.description, m.debit, m.credit,
                     NULL::numeric AS opening, 1 AS sort_type
              FROM movement m
            ) rows
            ORDER BY sort_type, date, id`,
      params: [
        String(p.accountId),
        session.user.companyId,
        p.startDate ? String(p.startDate) : null,
        p.endDate ? String(p.endDate) : null,
      ],
    }),
  });

  // ── Voucher deletes, tranche 9b ──────────────────────────────────────────
  // These were the second standing refusal ("a five-reason guard whose fifth
  // branch is a 23503 catch that a CTE cannot express"). Two things made that
  // refusal obsolete, and both are established facts, not hopes:
  //
  //   1. The fifth branch is UNREACHABLE. It existed to translate a foreign-key
  //      violation raised by the DELETE. Nothing references these tables: their
  //      eight FKs all point outward (companies cascade, customers/suppliers
  //      restrict, users set null), so the catalog returns zero constraints
  //      naming them as the referenced side, and deleting a draft voucher on a
  //      real engine raises no 23503. The catch was also matching on prose
  //      ("violates"), which is the fragile pattern the SQLSTATE work replaced.
  //   2. The four real reasons are all predicates on the row itself, so one
  //      statement expresses all of them and none of them can interleave.
  //
  // `IS DISTINCT FROM` is a deliberate translation of `String(v.status) === …`:
  // the JS comparison let a NULL status through, and plain `NOT IN` would return
  // NULL for NULL and quietly start blocking deletes. The wording is lifted
  // from the renderer unchanged.
  //
  // Both are written out rather than produced by a shared helper over the two
  // table names: typedRpcSurfaceGate discovers channels by matching
  // `registerRpc('name'`, so an interpolated name disappears from the source and
  // its preload wiring stops being checked. Their mapResult is likewise inlined
  // rather than shared, because the gates evaluate a channel by extracting its
  // object literal — a channel that closes over an outer const stops being
  // evaluable, and a gate that cannot evaluate a channel is not a gate. The
  // duplication is four branches of identical wording, and
  // partialUpdateAllowlistGate is extended to compare the two wordings so the
  // copy cannot drift.
  registerRpc('accounting.deleteReceiptVoucher', {
    paramCount: 4,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!p.reason || String(p.reason).trim().length < 3) throw new Error('Deletion reason is required');
    },
    compose: (p, session) => ({
      sql: `WITH v AS (
              SELECT status, amount_applied, deleted_at FROM receipt_vouchers
               WHERE id = $1::uuid AND company_id = $2::uuid
            ), del AS (
              UPDATE receipt_vouchers r
                 SET deleted_at = NOW(), deleted_by = $4::uuid, deleted_reason = $3,
                     updated_by = $4::uuid, updated_at = NOW()
               WHERE r.id = $1::uuid AND r.company_id = $2::uuid AND r.deleted_at IS NULL
                 AND EXISTS (
                   SELECT 1 FROM v
                    WHERE v.deleted_at IS NULL
                      AND v.status IS DISTINCT FROM 'posted'
                      AND v.status IS DISTINCT FROM 'reversed'
                      AND COALESCE(v.amount_applied, 0) = 0
                 )
              RETURNING r.id
            )
            SELECT (SELECT count(*) FROM v)::int AS found,
                   COALESCE((SELECT status FROM v), '') AS status,
                   COALESCE((SELECT amount_applied FROM v), 0) AS applied,
                   COALESCE((SELECT deleted_at::text FROM v), '') AS deleted_at,
                   (SELECT count(*) FROM del)::int AS deleted`,
      params: [String(p.id), session.user.companyId, String(p.reason).trim(), session.user.id],
    }),
    mapResult: (rows) => {
      const r = rows && rows[0];
      if (r && Number(r.deleted) === 0) {
        if (Number(r.found) === 0) throw new Error('Voucher not found');
        if (r.deleted_at) throw new Error('This voucher is already deleted');
        const status = String(r.status || '');
        if (status === 'posted') {
          throw new Error('Cannot delete a posted voucher — reverse it with a reversal voucher instead.');
        }
        if (status === 'reversed') {
          throw new Error('Cannot delete a reversed voucher — it is terminal.');
        }
        if (Number(r.applied || 0) > 0) {
          throw new Error('Cannot delete voucher with applied payments. Reverse the payment first by creating a reversal voucher.');
        }
      }
      return rows;
    },
  });

  registerRpc('accounting.deletePaymentVoucher', {
    paramCount: 4,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!p.reason || String(p.reason).trim().length < 3) throw new Error('Deletion reason is required');
    },
    compose: (p, session) => ({
      sql: `WITH v AS (
              SELECT status, amount_applied, deleted_at FROM payment_vouchers
               WHERE id = $1::uuid AND company_id = $2::uuid
            ), del AS (
              UPDATE payment_vouchers r
                 SET deleted_at = NOW(), deleted_by = $4::uuid, deleted_reason = $3,
                     updated_by = $4::uuid, updated_at = NOW()
               WHERE r.id = $1::uuid AND r.company_id = $2::uuid AND r.deleted_at IS NULL
                 AND EXISTS (
                   SELECT 1 FROM v
                    WHERE v.deleted_at IS NULL
                      AND v.status IS DISTINCT FROM 'posted'
                      AND v.status IS DISTINCT FROM 'reversed'
                      AND COALESCE(v.amount_applied, 0) = 0
                 )
              RETURNING r.id
            )
            SELECT (SELECT count(*) FROM v)::int AS found,
                   COALESCE((SELECT status FROM v), '') AS status,
                   COALESCE((SELECT amount_applied FROM v), 0) AS applied,
                   COALESCE((SELECT deleted_at::text FROM v), '') AS deleted_at,
                   (SELECT count(*) FROM del)::int AS deleted`,
      params: [String(p.id), session.user.companyId, String(p.reason).trim(), session.user.id],
    }),
    mapResult: (rows) => {
      const r = rows && rows[0];
      if (r && Number(r.deleted) === 0) {
        if (Number(r.found) === 0) throw new Error('Voucher not found');
        if (r.deleted_at) throw new Error('This voucher is already deleted');
        const status = String(r.status || '');
        if (status === 'posted') {
          throw new Error('Cannot delete a posted voucher — reverse it with a reversal voucher instead.');
        }
        if (status === 'reversed') {
          throw new Error('Cannot delete a reversed voucher — it is terminal.');
        }
        if (Number(r.applied || 0) > 0) {
          throw new Error('Cannot delete voucher with applied payments. Reverse the payment first by creating a reversal voucher.');
        }
      }
      return rows;
    },
  });

  // Phase-59: voucher update path (current-row read + dynamic SET flips)
  // — mirrors the renderer fallbacks' field allow-lists exactly.
  registerRpc('accounting.receiptVoucherCurrent', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT status, amount_applied, base_currency_applied, invoice_id FROM receipt_vouchers WHERE id = $2::uuid AND company_id = $1::uuid`,
      params: [session.user.companyId, String(p.id)],
    }),
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  registerRpc('accounting.paymentVoucherCurrent', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT status, amount_applied, base_currency_applied, invoice_id FROM payment_vouchers WHERE id = $2::uuid AND company_id = $1::uuid`,
      params: [session.user.companyId, String(p.id)],
    }),
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  registerRpc('accounting.updateReceiptVoucher', {
    paramCount: null,
    compose: (p, session) => {
      const data = (p && typeof p.data === 'object' && p.data) ? p.data : {};
      const values = [session.user.companyId];
      const fields = [];
      let idx = 2;
      const pushField = (present, sql, val) => {
        if (present) { fields.push(`${sql} = $${idx++}`); values.push(val); }
      };
      if (data.date !== undefined) { fields.push(`date = $${idx++}::date`); values.push(data.date ? String(data.date).slice(0, 10) : null); }
      pushField(data.customerId !== undefined, 'customer_id', data.customerId);
      pushField(data.invoiceId !== undefined, 'invoice_id', data.invoiceId || null);
      pushField(data.amount !== undefined, 'amount', data.amount);
      pushField(data.amountApplied !== undefined, 'amount_applied', data.amountApplied);
      pushField(data.currencyCode !== undefined, 'currency_code', data.currencyCode);
      pushField(data.exchangeRate !== undefined, 'exchange_rate', data.exchangeRate);
      pushField(data.baseCurrencyAmount !== undefined, 'base_currency_amount', data.baseCurrencyAmount);
      pushField(data.baseCurrencyApplied !== undefined, 'base_currency_applied', data.baseCurrencyApplied);
      pushField(data.paymentMethod !== undefined, 'payment_method', data.paymentMethod);
      pushField(data.cashBoxId !== undefined, 'cash_box_id', data.cashBoxId || null);
      pushField(data.checkNumber !== undefined, 'check_number', data.checkNumber || null);
      if (data.checkDate !== undefined) { fields.push(`check_date = $${idx++}::date`); values.push(data.checkDate ? String(data.checkDate).slice(0, 10) : null); }
      pushField(data.reference !== undefined, 'reference', data.reference || null);
      pushField(data.notes !== undefined, 'notes', data.notes);
      pushField(data.status !== undefined, 'status', data.status);
      fields.push('updated_at = NOW()');
      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(session.user.id);
      values.push(String(p.id));
      return {
        sql: `UPDATE receipt_vouchers SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $1::uuid`,
        params: values,
      };
    },
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  registerRpc('accounting.updatePaymentVoucher', {
    paramCount: null,
    compose: (p, session) => {
      const data = (p && typeof p.data === 'object' && p.data) ? p.data : {};
      const values = [session.user.companyId];
      const fields = [];
      let idx = 2;
      const pushField = (present, sql, val) => {
        if (present) { fields.push(`${sql} = $${idx++}`); values.push(val); }
      };
      if (data.date !== undefined) { fields.push(`date = $${idx++}::date`); values.push(data.date ? String(data.date).slice(0, 10) : null); }
      pushField(data.supplierId !== undefined, 'supplier_id', data.supplierId || null);
      pushField(data.partyType !== undefined, 'party_type', data.partyType || null);
      pushField(data.partyId !== undefined, 'party_id', data.partyId || null);
      pushField(data.invoiceId !== undefined, 'invoice_id', data.invoiceId || null);
      pushField(data.expenseAccountId !== undefined, 'expense_account_id', data.expenseAccountId || null);
      pushField(data.amount !== undefined, 'amount', data.amount);
      pushField(data.amountApplied !== undefined, 'amount_applied', data.amountApplied);
      pushField(data.currencyCode !== undefined, 'currency_code', data.currencyCode);
      pushField(data.exchangeRate !== undefined, 'exchange_rate', data.exchangeRate);
      pushField(data.baseCurrencyAmount !== undefined, 'base_currency_amount', data.baseCurrencyAmount);
      pushField(data.baseCurrencyApplied !== undefined, 'base_currency_applied', data.baseCurrencyApplied);
      pushField(data.paymentMethod !== undefined, 'payment_method', data.paymentMethod);
      pushField(data.cashBoxId !== undefined, 'cash_box_id', data.cashBoxId || null);
      pushField(data.checkNumber !== undefined, 'check_number', data.checkNumber || null);
      if (data.checkDate !== undefined) { fields.push(`check_date = $${idx++}::date`); values.push(data.checkDate ? String(data.checkDate).slice(0, 10) : null); }
      pushField(data.reference !== undefined, 'reference', data.reference || null);
      pushField(data.notes !== undefined, 'notes', data.notes);
      pushField(data.status !== undefined, 'status', data.status);
      fields.push('updated_at = NOW()');
      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(session.user.id);
      values.push(String(p.id));
      return {
        sql: `UPDATE payment_vouchers SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $1::uuid`,
        params: values,
      };
    },
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  // Phase-60: guarded soft-delete of a DRAFT transaction in ONE
  // statement (counts returned so the renderer keeps its exact Arabic
  // refusals; the status/deleted guards cannot interleave with the flip).
  registerRpc('accounting.deleteTransaction', {
    paramCount: 4,
    compose: (p, session) => ({
      sql: `WITH cur AS (
              SELECT status, deleted_at FROM transactions
               WHERE id = $2::uuid AND company_id = $1::uuid
            ), upd AS (
              UPDATE transactions t
                 SET deleted_at = NOW(), deleted_by = $4::uuid, deleted_reason = $3,
                     updated_by = $4::uuid, updated_at = NOW()
               WHERE t.id = $2::uuid AND t.company_id = $1::uuid
                 AND t.deleted_at IS NULL AND t.status = 'draft'
                 AND EXISTS (SELECT 1 FROM cur)
              RETURNING t.id
            )
            SELECT (SELECT count(*) FROM cur)::int AS found,
                   COALESCE((SELECT status FROM cur), '') AS status,
                   COALESCE((SELECT deleted_at::text FROM cur), '') AS deleted_at,
                   (SELECT count(*) FROM upd)::int AS deleted`,
      params: [session.user.companyId, String(p.id), String(p.reason).trim(), session.user.id],
    }),
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!p.reason || String(p.reason).trim().length < 3) throw new Error('Deletion reason is required');
    },
  });

  // Phase-67: receipt-voucher idempotency fast-path read (the renderer
  // checks it BEFORE validation, mirroring the fallback's precedence).
  registerRpc('accounting.getReceiptVoucherByIdempotencyKey', {
    paramCount: 2,
    validate: (p) => {
      if (!p.key || typeof p.key !== 'string') throw new Error('key must be a non-empty string');
    },
    compose: (p, session) => ({
      sql: `SELECT id FROM receipt_vouchers WHERE idempotency_key = $2::varchar AND company_id = $1::uuid`,
      params: [session.user.companyId, String(p.key)],
    }),
  });

  // Phase-68: payment-voucher idempotency fast-path read (mirror).
  registerRpc('accounting.getPaymentVoucherByIdempotencyKey', {
    paramCount: 2,
    validate: (p) => {
      if (!p.key || typeof p.key !== 'string') throw new Error('key must be a non-empty string');
    },
    compose: (p, session) => ({
      sql: `SELECT id FROM payment_vouchers WHERE idempotency_key = $2::varchar AND company_id = $1::uuid`,
      params: [session.user.companyId, String(p.key)],
    }),
  });

  // Phase-61: postVoucher pre-reads (voucher row + linked invoice row) —
  // table chosen main-side from the allow-listed kind.
  registerRpc('accounting.voucherById', {
    paramCount: 2,
    compose: (p, session) => {
      const table = String(p.type || '') === 'payment' ? 'payment_vouchers' : 'receipt_vouchers';
      return {
        sql: `SELECT * FROM ${table} WHERE id = $2::uuid AND company_id = $1::uuid`,
        params: [session.user.companyId, String(p.id)],
      };
    },
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!['receipt', 'payment'].includes(String(p.type || ''))) throw new Error('type must be receipt|payment');
    },
  });

  registerRpc('accounting.invoiceForVoucherApplication', {
    paramCount: 2,
    compose: (p, session) => {
      const table = String(p.kind || '') === 'purchase' ? 'purchase_invoices' : 'sales_invoices';
      return {
        sql: `SELECT total_amount, COALESCE(paid_amount, 0) AS paid_amount, status,
                     COALESCE(currency_code, '') AS currency_code,
                     COALESCE(exchange_rate, 0) AS exchange_rate,
                     COALESCE(base_currency_amount, 0) AS base_currency_amount
                FROM ${table} WHERE id = $2::uuid AND company_id = $1::uuid`,
        params: [session.user.companyId, String(p.id)],
      };
    },
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!['sales', 'purchase'].includes(String(p.kind || ''))) throw new Error('kind must be sales|purchase');
    },
  });

  // Phase-62: revaluation pre-reads (currencies + open foreign invoices).
  registerRpc('accounting.revalCurrencies', {
    paramCount: 1,
    compose: (p, session) => ({
      sql: `SELECT code, COALESCE(exchange_rate, 0) AS exchange_rate, COALESCE(is_default, false) AS is_default
              FROM currencies WHERE company_id = $1 AND COALESCE(is_active, true) = true`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('accounting.revalOpenInvoices', {
    paramCount: 2,
    compose: (p, session) => {
      const table = String(p.kind || '') === 'purchase' ? 'purchase_invoices' : 'sales_invoices';
      return {
        sql: `SELECT id, invoice_number, currency_code,
                     total_amount,
                     (total_amount - COALESCE(paid_amount, 0)) AS out,
                     COALESCE(exchange_rate, 0) AS exchange_rate,
                     COALESCE(base_currency_amount, 0) AS base_currency_amount,
                     last_reval_rate
                FROM ${table}
               WHERE company_id = $1::uuid AND status IN ('posted', 'partially_paid') AND deleted_at IS NULL
                 AND currency_code <> $2
                 AND (total_amount - COALESCE(paid_amount, 0)) > 0`,
        params: [session.user.companyId, String(p.baseCode || '')],
      };
    },
    validate: (p) => {
      if (!['sales', 'purchase'].includes(String(p.kind || ''))) throw new Error('kind must be sales|purchase');
    },
  });

  // Phase-63: atomic draft-only transaction update — header SET +
  // optional line replacement in ONE statement (the draft guard is
  // evaluated inside the statement, so a concurrent post cannot slip
  // between the check and the write).
  registerRpc('accounting.updateTransaction', {
    paramCount: null,
    compose: (p, session) => {
      const data = (p && typeof p.data === 'object' && p.data) ? p.data : {};
      const values = [session.user.companyId, String(p.id)];
      const fields = [];
      let idx = 3;
      const pushField = (present, sql, val) => {
        if (present) { fields.push(`${sql} = $${idx++}`); values.push(val); }
      };
      if (data.date !== undefined) { fields.push(`date = $${idx++}::timestamptz`); values.push(data.date); }
      pushField(data.reference !== undefined, 'reference', data.reference);
      pushField(data.description !== undefined, 'description', data.description);
      pushField(data.totalAmount !== undefined, 'total_amount', data.totalAmount);
      pushField(data.status !== undefined, 'status', data.status);
      fields.push('updated_at = NOW()');
      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(session.user.id);
      const entries = Array.isArray(data.entries) && data.entries.length > 0 ? data.entries : null;
      let entriesCtes = '';
      if (entries) {
        const rows = entries.map((e) => {
          const base = idx;
          idx += 7;
          values.push(String(e.id), String(e.accountId), Number(e.debit) || 0, Number(e.credit) || 0, e.memo ?? null, ...partyPairOf(e));
          return `($${base}::uuid, $2::uuid, $${base + 1}::uuid, $${base + 2}::numeric, $${base + 3}::numeric, $${base + 4}, $${base + 5}, $${base + 6}::uuid)`;
        });
        entriesCtes = `,
            del AS (
              DELETE FROM journal_entries WHERE transaction_id = $2::uuid AND company_id = $1::uuid
                AND EXISTS (SELECT 1 FROM upd) RETURNING id
            ),
            ins AS (
              INSERT INTO journal_entries (id, transaction_id, account_id, debit, credit, memo, company_id, party_type, party_id)
              SELECT v.id, $2::uuid, v.account_id, v.debit, v.credit, v.memo, $1::uuid, v.party_type, v.party_id
                FROM upd JOIN (VALUES ${rows.join(', ')}) v(id, account_id, debit, credit, memo, party_type, party_id)
              RETURNING id
            )`;
      }
      return {
        sql: `WITH cur AS (
                SELECT status FROM transactions WHERE id = $2::uuid AND company_id = $1::uuid
              ),
              upd AS (
                UPDATE transactions t SET ${fields.join(', ')}
                 WHERE t.id = $2::uuid AND t.company_id = $1::uuid
                   AND EXISTS (SELECT 1 FROM cur WHERE status = 'draft')
                RETURNING t.id
              )${entriesCtes}
              SELECT COALESCE((SELECT status FROM cur), '') AS status,
                     (SELECT count(*)::int FROM upd) AS updated`,
        params: values,
      };
    },
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      const entries = p.data && Array.isArray(p.data.entries) ? p.data.entries : null;
      if (entries) {
        if (entries.length > 1000) throw new Error('entries exceeds 1000 lines');
        for (const e of entries) {
          if (!UUID_RE.test(String(e && e.accountId || ''))) throw new Error('entry accountId must be a uuid');
          if (!Number.isFinite(Number(e.debit)) || !Number.isFinite(Number(e.credit)) || Number(e.debit) < 0 || Number(e.credit) < 0) {
            throw new Error('entry debit/credit must be non-negative numbers');
          }
        }
      }
    },
  });

  // Phase-65: accounting.applyPaymentToInvoice — voucher duplicate
  // pre-check, invoice snapshot, guarded invoice update (status CASE +
  // outstanding cap + duplicate guard, all inside the statement) and
  // the party balance decrement in ONE statement. Returns the snapshot
  // counts so the renderer keeps its exact refusal precedence/messages
  // (duplicate no-op → not found → cancelled → exceeds outstanding →
  // party-row miss). Table names come from a fixed whitelist keyed by
  // voucherType — never from the payload. $1 company (session),
  // $2 voucherId, $3 invoiceId, $4 amountApplied,
  // $5 caller baseCurrencyApplied, $6 updatedBy (uuid|null).
  // The invoice-rate base accrual (Phase 2) is computed in SQL from the
  // inv snapshot, mirroring the renderer's invRate derivation.
  registerRpc('accounting.applyPaymentToInvoice', {
    paramCount: 6,
    validate: (p) => {
      if (p.voucherType !== 'receipt' && p.voucherType !== 'payment') throw new Error('voucherType must be receipt or payment');
      if (!UUID_RE.test(String(p.voucherId || ''))) throw new Error('voucherId must be a uuid');
      if (!UUID_RE.test(String(p.invoiceId || ''))) throw new Error('invoiceId must be a uuid');
      if (!Number.isFinite(Number(p.amountApplied)) || !Number.isFinite(Number(p.baseCurrencyApplied))) {
        throw new Error('amountApplied/baseCurrencyApplied must be finite numbers');
      }
      if (p.updatedBy !== undefined && p.updatedBy !== null && !UUID_RE.test(String(p.updatedBy))) {
        throw new Error('updatedBy must be a uuid');
      }
    },
    compose: (p, session) => {
      const TABLES = {
        receipt: { invoice: 'sales_invoices', party: 'customers', partyId: 'customer_id', voucher: 'receipt_vouchers' },
        payment: { invoice: 'purchase_invoices', party: 'suppliers', partyId: 'supplier_id', voucher: 'payment_vouchers' },
      };
      const t = TABLES[p.voucherType];
      const sql = `WITH vchr AS (
                      SELECT amount_applied, invoice_id FROM ${t.voucher}
                       WHERE id = $2::uuid AND company_id = $1::uuid
                    ),
                    inv AS (
                      SELECT total_amount, COALESCE(paid_amount, 0) AS paid_amount, status,
                             CASE WHEN total_amount > 0 AND COALESCE(base_currency_amount, 0) > 0
                                  THEN base_currency_amount / total_amount
                                  ELSE COALESCE(exchange_rate, 0) END AS inv_rate
                        FROM ${t.invoice} WHERE id = $3::uuid AND company_id = $1::uuid
                    ),
                    upd AS (
                      UPDATE ${t.invoice} AS i
                         SET paid_amount = COALESCE(i.paid_amount, 0) + $4,
                             base_currency_paid = COALESCE(i.base_currency_paid, 0)
                               + COALESCE((SELECT CASE WHEN inv_rate > 0
                                                        THEN round($4::numeric * inv_rate * 100) / 100
                                                        ELSE $5::numeric END FROM inv), $5::numeric),
                             status = CASE
                               WHEN COALESCE(i.paid_amount, 0) + $4 >= i.total_amount
                                 AND i.status NOT IN ('cancelled', 'paid') THEN 'paid'
                               WHEN COALESCE(i.paid_amount, 0) + $4 > 0
                                 AND i.status NOT IN ('cancelled', 'paid') THEN 'partially_paid'
                               ELSE i.status END,
                             updated_at = NOW(), updated_by = COALESCE($6::uuid, i.updated_by)
                       WHERE i.id = $3::uuid AND i.company_id = $1::uuid
                         AND i.status NOT IN ('cancelled', 'paid')
                         AND COALESCE(i.paid_amount, 0) + $4 <= i.total_amount
                         AND NOT EXISTS (SELECT 1 FROM vchr WHERE invoice_id = $3::uuid AND amount_applied >= $4)
                      RETURNING i.${t.partyId}
                    ),
                    partyUpd AS (
                      UPDATE ${t.party} SET balance = COALESCE(balance, 0) - $4::numeric, updated_at = NOW()
                       WHERE id = (SELECT ${t.partyId} FROM upd) AND company_id = $1::uuid
                      RETURNING id
                    )
                    SELECT (SELECT count(*)::int FROM vchr) AS voucher_found,
                           COALESCE((SELECT invoice_id::text FROM vchr), '') AS voucher_invoice_id,
                           COALESCE((SELECT amount_applied FROM vchr), 0) AS voucher_amount_applied,
                           (SELECT count(*)::int FROM inv) AS inv_found,
                           COALESCE((SELECT status FROM inv), '') AS inv_status,
                           COALESCE((SELECT total_amount FROM inv), 0) AS inv_total,
                           COALESCE((SELECT paid_amount FROM inv), 0) AS inv_paid,
                           (SELECT count(*)::int FROM upd) AS updated,
                           (SELECT count(*)::int FROM partyUpd) AS party_updated`;
      return {
        sql,
        params: [
          session.user.companyId, String(p.voucherId), String(p.invoiceId),
          Number(p.amountApplied), Number(p.baseCurrencyApplied),
          p.updatedBy ? String(p.updatedBy) : null,
        ],
      };
    },
  });

  // Phase-64: accounting.getCashFlowAggregates — the IAS 7 indirect
  // statement's ~20 sequential aggregate reads collapse into ONE
  // statement of scalar subqueries over one row. The code-prefix groups
  // are compile-time constants of the statement definition (never user
  // input); the only payload values are the three validated dates.
  // $1 company (session), $2 from, $3 to, $4 begin (day before from).
  // Net-direction expressions keep each movement to a single subquery:
  // rev_net_credit = SUM(credit-debit) on '4%', the debit nets are
  // SUM(debit-credit) — arithmetically identical to the renderer's
  // dr/cr pairs it replaces.
  registerRpc('accounting.getCashFlowAggregates', {
    paramCount: 4,
    validate: (p) => {
      const day = /^\d{4}-\d{2}-\d{2}$/;
      if (!day.test(String(p.fromDate || '')) || !day.test(String(p.toDate || '')) || !day.test(String(p.beginDate || ''))) {
        throw new Error('fromDate/toDate/beginDate must be YYYY-MM-DD');
      }
      if (String(p.fromDate) > String(p.toDate)) throw new Error('Invalid date range');
    },
    compose: (p, session) => {
      const bs = (prefix, dateSlot, excludes = '') => `(SELECT COALESCE(SUM(je.debit - je.credit), 0)
          FROM journal_entries je
          JOIN transactions t ON t.id = je.transaction_id
          JOIN accounts a ON a.id = je.account_id
         WHERE je.company_id = $1::uuid AND t.status = 'posted' AND t.deleted_at IS NULL
           AND t.date < ($${dateSlot}::date + INTERVAL '1 day')
           AND a.code LIKE '${prefix}%'${excludes})`;
      const net = (expr, likeCond) => `(SELECT COALESCE(SUM(${expr}), 0)
          FROM journal_entries je
          JOIN transactions t ON t.id = je.transaction_id
          JOIN accounts a ON a.id = je.account_id
         WHERE je.company_id = $1::uuid AND t.status = 'posted' AND t.deleted_at IS NULL
           AND t.date >= $2::date AND t.date < ($3::date + INTERVAL '1 day')
           AND (${likeCond}))`;
      const depAccount = `(SELECT account_id FROM default_accounts
                            WHERE company_id = $1::uuid AND function_key = 'default_depreciation_expense' LIMIT 1)`;
      const depNet = (withAccounts) => `(SELECT COALESCE(SUM(je.debit - je.credit), 0)
          FROM journal_entries je
          JOIN transactions t ON t.id = je.transaction_id${withAccounts ? ' JOIN accounts a ON a.id = je.account_id' : ''}
         WHERE je.company_id = $1::uuid AND t.status = 'posted' AND t.deleted_at IS NULL
           AND t.date >= $2::date AND t.date < ($3::date + INTERVAL '1 day')
           AND je.account_id = ${depAccount}${withAccounts ? " AND (a.code LIKE '526%' OR a.code LIKE '527%')" : ''})`;
      const equityExcl = " AND t.reference NOT LIKE 'CLS-%' AND t.reference NOT LIKE 'OPENING-%'";
      const sql = `SELECT ${net('je.credit - je.debit', "a.code LIKE '4%'")} AS rev_net_credit,
                            ${net('je.debit - je.credit', "a.code LIKE '5%'")} AS exp_net_debit,
                            ${net('je.debit - je.credit', "(a.code LIKE '526%' OR a.code LIKE '527%')")} AS dep_net,
                            ${depNet(false)} AS dep_only,
                            ${depNet(true)} AS dep_overlap,
                            ${bs('112', 3)} AS ar_end,
                            ${bs('112', 4)} AS ar_begin,
                            ${bs('211', 3)} AS ap_end,
                            ${bs('211', 4)} AS ap_begin,
                            ${bs('113', 3)} AS inv_end,
                            ${bs('113', 4)} AS inv_begin,
                            ${bs('213', 3)} AS vat_end,
                            ${bs('213', 4)} AS vat_begin,
                            ${bs('215', 3)} AS pay_end,
                            ${bs('215', 4)} AS pay_begin,
                            ${bs('111', 3)} AS cash_end,
                            ${bs('111', 4)} AS cash_begin,
                            ${bs('3', 3, equityExcl)} AS equity_end,
                            ${bs('3', 4, equityExcl)} AS equity_begin,
                            ${net('je.debit - je.credit', "a.code LIKE '12101%'")} AS capex_net,
                            (SELECT COALESCE(SUM(je.debit), 0)
                               FROM journal_entries je
                               JOIN transactions t ON t.id = je.transaction_id
                               JOIN accounts a ON a.id = je.account_id
                              WHERE je.company_id = $1::uuid AND t.status = 'posted' AND t.deleted_at IS NULL
                                AND t.date >= $2::date AND t.date < ($3::date + INTERVAL '1 day')
                                AND t.reference LIKE 'DSP-%' AND a.code LIKE '111%') AS proceeds`;
      return {
        sql,
        params: [session.user.companyId, String(p.fromDate), String(p.toDate), String(p.beginDate)],
      };
    },
  });

  // accounting.getTransactions — uses json_agg so the renderer no longer
  // needs a second round-trip to fetch journal entries.
  registerRpc('accounting.getTransactions', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT t.*, COALESCE(json_agg(json_build_object(
              'id', je.id, 'transaction_id', je.transaction_id,
              'account_id', je.account_id, 'debit', je.debit, 'credit', je.credit,
              'memo', je.memo, 'account_name', a.name_ar, 'account_code', a.code)
              ORDER BY je.id) FILTER (WHERE je.id IS NOT NULL), '[]'::json) AS entries
            FROM transactions t
            LEFT JOIN journal_entries je ON je.transaction_id = t.id
            LEFT JOIN accounts a ON a.id = je.account_id
            WHERE t.company_id = $1 AND ($2::boolean IS TRUE OR t.deleted_at IS NULL)
            GROUP BY t.id
            ORDER BY t.date DESC`,
      params: [session.user.companyId, p.includeDeleted === true],
    }),
  });

  // Phase-66: accounting.getTransactionsOwned — the owned/includeDeleted
  // list variant (plain t.* rows, no entries fan-out, unlike
  // accounting.getTransactions above). $1 company (session),
  // $2 ownedByUserId (uuid|null), $3 includeDeleted.
  registerRpc('accounting.getTransactionsOwned', {
    paramCount: 3,
    validate: (p) => {
      if (p.ownedByUserId && !UUID_RE.test(String(p.ownedByUserId))) throw new Error('ownedByUserId must be a uuid');
    },
    compose: (p, session) => ({
      sql: `SELECT t.* FROM transactions t
             WHERE t.company_id = $1::uuid
               AND ($2::uuid IS NULL OR t.created_by = $2::uuid OR t.created_by IS NULL)
               AND ($3::boolean IS TRUE OR t.deleted_at IS NULL)
             ORDER BY t.date DESC`,
      params: [session.user.companyId, p.ownedByUserId ? String(p.ownedByUserId) : null, p.includeDeleted === true],
    }),
  });

  // accounting.createTransaction — composes the dynamic CTE + VALUES in
  // the main process so the renderer only sends structured data. The
  // paramCount varies with entry count, so this method opts out of the
  // static check via a special validator that returns the final params.
  ipcMain.handle('db:rpc:accounting.createTransaction', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    try {
      const data = payload.data || {};
      const entries = Array.isArray(data.entries) ? data.entries : [];
      if (entries.length === 0) return { success: false, error: 'No journal entries provided' };
      if (!data.companyId || !data.date) return { success: false, error: 'companyId and date required' };
      if (String(data.companyId) !== String(session.user.companyId)) return { success: false, error: 'Cross-company access denied' };
      const status = data.status === undefined ? 'draft' : String(data.status);
      if (status !== 'draft' && status !== 'posted') return { success: false, error: 'Invalid transaction status' };
      const requiredPermission = status === 'posted' ? 'accounting.post' : 'accounting.create';
      if (!hasPermission(session, requiredPermission)) return { success: false, error: 'Permission denied' };
      const debitTotal = entries.reduce((sum, entry) => sum + Number(entry.debit || 0), 0);
      const creditTotal = entries.reduce((sum, entry) => sum + Number(entry.credit || 0), 0);
      if (!Number.isFinite(debitTotal) || !Number.isFinite(creditTotal)) return { success: false, error: 'Journal entry amounts must be finite' };
      if (Math.abs(debitTotal - creditTotal) > 0.01) return { success: false, error: 'Journal entry is not balanced' };
      if (status === 'posted') await assertPostingPeriodsOpen(session, data.date);

      const companyId = session.user.companyId;
      const accountIds = [...new Set(entries.map((entry) => String(entry.accountId || '')).filter(Boolean))];
      if (entries.some((entry) => !entry.accountId)) return { success: false, error: 'accountId required' };
      const accountSql = `SELECT id FROM accounts WHERE company_id = $1::uuid AND id = ANY($2::uuid[])`;
      assertSqlAuthorized(session, accountSql, [companyId, accountIds]);
      const accountResult = await execQuery(pool, accountSql, [companyId, accountIds]);
      if ((accountResult.rows || []).length !== accountIds.length) return { success: false, error: 'Journal account not found in company' };

      // Typed source link (0021): only when the type is known AND the row
      // exists in this company — a stale/foreign id stamps NULL, never fails.
      const SOURCE_TABLES = {
        sales_invoice: 'sales_invoices', sales_invoice_cogs: 'sales_invoices',
        purchase_invoice: 'purchase_invoices', sales_return: 'sales_returns',
        purchase_return: 'purchase_returns', receipt_voucher: 'receipt_vouchers',
        payment_voucher: 'payment_vouchers',
      };
      let sourceType = typeof data.sourceType === 'string' ? data.sourceType : null;
      let sourceId = typeof data.sourceId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.sourceId) ? data.sourceId : null;
      // No valid document source = a MANUAL entry. Stamp it explicitly so
      // party statements can include manual JE legs without ever mistaking
      // a system document's JE for one (0021 source link stays null).
      if (!sourceType || !sourceId || !SOURCE_TABLES[sourceType]) { sourceType = 'manual_journal'; sourceId = null; }
      else {
        const srcTable = SOURCE_TABLES[sourceType];
        const found = await execQuery(pool, `SELECT 1 FROM ${srcTable} WHERE id = $1::uuid AND company_id = $2::uuid`, [sourceId, companyId]);
        if (!found.rows || found.rows.length === 0) { sourceType = null; sourceId = null; }
      }
      const params = [
        companyId, data.date, data.reference ?? null, data.description ?? null,
        Number(data.totalAmount || 0), status, sourceType, sourceId,
      ]; // $7/$8 = source link (0021)
      const entryValues = [];
      let i = 9;
      for (const entry of entries) {
        entryValues.push(`((SELECT id FROM new_tx), $${i}, $${i + 1}, $${i + 2}, $${i + 3}, $${i + 4}, $${i + 5}, $${i + 6}::uuid)`);
        params.push(entry.accountId, Number(entry.debit || 0), Number(entry.credit || 0), entry.memo ?? null, companyId, ...partyPairOf(entry));
        i += 7;
      }
      const sql = `
        WITH new_tx AS (
          INSERT INTO transactions (company_id, date, reference, description, total_amount, status, source_type, source_id)
          VALUES ($1, $2::timestamptz, $3, $4, $5, $6, $7, $8)
          RETURNING id
        )
        INSERT INTO journal_entries (transaction_id, account_id, debit, credit, memo, company_id, party_type, party_id)
        VALUES ${entryValues.join(', ')}
        RETURNING transaction_id
      `;

      if (!isSqlAllowed(sql)) return { success: false, error: 'SQL operation not permitted' };
      assertSqlAuthorized(session, sql, params);
      const result = await execQuery(pool, sql, params);
      return { success: true, rows: result.rows, rowCount: result.rowCount };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Phase-67: accounting.createReceiptVoucher — atomic receipt-voucher
  // creation in ONE main-process transaction: voucher INSERT (partial-
  // unique idempotency arbitration), optional JE(s) composed from
  // structured specs, customer balance and invoice allocation. One
  // transaction replaces the renderer's two-phase insert-then-rest +
  // soft-delete compensation: a failed leg now rolls the voucher
  // insert back too, so no posted voucher can lack its journal entry
  // and no zombie soft-deleted voucher remains. Session-only
  // authorization (voucher-family precedent); created_by/updated_by
  // are stamped from the session.
  // Phase-76: manufacturing.reopenWorkOrder — header reset + actuals
  // reset in ONE main-process transaction (mirrors the renderer's
  // reopen batch; updated_by COALESCEs the caller-supplied user or
  // keeps the existing stamp, exactly like omitting the column did).
  ipcMain.handle('db:rpc:manufacturing.reopenWorkOrder', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!p.status || typeof p.status !== 'string' || p.status.length > 20) throw new Error('status required');
      if (p.updatedBy !== undefined && p.updatedBy !== null && !UUID_RE.test(String(p.updatedBy))) {
        throw new Error('updatedBy must be a uuid');
      }
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      await run(
        `UPDATE work_orders SET status = $1, actual_start_date = NULL, actual_end_date = NULL, wip_materials_cost = 0, updated_at = NOW(), updated_by = COALESCE($4::uuid, updated_by) WHERE id = $2::uuid AND company_id = $3::uuid AND deleted_at IS NULL`,
        [String(p.status), String(p.id), companyId, p.updatedBy ? String(p.updatedBy) : null],
      );
      await run(
        `UPDATE work_order_consumptions SET actual_quantity = 0, actual_unit_cost = 0 WHERE work_order_id = $1::uuid AND $2::uuid = (SELECT company_id FROM work_orders WHERE id = $1)`,
        [String(p.id), companyId],
      );
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(p.id) }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-77: manufacturing.startWorkOrder — atomic material issue:
  // stock ensure + movement + decrement per issued line, WIP JE from
  // the structured spec (no balance enforcement: per-account credit
  // rounding mirrors the renderer's builder exactly), FIFO layer
  // decrements, and the in_progress flip — ONE main-process
  // transaction replacing the renderer's runTransaction batch.
  ipcMain.handle('db:rpc:manufacturing.startWorkOrder', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      const dayRe = /^\d{4}-\d{2}-\d{2}$/;
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!Number.isFinite(Number(p.issuedCostTotal))) throw new Error('issuedCostTotal must be a finite number');
      if (p.userId !== undefined && p.userId !== null && !UUID_RE.test(String(p.userId))) throw new Error('userId must be a uuid');
      const issues = Array.isArray(p.issues) ? p.issues : [];
      if (issues.length > 1000) throw new Error('issues out of range');
      for (const i of issues) {
        if (!UUID_RE.test(String(i?.materialId || ''))) throw new Error('issue materialId must be a uuid');
        if (!UUID_RE.test(String(i?.warehouseId || ''))) throw new Error('issue warehouseId must be a uuid');
        if (!Number.isFinite(Number(i.quantity)) || Number(i.quantity) <= 0) throw new Error('issue quantity must be positive');
      }
      const fifo = Array.isArray(p.fifo) ? p.fifo : [];
      if (fifo.length > 10000) throw new Error('fifo out of range');
      for (const f of fifo) {
        if (!UUID_RE.test(String(f?.layerId || ''))) throw new Error('fifo layerId must be a uuid');
        if (!Number.isFinite(Number(f.qty)) || Number(f.qty) < 0) throw new Error('fifo qty must be a non-negative number');
      }
      let je = null;
      if (p.je) {
        je = p.je;
        if (!dayRe.test(String(je.date || ''))) throw new Error('je.date must be YYYY-MM-DD');
        if (!Number.isFinite(Number(je.totalAmount))) throw new Error('je.totalAmount must be a finite number');
        const entries = Array.isArray(je.entries) ? je.entries : [];
        if (entries.length === 0 || entries.length > 1000) throw new Error('je entries out of range');
        for (const e of entries) {
          if (!UUID_RE.test(String(e?.accountId || ''))) throw new Error('je entry accountId must be a uuid');
          if (!Number.isFinite(Number(e.debit)) || !Number.isFinite(Number(e.credit)) || Number(e.debit) < 0 || Number(e.credit) < 0) {
            throw new Error('je entry amounts must be non-negative finite numbers');
          }
        }
      }

      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };

      for (const i of issues) {
        await run(
          `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
          [companyId, String(i.materialId), String(i.warehouseId)],
        );
        await run(
          `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_by) VALUES ($1::uuid, $2::uuid, $3::uuid, 'out', $4::numeric, $5, $6, $7)`,
          [companyId, String(i.materialId), String(i.warehouseId), Number(i.quantity), p.orderNumber || String(p.id), 'صرف خامات لأمر تشغيل', p.userId ?? null],
        );
        await run(
          `UPDATE stock SET quantity = quantity - $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
          [Number(i.quantity), companyId, String(i.materialId), String(i.warehouseId)],
        );
      }

      if (je) {
        const rows = je.entries.map((_, idx) => {
          const base = 9 + idx * 6;
          return `((SELECT id FROM new_tx), $${base}::uuid, $${base + 1}::numeric, $${base + 2}::numeric, $${base + 3}, $6::uuid, $${base + 4}, $${base + 5}::uuid)`;
        }).join(', ');
        await run(
          `WITH new_tx AS (
             INSERT INTO transactions (company_id, date, reference, description, total_amount, status, source_type, source_id)
             VALUES ($1::uuid, $2::timestamptz, $3, $4, $5::numeric, 'posted', $7, $8::uuid)
             RETURNING id
           )
           INSERT INTO journal_entries (transaction_id, account_id, debit, credit, memo, company_id, party_type, party_id)
           VALUES ${rows}`,
          [companyId, String(je.date), je.reference ?? null, je.description ?? null,
            Number(je.totalAmount) || 0, companyId, je.sourceType ?? null, je.sourceId ?? null,
            ...je.entries.flatMap((e) => [String(e.accountId), Number(e.debit) || 0, Number(e.credit) || 0, e.memo ?? null, ...partyPairOf(e)])],
        );
      }

      await run(
        `UPDATE work_orders SET status = 'in_progress', actual_start_date = CURRENT_DATE, wip_materials_cost = $3::numeric, updated_by = COALESCE($4::uuid, updated_by) WHERE id = $1::uuid AND company_id = $2::uuid`,
        [String(p.id), companyId, Number(p.issuedCostTotal) || 0, p.userId ? String(p.userId) : null],
      );

      for (const f of fifo) {
        await run(
          `UPDATE inventory_layers SET qty_remaining = qty_remaining - $1::numeric WHERE id = $2::uuid AND company_id = $3::uuid AND qty_remaining >= $1::numeric`,
          [Number(f.qty) || 0, String(f.layerId), companyId],
        );
      }

      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(p.id), warehouse_id: p.defaultWarehouseId ?? null, issued_lines: issues.length }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-78: manufacturing.completeWorkOrder — atomic completion:
  // consumption actuals persist, variance stock moves (± FIFO layers),
  // FG receipt, moving-average product cost, FG FIFO layer, balanced
  // GL posting JE and the completed flip — ONE main-process
  // transaction replacing the renderer's runTransaction batch. All
  // decisions (quantities, costs, accounts, JE entries) are computed
  // renderer-side exactly as before; only structured data crosses.
  ipcMain.handle('db:rpc:manufacturing.completeWorkOrder', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      const dayRe = /^\d{4}-\d{2}-\d{2}$/;
      const roundCost = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
      const uuidIn = (v, label) => { if (!UUID_RE.test(String(v || ''))) throw new Error(`${label} must be a uuid`); };
      const fin = (v, label) => { const n = Number(v); if (!Number.isFinite(n)) throw new Error(`${label} must be a finite number`); return n; };
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      const actuals = Array.isArray(p.actuals) ? p.actuals : [];
      if (actuals.length > 10000) throw new Error('actuals out of range');
      for (const a of actuals) {
        uuidIn(a?.id, 'actual id');
        fin(a.actualQuantity, 'actualQuantity');
        fin(a.actualUnitCost, 'actualUnitCost');
      }
      const moves = Array.isArray(p.varianceMoves) ? p.varianceMoves : [];
      if (moves.length > 10000) throw new Error('varianceMoves out of range');
      for (const m of moves) {
        uuidIn(m?.materialId, 'move materialId');
        uuidIn(m?.warehouseId, 'move warehouseId');
        const d = fin(m.delta, 'move delta');
        if (d === 0) throw new Error('move delta must be non-zero');
        for (const f of Array.isArray(m.fifoConsume) ? m.fifoConsume : []) {
          uuidIn(f?.layerId, 'fifo layerId');
          fin(f.qty, 'fifo qty');
        }
        if (m.fifoRestore) {
          fin(m.fifoRestore.qty, 'fifoRestore qty');
          fin(m.fifoRestore.unitCost, 'fifoRestore unitCost');
          if (!dayRe.test(String(m.fifoRestore.receivedDate || ''))) throw new Error('fifoRestore.receivedDate must be YYYY-MM-DD');
        }
      }
      if (p.output) {
        uuidIn(p.output.productId, 'output productId');
        uuidIn(p.output.warehouseId, 'output warehouseId');
        fin(p.output.quantity, 'output quantity');
      }
      if (p.productCostUpdate) {
        uuidIn(p.productCostUpdate.productId, 'productCostUpdate productId');
        fin(p.productCostUpdate.newCostPrice, 'newCostPrice');
      }
      if (p.fgLayer) {
        uuidIn(p.fgLayer.productId, 'fgLayer productId');
        uuidIn(p.fgLayer.warehouseId, 'fgLayer warehouseId');
        fin(p.fgLayer.qty, 'fgLayer qty');
        fin(p.fgLayer.unitCost, 'fgLayer unitCost');
        if (!dayRe.test(String(p.fgLayer.receivedDate || ''))) throw new Error('fgLayer.receivedDate must be YYYY-MM-DD');
      }
      let je = null;
      if (p.je) {
        je = p.je;
        if (!dayRe.test(String(je.date || ''))) throw new Error('je.date must be YYYY-MM-DD');
        fin(je.totalAmount, 'je.totalAmount');
        const entries = Array.isArray(je.entries) ? je.entries : [];
        if (entries.length === 0 || entries.length > 1000) throw new Error('je entries out of range');
        for (const e of entries) {
          uuidIn(e?.accountId, 'je entry accountId');
          if (fin(e.debit, 'je debit') < 0 || fin(e.credit, 'je credit') < 0) throw new Error('je entry amounts must be non-negative');
        }
      }
      const flip = p.flip && typeof p.flip === 'object' ? p.flip : null;
      if (!flip) throw new Error('flip required');
      fin(flip.producedQuantity, 'flip.producedQuantity');
      fin(flip.totalCost, 'flip.totalCost');
      if (flip.outputWarehouseId && !UUID_RE.test(String(flip.outputWarehouseId))) throw new Error('flip.outputWarehouseId must be a uuid');
      if (flip.userId !== undefined && flip.userId !== null && !UUID_RE.test(String(flip.userId))) throw new Error('flip.userId must be a uuid');

      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };

      for (const a of actuals) {
        await run(
          `UPDATE work_order_consumptions SET actual_quantity = $2::numeric, actual_unit_cost = $3::numeric, updated_at = NOW() WHERE id = $1::uuid`,
          [String(a.id), Number(a.actualQuantity) || 0, Number(a.actualUnitCost) || 0],
        );
      }
      for (const m of moves) {
        const delta = Number(m.delta);
        const qty = Math.abs(delta);
        await run(
          `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
          [companyId, String(m.materialId), String(m.warehouseId)],
        );
        await run(
          `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_by) VALUES ($1::uuid, $2::uuid, $3::uuid, $8, $4::numeric, $5, $6, $7)`,
          [companyId, String(m.materialId), String(m.warehouseId), qty, p.orderNumber || String(p.id), m.notes ?? null, p.userId ?? null, delta > 0 ? 'out' : 'in'],
        );
        await run(
          delta > 0
            ? `UPDATE stock SET quantity = quantity - $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`
            : `UPDATE stock SET quantity = quantity + $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
          [qty, companyId, String(m.materialId), String(m.warehouseId)],
        );
        for (const f of Array.isArray(m.fifoConsume) ? m.fifoConsume : []) {
          await run(
            `UPDATE inventory_layers SET qty_remaining = qty_remaining - $1::numeric WHERE id = $2::uuid AND company_id = $3::uuid AND qty_remaining >= $1::numeric`,
            [Number(f.qty) || 0, String(f.layerId), companyId],
          );
        }
        if (m.fifoRestore) {
          const r = m.fifoRestore;
          const rQty = roundCost(r.qty);
          if (rQty > 0) {
            await run(
              `INSERT INTO inventory_layers (company_id, product_id, warehouse_id, qty_remaining, unit_cost, received_date, source_ref) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::numeric, $5::numeric, $6::date, $7)`,
              [companyId, String(m.materialId), String(m.warehouseId), rQty, roundCost(r.unitCost), String(r.receivedDate), r.sourceRef ?? null],
            );
          }
        }
      }
      if (p.output) {
        await run(
          `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
          [companyId, String(p.output.productId), String(p.output.warehouseId)],
        );
        await run(
          `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_by) VALUES ($1::uuid, $2::uuid, $3::uuid, 'in', $4::numeric, $5, $6, $7)`,
          [companyId, String(p.output.productId), String(p.output.warehouseId), Number(p.output.quantity) || 0, p.orderNumber || String(p.id), 'توريد منتج تام الإنتاج', p.userId ?? null],
        );
        await run(
          `UPDATE stock SET quantity = quantity + $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
          [Number(p.output.quantity) || 0, companyId, String(p.output.productId), String(p.output.warehouseId)],
        );
      }
      if (p.productCostUpdate) {
        await run(
          `UPDATE products SET cost_price = $1::numeric, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`,
          [Number(p.productCostUpdate.newCostPrice) || 0, String(p.productCostUpdate.productId), companyId],
        );
      }
      if (p.fgLayer) {
        const g = p.fgLayer;
        const gQty = roundCost(g.qty);
        if (gQty > 0) {
          await run(
            `INSERT INTO inventory_layers (company_id, product_id, warehouse_id, qty_remaining, unit_cost, received_date, source_ref) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::numeric, $5::numeric, $6::date, $7)`,
            [companyId, String(g.productId), String(g.warehouseId), gQty, roundCost(g.unitCost), String(g.receivedDate), g.sourceRef ?? null],
          );
        }
      }
      if (je) {
        const rows = je.entries.map((_, idx) => {
          const base = 9 + idx * 6;
          return `((SELECT id FROM new_tx), $${base}::uuid, $${base + 1}::numeric, $${base + 2}::numeric, $${base + 3}, $6::uuid, $${base + 4}, $${base + 5}::uuid)`;
        }).join(', ');
        await run(
          `WITH new_tx AS (
             INSERT INTO transactions (company_id, date, reference, description, total_amount, status, source_type, source_id)
             VALUES ($1::uuid, $2::timestamptz, $3, $4, $5::numeric, 'posted', $7, $8::uuid)
             RETURNING id
           )
           INSERT INTO journal_entries (transaction_id, account_id, debit, credit, memo, company_id, party_type, party_id)
           VALUES ${rows}`,
          [companyId, String(je.date), je.reference ?? null, je.description ?? null,
            Number(je.totalAmount) || 0, companyId, je.sourceType ?? null, je.sourceId ?? null,
            ...je.entries.flatMap((e) => [String(e.accountId), Number(e.debit) || 0, Number(e.credit) || 0, e.memo ?? null, ...partyPairOf(e)])],
        );
      }
      await run(
        `UPDATE work_orders SET status = 'completed', actual_end_date = CURRENT_DATE, produced_quantity = $3::numeric, total_cost = $4::numeric, wip_materials_cost = 0, output_warehouse_id = COALESCE($5::uuid, output_warehouse_id), updated_at = NOW(), updated_by = COALESCE($6::uuid, updated_by) WHERE id = $1::uuid AND company_id = $2::uuid`,
        [String(p.id), companyId, Number(flip.producedQuantity) || 0, Number(flip.totalCost) || 0, flip.outputWarehouseId ? String(flip.outputWarehouseId) : null, flip.userId ? String(flip.userId) : null],
      );

      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(p.id) }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-79: manufacturing.cancelWorkOrder — atomic cancellation:
  // material returns (ensure + movement + stock increment per line),
  // WIP settlement JE from the structured spec, and the cancelled
  // flip — ONE main-process transaction replacing the renderer's
  // runTransaction batch. Guards stay renderer-side.
  ipcMain.handle('db:rpc:manufacturing.cancelWorkOrder', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      const dayRe = /^\d{4}-\d{2}-\d{2}$/;
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (p.userId !== undefined && p.userId !== null && !UUID_RE.test(String(p.userId))) throw new Error('userId must be a uuid');
      const returns = Array.isArray(p.returns) ? p.returns : [];
      if (returns.length > 10000) throw new Error('returns out of range');
      for (const r of returns) {
        if (!UUID_RE.test(String(r?.materialId || ''))) throw new Error('return materialId must be a uuid');
        if (!UUID_RE.test(String(r?.warehouseId || ''))) throw new Error('return warehouseId must be a uuid');
        if (!Number.isFinite(Number(r.quantity)) || Number(r.quantity) <= 0) throw new Error('return quantity must be positive');
      }
      let je = null;
      if (p.je) {
        je = p.je;
        if (!dayRe.test(String(je.date || ''))) throw new Error('je.date must be YYYY-MM-DD');
        if (!Number.isFinite(Number(je.totalAmount))) throw new Error('je.totalAmount must be a finite number');
        const entries = Array.isArray(je.entries) ? je.entries : [];
        if (entries.length === 0 || entries.length > 1000) throw new Error('je entries out of range');
        for (const e of entries) {
          if (!UUID_RE.test(String(e?.accountId || ''))) throw new Error('je entry accountId must be a uuid');
          if (!Number.isFinite(Number(e.debit)) || !Number.isFinite(Number(e.credit)) || Number(e.debit) < 0 || Number(e.credit) < 0) {
            throw new Error('je entry amounts must be non-negative finite numbers');
          }
        }
      }

      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };

      for (const r of returns) {
        await run(
          `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
          [companyId, String(r.materialId), String(r.warehouseId)],
        );
        await run(
          `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_by) VALUES ($1::uuid, $2::uuid, $3::uuid, 'in', $4::numeric, $5, $6, $7)`,
          [companyId, String(r.materialId), String(r.warehouseId), Number(r.quantity), p.orderNumber || String(p.id), 'إلغاء أمر تشغيل — إرجاع خامات', p.userId ?? null],
        );
        await run(
          `UPDATE stock SET quantity = quantity + $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
          [Number(r.quantity), companyId, String(r.materialId), String(r.warehouseId)],
        );
      }

      if (je) {
        const rows = je.entries.map((_, idx) => {
          const base = 9 + idx * 6;
          return `((SELECT id FROM new_tx), $${base}::uuid, $${base + 1}::numeric, $${base + 2}::numeric, $${base + 3}, $6::uuid, $${base + 4}, $${base + 5}::uuid)`;
        }).join(', ');
        await run(
          `WITH new_tx AS (
             INSERT INTO transactions (company_id, date, reference, description, total_amount, status, source_type, source_id)
             VALUES ($1::uuid, $2::timestamptz, $3, $4, $5::numeric, 'posted', $7, $8::uuid)
             RETURNING id
           )
           INSERT INTO journal_entries (transaction_id, account_id, debit, credit, memo, company_id, party_type, party_id)
           VALUES ${rows}`,
          [companyId, String(je.date), je.reference ?? null, je.description ?? null,
            Number(je.totalAmount) || 0, companyId, je.sourceType ?? null, je.sourceId ?? null,
            ...je.entries.flatMap((e) => [String(e.accountId), Number(e.debit) || 0, Number(e.credit) || 0, e.memo ?? null, ...partyPairOf(e)])],
        );
      }

      await run(
        `UPDATE work_orders SET status = 'cancelled', wip_materials_cost = 0, updated_at = NOW(), updated_by = COALESCE($3::uuid, updated_by) WHERE id = $1::uuid AND company_id = $2::uuid`,
        [String(p.id), companyId, p.userId ? String(p.userId) : null],
      );

      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(p.id), returned_lines: returns.length }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-81: inventory.createStockTransfer — header + lines INSERT in
  // ONE main-process transaction (the renderer used to commit the
  // header first and could orphan it when the lines insert failed or
  // the line list was empty). Audit stamps come from the session.
  ipcMain.handle('db:rpc:inventory.createStockTransfer', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const hdr = p.header && typeof p.header === 'object' ? p.header : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!UUID_RE.test(String(hdr.fromWarehouseId || ''))) throw new Error('fromWarehouseId must be a uuid');
      if (!UUID_RE.test(String(hdr.toWarehouseId || ''))) throw new Error('toWarehouseId must be a uuid');
      if (!hdr.date || typeof hdr.date !== 'string') throw new Error('date required');
      const lines = Array.isArray(p.lines) ? p.lines : [];
      if (lines.length === 0 || lines.length > 10000) throw new Error('lines out of range');
      for (const l of lines) {
        if (!UUID_RE.test(String(l?.productId || ''))) throw new Error('line productId must be a uuid');
        if (!Number.isFinite(Number(l.quantity))) throw new Error('line quantity must be a finite number');
      }
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      const ins = await run(
        `INSERT INTO warehouse_transfers (company_id, from_warehouse_id, to_warehouse_id, date, transfer_number, reference, notes, status, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9) RETURNING id`,
        [companyId, String(hdr.fromWarehouseId), String(hdr.toWarehouseId), hdr.date, hdr.transferNumber ?? null, hdr.reference ?? null, hdr.notes ?? null, hdr.status ?? 'draft', session.user.id],
      );
      const transferId = ins.rows?.[0]?.id;
      if (!transferId) throw new Error('Failed to create transfer header');
      const placeholders = lines.map((_, i) => `($1, $${i * 2 + 2}, $${i * 2 + 3})`).join(', ');
      await run(
        `INSERT INTO warehouse_transfer_lines (transfer_id, product_id, quantity) VALUES ${placeholders}`,
        [String(transferId), ...lines.flatMap((l) => [String(l.productId), Number(l.quantity)])],
      );
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(transferId) }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-81: inventory.completeStockTransfer — draft-guarded header
  // read, atomic stock floor (runtime-aggregate CASE, mirroring the
  // renderer), destination ensure, transfer movements both ways,
  // stock decrements/increments and the completed flip — ONE
  // main-process transaction. Floor failure rolls back everything,
  // exactly like the renderer's adapter.transaction batch.
  ipcMain.handle('db:rpc:inventory.completeStockTransfer', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (p.userId !== undefined && p.userId !== null && !UUID_RE.test(String(p.userId))) throw new Error('userId must be a uuid');
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      const hdrRes = await run(
        `SELECT from_warehouse_id, to_warehouse_id FROM warehouse_transfers WHERE id = $1 AND company_id = $2 AND status = 'draft'`,
        [String(p.id), companyId],
      );
      if (!hdrRes.rows?.[0]) {
        await client.query('ROLLBACK');
        began = false;
        return { success: false, error: 'Transfer not found or not in draft status' };
      }
      const fromId = String(hdrRes.rows[0].from_warehouse_id);
      const toId = String(hdrRes.rows[0].to_warehouse_id);
      if (p.enforceFloor !== false) {
        await run(
          `SELECT CASE WHEN EXISTS (
                  SELECT 1 FROM warehouse_transfer_lines wtl
                  LEFT JOIN stock s ON s.company_id = $2::uuid AND s.product_id = wtl.product_id AND s.warehouse_id = $3::uuid
                 WHERE wtl.transfer_id = $1::uuid AND COALESCE(s.quantity, 0) < wtl.quantity
                ) THEN 1 / (SELECT COUNT(*) FROM warehouse_transfer_lines WHERE transfer_id = $1::uuid AND 1 = 0) ELSE 1 END AS stock_floor_ok`,
          [String(p.id), companyId, fromId],
        );
      }
      await run(
        `INSERT INTO stock (company_id, product_id, warehouse_id, quantity)
         SELECT $2::uuid, wtl.product_id, $3::uuid, 0
           FROM warehouse_transfer_lines wtl
           LEFT JOIN stock s ON s.company_id = $2::uuid AND s.product_id = wtl.product_id AND s.warehouse_id = $3::uuid
          WHERE wtl.transfer_id = $1::uuid AND s.id IS NULL
          GROUP BY wtl.product_id`,
        [String(p.id), companyId, toId],
      );
      await run(
        `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_at)
         SELECT $2::uuid, wtl.product_id, $3::uuid, 'transfer', wtl.quantity, $1, 'تحويل صادر', NOW()
           FROM warehouse_transfer_lines wtl WHERE wtl.transfer_id = $1::uuid`,
        [String(p.id), companyId, fromId],
      );
      await run(
        `INSERT INTO stock_movements (company_id, product_id, warehouse_id, type, quantity, reference, notes, created_at)
         SELECT $2::uuid, wtl.product_id, $4::uuid, 'transfer', wtl.quantity, $1, 'تحويل وارد', NOW()
           FROM warehouse_transfer_lines wtl WHERE wtl.transfer_id = $1::uuid`,
        [String(p.id), companyId, fromId, toId],
      );
      await run(
        `UPDATE stock s SET quantity = s.quantity - sub.qty, updated_at = NOW()
           FROM (SELECT product_id, SUM(quantity) AS qty FROM warehouse_transfer_lines WHERE transfer_id = $1::uuid GROUP BY product_id) sub
          WHERE s.company_id = $2::uuid AND s.warehouse_id = $3::uuid AND s.product_id = sub.product_id`,
        [String(p.id), companyId, fromId],
      );
      await run(
        `UPDATE stock s SET quantity = s.quantity + sub.qty, updated_at = NOW()
           FROM (SELECT product_id, SUM(quantity) AS qty FROM warehouse_transfer_lines WHERE transfer_id = $1::uuid GROUP BY product_id) sub
          WHERE s.company_id = $2::uuid AND s.warehouse_id = $3::uuid AND s.product_id = sub.product_id`,
        [String(p.id), companyId, toId],
      );
      await run(
        `UPDATE warehouse_transfers SET status = 'completed', updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid`,
        [String(p.id), companyId, p.userId ? String(p.userId) : null],
      );
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(p.id) }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-82: inventory.updateProduct — header write first (failure
  // aborts), then m2m category replacement and base-unit price sync
  // as savepoint-guarded optional steps whose failures become the
  // renderer's warnings (partial success reported, never silent).
  ipcMain.handle('db:rpc:inventory.updateProduct', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const hdr = p.header && typeof p.header === 'object' ? p.header : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (p.updatedBy !== undefined && p.updatedBy !== null && !UUID_RE.test(String(p.updatedBy))) throw new Error('updatedBy must be a uuid');
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      await run(
        `UPDATE products SET name_ar = $1, name_en = $2, code = $3, barcode = $4, sku = $5, unit = $6, cost_price = $7, sale_price = $8, is_active = $9, image = $10, min_stock = $11, max_stock = $12, reorder_point = $13, category_id = $14, product_type_id = $15, standard_cost = COALESCE($16::numeric, standard_cost), updated_by = $17, updated_at = NOW() WHERE id = $18 AND company_id = $19`,
        [hdr.nameAr ?? null, hdr.nameEn ?? null, hdr.code ?? null, hdr.barcode ?? null, hdr.sku ?? null, hdr.unit ?? null,
          hdr.costPrice ?? null, hdr.salePrice ?? null, hdr.isActive ?? null, hdr.image ?? null, hdr.minStock ?? null,
          hdr.maxStock ?? null, hdr.reorderPoint ?? null, hdr.categoryId ?? null, hdr.productTypeId ?? null,
          hdr.standardCost ?? null, p.updatedBy ?? null, String(p.id), companyId],
      );
      const warnings = [];
      if (Array.isArray(p.categoryIds)) {
        try {
          await client.query('SAVEPOINT sp_del');
          await run(
            'DELETE FROM product_product_categories WHERE product_id = $1 AND $2 = (SELECT company_id FROM products WHERE id = $1)',
            [String(p.id), companyId],
          );
          await client.query('RELEASE SAVEPOINT sp_del');
          if (p.categoryIds.length > 0) {
            try {
              await client.query('SAVEPOINT sp_ins');
              for (const cid of p.categoryIds) {
                if (!UUID_RE.test(String(cid || ''))) throw new Error('category id must be a uuid');
              }
              const catValues = p.categoryIds.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2})`).join(', ');
              await run(
                `INSERT INTO product_product_categories (product_id, category_id) VALUES ${catValues} ON CONFLICT DO NOTHING`,
                p.categoryIds.flatMap((cid) => [String(p.id), String(cid)]),
              );
              await client.query('RELEASE SAVEPOINT sp_ins');
            } catch (e) {
              await client.query('ROLLBACK TO SAVEPOINT sp_ins');
              warnings.push(`تعذّر ربط التصنيفات: ${e instanceof Error ? e.message : String(e)}`);
            }
          }
        } catch (e) {
          await client.query('ROLLBACK TO SAVEPOINT sp_del');
          warnings.push(`تعذّر تحديث التصنيفات: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (p.sync && typeof p.sync === 'object') {
        try {
          await client.query('SAVEPOINT sp_sync');
          const syncFields = [];
          const syncParams = [];
          let sIdx = 1;
          if (p.sync.salePrice !== undefined) { syncFields.push(`sale_price = $${sIdx++}::numeric`); syncParams.push(p.sync.salePrice); }
          if (p.sync.costPrice !== undefined) { syncFields.push(`purchase_price = $${sIdx++}::numeric`); syncParams.push(p.sync.costPrice); }
          syncFields.push('updated_at = NOW()');
          syncParams.push(String(p.id));
          syncParams.push(companyId);
          await run(
            `UPDATE product_units SET ${syncFields.join(', ')} WHERE product_id = $${sIdx++}::uuid AND company_id = $${sIdx}::uuid AND is_base`,
            syncParams,
          );
          await client.query('RELEASE SAVEPOINT sp_sync');
        } catch (e) {
          await client.query('ROLLBACK TO SAVEPOINT sp_sync');
          warnings.push(`تعذّر مزامنة أسعار الوحدة الأساسية: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ warnings }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-82: inventory.createInventoryTransaction — single movement
  // (+ stock delta unless transfer) in one transaction.
  ipcMain.handle('db:rpc:inventory.createInventoryTransaction', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!p.type || typeof p.type !== 'string' || p.type.length > 30) throw new Error('type required');
      if (!UUID_RE.test(String(p.productId || ''))) throw new Error('productId must be a uuid');
      if (!UUID_RE.test(String(p.warehouseId || ''))) throw new Error('warehouseId must be a uuid');
      if (!Number.isFinite(Number(p.quantity)) || !Number.isFinite(Number(p.delta))) throw new Error('quantity/delta must be finite numbers');
      if (p.userId !== undefined && p.userId !== null && !UUID_RE.test(String(p.userId))) throw new Error('userId must be a uuid');
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      const ins = await run(
        `INSERT INTO stock_movements (company_id, type, product_id, warehouse_id, quantity, reference, notes, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [companyId, p.type, String(p.productId), String(p.warehouseId), Number(p.quantity), p.reference ?? null, p.notes ?? null, p.userId ?? null, p.userId ?? null],
      );
      const movementId = ins.rows?.[0]?.id;
      if (p.type !== 'transfer') {
        await run(
          `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
          [companyId, String(p.productId), String(p.warehouseId)],
        );
        await run(
          `UPDATE stock SET quantity = quantity + $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
          [Number(p.delta) || 0, companyId, String(p.productId), String(p.warehouseId)],
        );
      }
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: movementId ?? null }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-82: inventory.createInventoryTransactions — multi-line
  // document (movements per line + grouped stock deltas) in one
  // transaction; transfer documents move no stock here, as before.
  ipcMain.handle('db:rpc:inventory.createInventoryTransactions', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!p.type || typeof p.type !== 'string' || p.type.length > 30) throw new Error('type required');
      if (p.userId !== undefined && p.userId !== null && !UUID_RE.test(String(p.userId))) throw new Error('userId must be a uuid');
      const lines = Array.isArray(p.lines) ? p.lines : [];
      const grouped = Array.isArray(p.grouped) ? p.grouped : [];
      if (lines.length === 0 || lines.length > 10000) throw new Error('lines out of range');
      for (const l of lines) {
        if (!UUID_RE.test(String(l?.productId || ''))) throw new Error('line productId must be a uuid');
        if (!UUID_RE.test(String(l?.warehouseId || ''))) throw new Error('line warehouseId must be a uuid');
        if (!Number.isFinite(Number(l.quantity))) throw new Error('line quantity must be a finite number');
      }
      for (const g of grouped) {
        if (!UUID_RE.test(String(g?.productId || ''))) throw new Error('grouped productId must be a uuid');
        if (!UUID_RE.test(String(g?.warehouseId || ''))) throw new Error('grouped warehouseId must be a uuid');
        if (!Number.isFinite(Number(g.delta))) throw new Error('grouped delta must be a finite number');
      }
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      for (const l of lines) {
        await run(
          `INSERT INTO stock_movements (company_id, type, product_id, warehouse_id, quantity, reference, notes, created_by, updated_by) VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::numeric, $6, $7, $8::uuid, $9::uuid)`,
          [companyId, p.type, String(l.productId), String(l.warehouseId), Number(l.quantity), p.reference ?? null, l.notes ?? p.docNotes ?? null, p.userId ?? null, p.userId ?? null],
        );
      }
      if (p.type !== 'transfer') {
        const seen = new Set();
        for (const g of grouped) {
          const key = `${g.productId}|${g.warehouseId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          await run(
            `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) SELECT $1::uuid, $2::uuid, $3::uuid, 0 WHERE NOT EXISTS (SELECT 1 FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid)`,
            [companyId, String(g.productId), String(g.warehouseId)],
          );
        }
        for (const g of grouped) {
          await run(
            `UPDATE stock SET quantity = quantity + $1::numeric, updated_at = NOW() WHERE company_id = $2::uuid AND product_id = $3::uuid AND warehouse_id = $4::uuid`,
            [Number(g.delta) || 0, companyId, String(g.productId), String(g.warehouseId)],
          );
        }
      }
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [], rowCount: lines.length };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-82: inventory.createStockAdjustment — header + child lines
  // in one transaction (mirrors the renderer's single CTE statement).
  ipcMain.handle('db:rpc:inventory.createStockAdjustment', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const hdr = p.header && typeof p.header === 'object' ? p.header : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!hdr.date || typeof hdr.date !== 'string') throw new Error('date required');
      if (hdr.productId && !UUID_RE.test(String(hdr.productId))) throw new Error('productId must be a uuid');
      if (hdr.warehouseId && !UUID_RE.test(String(hdr.warehouseId))) throw new Error('warehouseId must be a uuid');
      if (p.userId !== undefined && p.userId !== null && !UUID_RE.test(String(p.userId))) throw new Error('userId must be a uuid');
      const lines = Array.isArray(p.lines) ? p.lines : [];
      if (lines.length > 10000) throw new Error('lines out of range');
      const finOrNull = (v) => (v === null || v === undefined ? null : Number(v));
      for (const l of lines) {
        if (!UUID_RE.test(String(l?.productId || ''))) throw new Error('line productId must be a uuid');
        if (l.warehouseId && !UUID_RE.test(String(l.warehouseId))) throw new Error('line warehouseId must be a uuid');
        for (const f of ['systemQty', 'actualQty', 'difference', 'unitCost']) {
          if (l[f] !== null && l[f] !== undefined && !Number.isFinite(Number(l[f]))) throw new Error(`line ${f} must be a finite number`);
        }
      }
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      const ins = await run(
        `INSERT INTO stock_adjustments (company_id, date, adjustment_number, product_id, warehouse_id, system_qty, actual_qty, difference, reason, status, unit_cost, created_by, updated_by) VALUES ($1::uuid, $2::date, $3, $4::uuid, $5::uuid, $6::numeric, $7::numeric, $8::numeric, $9, $10, $11::numeric, $12::uuid, $13::uuid) RETURNING id`,
        [companyId, hdr.date, hdr.adjustmentNumber ?? null, hdr.productId ?? null, hdr.warehouseId ?? null,
          Number(hdr.systemQty) || 0, Number(hdr.actualQty) || 0, Number(hdr.difference) || 0,
          hdr.reason ?? null, hdr.status ?? 'draft', finOrNull(hdr.unitCost), p.userId ?? null, p.userId ?? null],
      );
      const adjId = ins.rows?.[0]?.id;
      if (!adjId) throw new Error('Failed to create stock adjustment');
      if (lines.length > 0) {
        const off = 3;
        const valueRows = lines.map((_, i) => {
          const b = off + i * 7;
          return `($${b + 1}::uuid, $${b + 2}::uuid, $${b + 3}::numeric, $${b + 4}::numeric, $${b + 5}::numeric, $${b + 6}::numeric, $${b + 7})`;
        }).join(', ');
        await run(
          `INSERT INTO stock_adjustment_lines (adjustment_id, company_id, product_id, warehouse_id, system_qty, actual_qty, difference, unit_cost, reason)
           SELECT $1::uuid, $2::uuid, v.product_id, v.warehouse_id, v.system_qty, v.actual_qty, v.difference, v.unit_cost, v.reason
             FROM (VALUES ${valueRows}) v(product_id, warehouse_id, system_qty, actual_qty, difference, unit_cost, reason)`,
          [String(adjId), companyId, ...lines.flatMap((l) => [String(l.productId), l.warehouseId ?? null, Number(l.systemQty) || 0, Number(l.actualQty) || 0, Number(l.difference) || 0, finOrNull(l.unitCost), l.reason ?? null])],
        );
      }
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(adjId) }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-83: purchases.createOrder — header + lines INSERT in one
  // main-process transaction (mirrors the renderer's single CTE).
  ipcMain.handle('db:rpc:purchases.createOrder', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const hdr = p.header && typeof p.header === 'object' ? p.header : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!UUID_RE.test(String(hdr.supplierId || ''))) throw new Error('supplierId must be a uuid');
      if (hdr.cashBoxId && !UUID_RE.test(String(hdr.cashBoxId))) throw new Error('cashBoxId must be a uuid');
      if (p.userId !== undefined && p.userId !== null && !UUID_RE.test(String(p.userId))) throw new Error('userId must be a uuid');
      if (!Number.isFinite(Number(hdr.totalAmount))) throw new Error('totalAmount must be a finite number');
      if (hdr.status !== undefined && hdr.status !== null && hdr.status !== 'draft') {
        throw new Error('Purchase orders must be created as drafts.');
      }
      const lines = Array.isArray(p.lines) ? p.lines : [];
      if (lines.length > 10000) throw new Error('lines out of range');
      for (const l of lines) {
        if (!UUID_RE.test(String(l?.productId || ''))) throw new Error('line productId must be a uuid');
        if (!Number.isFinite(Number(l.quantity)) || !Number.isFinite(Number(l.unitPrice)) || !Number.isFinite(Number(l.lineTotal))) {
          throw new Error('line amounts must be finite numbers');
        }
        if (l.unitId !== undefined && l.unitId !== null && !UUID_RE.test(String(l.unitId))) throw new Error('line unitId must be a uuid');
      }
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      {
        const supChk = await run('SELECT id FROM suppliers WHERE id = $1::uuid AND company_id = $2::uuid', [String(hdr.supplierId), companyId]);
        if (!supChk.rows?.length) throw new Error('Supplier not found in company');
        if (hdr.cashBoxId) {
          const cbChk = await run('SELECT id FROM cash_boxes WHERE id = $1::uuid AND company_id = $2::uuid', [String(hdr.cashBoxId), companyId]);
          if (!cbChk.rows?.length) throw new Error('Cash box not found in company');
        }
        if (lines.length) {
          const ids = [...new Set(lines.map((l) => String(l.productId)))];
          const prChk = await run('SELECT id FROM products WHERE company_id = $1::uuid AND id = ANY($2::uuid[])', [companyId, ids]);
          if ((prChk.rows || []).length !== ids.length) throw new Error('Product not found in company');
        }
      }
      const params = [String(p.id), companyId, hdr.orderNumber ?? null, String(hdr.supplierId), hdr.date ?? null, hdr.expectedDate ?? null,
        Number(hdr.totalAmount) || 0, hdr.status ?? 'draft', hdr.paymentType ?? 'credit', hdr.cashBoxId ?? null,
        hdr.notes ?? null, session.user.id, session.user.id, hdr.reference ?? null];
      let sql = `WITH ord AS (INSERT INTO purchase_orders (id,company_id,order_number,supplier_id,date,expected_date,total_amount,status,payment_type,cash_box_id,notes,created_by,updated_by,reference) VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5::date,$6::date,$7::numeric,$8::varchar,$9,$10::uuid,$11,$12::uuid,$13::uuid,$14) RETURNING id)`;
      if (lines.length > 0) {
        const lineValues = [];
        for (const l of lines) {
          const off = params.length;
          lineValues.push(`($${off + 1}::uuid,$${off + 2}::uuid,$${off + 3}::numeric,$${off + 4}::numeric,$${off + 5}::numeric,$${off + 6}::uuid,$${off + 7}::numeric,$${off + 8}::numeric,$${off + 9}::text)`);
          params.push(String(p.id), String(l.productId), Number(l.quantity) || 0, Number(l.unitPrice) || 0, Number(l.lineTotal) || 0, l.unitId ?? null, Number(l.unitFactor) || 0, Number(l.baseQuantity) || 0, l.description ?? null);
        }
        sql += `,lines_ins AS (INSERT INTO purchase_order_lines (order_id,product_id,quantity,unit_price,line_total,unit_id,unit_factor,base_quantity,description) SELECT v.order_id,v.product_id,v.quantity,v.unit_price,v.line_total,v.unit_id,v.unit_factor,v.base_quantity,v.description FROM ord JOIN (VALUES ${lineValues.join(',')}) v(order_id,product_id,quantity,unit_price,line_total,unit_id,unit_factor,base_quantity,description) ON true)`;
      }
      sql += ' SELECT id FROM ord';
      const ins = await run(sql, params);
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(ins.rows?.[0]?.id ?? p.id) }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-83: purchases.deleteOrder — lines + header delete in one
  // transaction (company-scoped lines delete mirrors the renderer).
  ipcMain.handle('db:rpc:purchases.deleteOrder', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      // Only drafts may be hard-deleted: a sent / converted order is a business
      // record (and an invoice may still point at its purchase_order_id).
      const cur = await run('SELECT status FROM purchase_orders WHERE id = $1::uuid AND company_id = $2::uuid FOR UPDATE', [String(p.id), companyId]);
      if (!cur.rows?.length) throw new Error('Order not found');
      if (String(cur.rows[0].status) !== 'draft') throw new Error('Only draft purchase orders can be deleted');
      await run('DELETE FROM purchase_order_lines WHERE order_id = $1::uuid AND $2::uuid = (SELECT company_id FROM purchase_orders WHERE id = $1)', [String(p.id), companyId]);
      await run('DELETE FROM purchase_orders WHERE id = $1::uuid AND company_id = $2::uuid', [String(p.id), companyId]);
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-83: purchases.deleteReturn — guarded soft-delete in ONE
  // statement; snapshot counts returned so the renderer keeps its
  // exact refusal messages (not found / already deleted / not draft).
  ipcMain.handle('db:rpc:purchases.deleteReturn', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!p.reason || typeof p.reason !== 'string' || !p.reason.trim()) throw new Error('reason required');
      if (p.userId !== undefined && p.userId !== null && !UUID_RE.test(String(p.userId))) throw new Error('userId must be a uuid');
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      const res = await run(
        `WITH cur AS (
           SELECT status, deleted_at FROM purchase_returns WHERE id = $1::uuid AND company_id = $2::uuid
         ), upd AS (
           UPDATE purchase_returns
              SET deleted_at = NOW(), deleted_by = $3, deleted_reason = $4, updated_by = $3, updated_at = NOW()
            WHERE id = $1::uuid AND company_id = $2::uuid AND deleted_at IS NULL AND status = 'draft'
            RETURNING id
         )
         SELECT (SELECT count(*)::int FROM cur) AS found,
                COALESCE((SELECT status FROM cur), '') AS status,
                COALESCE((SELECT deleted_at::text FROM cur), '') AS deleted_at,
                (SELECT count(*)::int FROM upd) AS deleted`,
        [String(p.id), companyId, session.user.id, String(p.reason).trim()],
      );
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: res.rows, rowCount: res.rowCount };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-84: purchases.createReturn — header + lines INSERT in one
  // main-process transaction (mirrors the renderer's single CTE).
  ipcMain.handle('db:rpc:purchases.createReturn', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const hdr = p.header && typeof p.header === 'object' ? p.header : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!UUID_RE.test(String(hdr.supplierId || ''))) throw new Error('supplierId must be a uuid');
      if (hdr.invoiceId && !UUID_RE.test(String(hdr.invoiceId))) throw new Error('invoiceId must be a uuid');
      if (hdr.cashBoxId && !UUID_RE.test(String(hdr.cashBoxId))) throw new Error('cashBoxId must be a uuid');
      if (p.userId !== undefined && p.userId !== null && !UUID_RE.test(String(p.userId))) throw new Error('userId must be a uuid');
      for (const f of ['subtotal', 'vatAmount', 'totalAmount', 'exchangeRate', 'baseCurrencyAmount']) {
        if (hdr[f] !== undefined && hdr[f] !== null && !Number.isFinite(Number(hdr[f]))) throw new Error(`${f} must be a finite number`);
      }
      if (hdr.status !== undefined && hdr.status !== null && hdr.status !== 'draft') {
        throw new Error('Purchase returns must be created as drafts.');
      }
      const lines = Array.isArray(p.lines) ? p.lines : [];
      if (lines.length > 10000) throw new Error('lines out of range');
      for (const l of lines) {
        if (!UUID_RE.test(String(l?.productId || ''))) throw new Error('line productId must be a uuid');
        if (l.unitId !== undefined && l.unitId !== null && !UUID_RE.test(String(l.unitId))) throw new Error('line unitId must be a uuid');
        for (const f of ['quantity', 'unitPrice', 'lineTotal', 'unitFactor', 'baseQuantity']) {
          if (l[f] !== undefined && l[f] !== null && !Number.isFinite(Number(l[f]))) throw new Error(`line ${f} must be a finite number`);
        }
      }
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      {
        const supChk = await run('SELECT id FROM suppliers WHERE id = $1::uuid AND company_id = $2::uuid', [String(hdr.supplierId), companyId]);
        if (!supChk.rows?.length) throw new Error('Supplier not found in company');
        if (hdr.cashBoxId) {
          const cbChk = await run('SELECT id FROM cash_boxes WHERE id = $1::uuid AND company_id = $2::uuid', [String(hdr.cashBoxId), companyId]);
          if (!cbChk.rows?.length) throw new Error('Cash box not found in company');
        }
        if (lines.length) {
          const ids = [...new Set(lines.map((l) => String(l.productId)))];
          const prChk = await run('SELECT id FROM products WHERE company_id = $1::uuid AND id = ANY($2::uuid[])', [companyId, ids]);
          if ((prChk.rows || []).length !== ids.length) throw new Error('Product not found in company');
        }
      }
      const params = [String(p.id), companyId, hdr.returnNumber ?? null, hdr.invoiceId ?? null, String(hdr.supplierId), hdr.date ?? null,
        hdr.subtotal ?? null, hdr.vatAmount ?? null, hdr.totalAmount ?? null, hdr.status ?? 'draft',
        hdr.paymentType ?? 'credit', hdr.cashBoxId ?? null, hdr.notes ?? null, hdr.reason ?? null,
        session.user.id, session.user.id, hdr.reference ?? null, hdr.currencyCode ?? 'YER',
        Number(hdr.exchangeRate) || 1, Number(hdr.baseCurrencyAmount) || ((Number(hdr.totalAmount) || 0) * (Number(hdr.exchangeRate) || 1))];
      let sql = `WITH ret AS (INSERT INTO purchase_returns (id,company_id,return_number,invoice_id,supplier_id,date,subtotal,vat_amount,total_amount,status,payment_type,cash_box_id,notes,reason,created_by,updated_by,reference,currency_code,exchange_rate,base_currency_amount) VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,$6::date,$7,$8,$9,$10,$11,$12::uuid,$13,$14,$15::uuid,$16::uuid,$17,$18,$19::numeric,$20::numeric) RETURNING id)`;
      if (lines.length > 0) {
        const lineValues = [];
        for (const l of lines) {
          const off = params.length;
          lineValues.push(`($${off + 1}::uuid,$${off + 2}::uuid,$${off + 3}::varchar,$${off + 4}::numeric,$${off + 5}::numeric,$${off + 6}::numeric,$${off + 7}::uuid,$${off + 8}::numeric,$${off + 9}::numeric)`);
          params.push(String(p.id), String(l.productId), l.description ?? null, Number(l.quantity) || 0, Number(l.unitPrice) || 0, Number(l.lineTotal) || 0, l.unitId ?? null, Number(l.unitFactor) || 0, Number(l.baseQuantity) || 0);
        }
        sql += `,lines_ins AS (INSERT INTO purchase_return_lines (return_id,product_id,description,quantity,unit_price,line_total,unit_id,unit_factor,base_quantity) SELECT v.return_id,v.product_id,v.description,v.quantity,v.unit_price,v.line_total,v.unit_id,v.unit_factor,v.base_quantity FROM ret JOIN (VALUES ${lineValues.join(',')}) v(return_id,product_id,description,quantity,unit_price,line_total,unit_id,unit_factor,base_quantity) ON true)`;
      }
      sql += ' SELECT id FROM ret';
      const ins = await run(sql, params);
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(ins.rows?.[0]?.id ?? p.id) }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-85: reports.getDashboardData — the dashboard's eight read
  // groups in ONE main-process call (scalars as one row of subqueries;
  // series/top-products/AR/cashflow/trend/category as row sets). SQL
  // lifted verbatim from useDashboard.fetchDashboardData; assembly
  // (CRM KPIs, aging buckets, trends) stays renderer-side.
  ipcMain.handle('db:rpc:reports.getDashboardData', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    try {
      const dayRe = /^\d{4}-\d{2}-\d{2}$/;
      for (const f of ['from', 'to', 'trendFrom']) {
        if (!dayRe.test(String(p[f] || ''))) throw new Error(`${f} must be YYYY-MM-DD`);
      }
      const monthly = p.monthly === true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(pool, sql, params);
      };
      const scalarsRes = await run(
        // Dashboard P&L definitions mirror ProfitAnalysisReport:
        //   revenue  = posted sales net of VAT (base currency)
        //   expenses = COGS from posted sale lines (base qty x frozen unit_cost)
        //            + posted journal legs on `expense` accounts, excluding the
        //              default COGS account (COGS already carries it).
        // Previously expenses summed purchase_invoices only, so cost of goods
        // and every voucher/payroll/depreciation expense never reached the
        // dashboard card. Every joined tenant table is company-scoped (and
        // default_accounts is aliased) for the raw-SQL tenant gate.
        `SELECT (SELECT COALESCE(SUM(COALESCE(si.base_currency_amount, si.total_amount) - COALESCE(si.vat_amount * NULLIF(si.exchange_rate, 0), si.vat_amount, 0)), 0) FROM sales_invoices si WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3 AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL) AS revenue,
                (SELECT COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) FROM sales_invoice_lines sil JOIN sales_invoices si ON si.id = sil.invoice_id WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3 AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL) + (SELECT COALESCE(SUM(je.debit - je.credit), 0) FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id JOIN accounts a ON a.id = je.account_id WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1 AND a.type = 'expense' AND t.status = 'posted' AND t.deleted_at IS NULL AND t.date >= $2 AND t.date <= $3 AND NOT (a.code = '51101' OR a.id IN (SELECT da.account_id FROM default_accounts da WHERE da.company_id = $1 AND da.function_key = 'default_cogs' AND da.account_id IS NOT NULL))) AS expenses,
                (SELECT COUNT(*)::int FROM sales_invoices si WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3 AND si.deleted_at IS NULL) AS invoices_count,
                (SELECT COUNT(*)::int FROM customers c WHERE c.company_id = $1) AS customers_count,
                (SELECT COUNT(*)::int FROM suppliers s WHERE s.company_id = $1) AS suppliers_count,
                (SELECT COUNT(*)::int FROM employees e WHERE e.company_id = $1) AS employees_count,
                (SELECT COUNT(*)::int FROM products p WHERE p.company_id = $1 AND p.is_active = true) AS products_count,
                (SELECT COUNT(*)::int FROM sales_invoices si WHERE si.company_id = $1 AND si.status NOT IN ('paid', 'cancelled') AND si.deleted_at IS NULL AND si.due_date < CURRENT_DATE AND si.paid_amount < si.total_amount) AS overdue_count,
                (SELECT COUNT(*)::int FROM stock s JOIN products p ON s.product_id = p.id WHERE p.company_id = $1 AND s.company_id = $1 AND p.is_active = true AND s.min_stock_alert IS NOT NULL AND s.quantity <= s.min_stock_alert) AS low_stock_count,
                (SELECT COUNT(*) FILTER (WHERE rv.status = 'posted')::int FROM receipt_vouchers rv WHERE rv.company_id = $1 AND rv.date >= $2 AND rv.date <= $3 AND rv.deleted_at IS NULL) AS receipt_vouchers_count,
                (SELECT COALESCE(SUM(CASE WHEN rv.status = 'posted' THEN COALESCE(NULLIF(rv.base_currency_amount, 0), rv.amount) ELSE 0 END), 0) FROM receipt_vouchers rv WHERE rv.company_id = $1 AND rv.date >= $2 AND rv.date <= $3 AND rv.deleted_at IS NULL) AS receipt_vouchers_total,
                (SELECT COUNT(*) FILTER (WHERE rv.status = 'draft')::int FROM receipt_vouchers rv WHERE rv.company_id = $1 AND rv.date >= $2 AND rv.date <= $3 AND rv.deleted_at IS NULL) AS receipt_vouchers_drafts,
                (SELECT COUNT(*) FILTER (WHERE pv.status = 'posted')::int FROM payment_vouchers pv WHERE pv.company_id = $1 AND pv.date >= $2 AND pv.date <= $3 AND pv.deleted_at IS NULL) AS payment_vouchers_count,
                (SELECT COALESCE(SUM(CASE WHEN pv.status = 'posted' THEN COALESCE(NULLIF(pv.base_currency_amount, 0), pv.amount) ELSE 0 END), 0) FROM payment_vouchers pv WHERE pv.company_id = $1 AND pv.date >= $2 AND pv.date <= $3 AND pv.deleted_at IS NULL) AS payment_vouchers_total,
                (SELECT COUNT(*) FILTER (WHERE pv.status = 'draft')::int FROM payment_vouchers pv WHERE pv.company_id = $1 AND pv.date >= $2 AND pv.date <= $3 AND pv.deleted_at IS NULL) AS payment_vouchers_drafts`,
        [companyId, String(p.from), String(p.to)],
      );
      // Series buckets aggregate each source in its own CTE: the previous
      // months x sales x purchases join fanned out and multiplied both sums
      // whenever a bucket held more than one invoice of each kind.
      const seriesSql = monthly
        ? `WITH months AS (
             SELECT generate_series(date_trunc('month', $2::date), date_trunc('month', $3::date), '1 month'::interval) AS m
           ),
           rev AS (
             SELECT to_char(si.date, 'YYYY-MM') AS ym,
                    COALESCE(SUM(COALESCE(si.base_currency_amount, si.total_amount) - COALESCE(si.vat_amount * NULLIF(si.exchange_rate, 0), si.vat_amount, 0)), 0) AS revenue
               FROM sales_invoices si
              WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
                AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
              GROUP BY 1
           ),
           cogs AS (
             SELECT to_char(si.date, 'YYYY-MM') AS ym,
                    COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cogs
               FROM sales_invoice_lines sil
               JOIN sales_invoices si ON si.id = sil.invoice_id
              WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
                AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
              GROUP BY 1
           ),
           exp AS (
             SELECT to_char(t.date, 'YYYY-MM') AS ym,
                    COALESCE(SUM(je.debit - je.credit), 0) AS exp
               FROM journal_entries je
               JOIN transactions t ON t.id = je.transaction_id
               JOIN accounts a ON a.id = je.account_id
              WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1
                AND a.type = 'expense' AND t.status = 'posted' AND t.deleted_at IS NULL
                AND t.date >= $2 AND t.date <= $3
                AND NOT (a.code = '51101' OR a.id IN (SELECT da.account_id FROM default_accounts da WHERE da.company_id = $1 AND da.function_key = 'default_cogs' AND da.account_id IS NOT NULL))
              GROUP BY 1
           )
           SELECT to_char(months.m, 'YYYY-MM') AS month,
                  COALESCE(rev.revenue, 0) AS revenue,
                  COALESCE(cogs.cogs, 0) + COALESCE(exp.exp, 0) AS expenses
             FROM months
             LEFT JOIN rev ON rev.ym = to_char(months.m, 'YYYY-MM')
             LEFT JOIN cogs ON cogs.ym = to_char(months.m, 'YYYY-MM')
             LEFT JOIN exp ON exp.ym = to_char(months.m, 'YYYY-MM')
            ORDER BY months.m`
        : `WITH days AS (
             SELECT generate_series($2::date, $3::date, '1 day'::interval)::date AS d
           ),
           rev AS (
             SELECT si.date::date AS day,
                    COALESCE(SUM(COALESCE(si.base_currency_amount, si.total_amount) - COALESCE(si.vat_amount * NULLIF(si.exchange_rate, 0), si.vat_amount, 0)), 0) AS revenue
               FROM sales_invoices si
              WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
                AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
              GROUP BY 1
           ),
           cogs AS (
             SELECT si.date::date AS day,
                    COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cogs
               FROM sales_invoice_lines sil
               JOIN sales_invoices si ON si.id = sil.invoice_id
              WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
                AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
              GROUP BY 1
           ),
           exp AS (
             SELECT t.date::date AS day,
                    COALESCE(SUM(je.debit - je.credit), 0) AS exp
               FROM journal_entries je
               JOIN transactions t ON t.id = je.transaction_id
               JOIN accounts a ON a.id = je.account_id
              WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1
                AND a.type = 'expense' AND t.status = 'posted' AND t.deleted_at IS NULL
                AND t.date >= $2 AND t.date <= $3
                AND NOT (a.code = '51101' OR a.id IN (SELECT da.account_id FROM default_accounts da WHERE da.company_id = $1 AND da.function_key = 'default_cogs' AND da.account_id IS NOT NULL))
              GROUP BY 1
           )
           SELECT to_char(days.d, 'YYYY-MM-DD') AS day,
                  COALESCE(rev.revenue, 0) AS revenue,
                  COALESCE(cogs.cogs, 0) + COALESCE(exp.exp, 0) AS expenses
             FROM days
             LEFT JOIN rev ON rev.day = days.d
             LEFT JOIN cogs ON cogs.day = days.d
             LEFT JOIN exp ON exp.day = days.d
            ORDER BY days.d`;
      const seriesRes = await run(seriesSql, [companyId, String(p.from), String(p.to)]);
      const topRes = await run(
        `SELECT p.name_ar AS name, COALESCE(SUM(COALESCE(sil.base_currency_line_total, sil.line_total)), 0) AS value
           FROM products p
           JOIN sales_invoice_lines sil ON sil.product_id = p.id
           JOIN sales_invoices si ON sil.invoice_id = si.id
          WHERE p.company_id = $1 AND si.company_id = $1 AND si.date >= $2 AND si.date <= $3 AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
          GROUP BY p.id, p.name_ar ORDER BY value DESC LIMIT 5`,
        [companyId, String(p.from), String(p.to)],
      );
      const arCustomersRes = await run(
        `SELECT id, name, phone, balance FROM customers WHERE company_id = $1`,
        [companyId],
      );
      const arBucketsRes = await run(
        `SELECT si.customer_id, si.date::text AS date, si.due_date::text AS due_date,
                (COALESCE(si.base_currency_amount, si.total_amount) - COALESCE(si.base_currency_paid, si.paid_amount, 0)) AS outstanding, si.invoice_number
           FROM sales_invoices si
          WHERE si.company_id = $1 AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL AND COALESCE(si.payment_type, 'credit') <> 'cash'
          UNION ALL
          SELECT c.id, COALESCE(c.opening_date, DATE '1900-01-01')::text, NULL, COALESCE(c.opening_balance,0), 'OPENING'
            FROM customers c WHERE c.company_id = $1 AND COALESCE(c.opening_balance,0) > 0
          UNION ALL
          SELECT rv.customer_id, rv.date::text, NULL, -GREATEST(COALESCE(rv.base_currency_amount, rv.amount, 0) - COALESCE(rv.base_currency_applied, rv.amount_applied, 0), 0), 'RECEIPT'
            FROM receipt_vouchers rv WHERE rv.company_id = $1 AND rv.status = 'posted' AND rv.deleted_at IS NULL
          UNION ALL
          SELECT sr.customer_id, sr.date::text, NULL, -COALESCE(NULLIF(sr.base_currency_amount,0), sr.total_amount,0), 'RETURN'
            FROM sales_returns sr WHERE sr.company_id = $1 AND sr.status = 'posted' AND sr.deleted_at IS NULL`,
        [companyId],
      );
      const cashSql = monthly
        ? `WITH months AS (
             SELECT generate_series(date_trunc('month', $2::date), date_trunc('month', $3::date), '1 month'::interval) AS m
           )
           SELECT TO_CHAR(months.m, 'YYYY-MM') AS month,
                  COALESCE(SUM(je.credit) FILTER (WHERE je.credit > 0), 0) AS inflow,
                  COALESCE(SUM(je.debit) FILTER (WHERE je.debit > 0), 0) AS outflow
             FROM months
             LEFT JOIN journal_entries je ON je.company_id = $1
                  AND EXISTS (SELECT 1 FROM transactions t WHERE t.id = je.transaction_id AND t.company_id = $1 AND t.status = 'posted' AND t.deleted_at IS NULL) AND date_trunc('month', je.created_at) = months.m
             LEFT JOIN accounts a ON je.account_id = a.id AND a.company_id = $1
                   AND (a.name_ar ILIKE '%صندوق%' OR a.name_ar ILIKE '%نقد%' OR a.name_ar ILIKE '%خزينة%' OR a.name_en ILIKE '%cash%' OR a.name_en ILIKE '%treasury%')
            WHERE je.id IS NULL OR a.id IS NOT NULL
            GROUP BY months.m ORDER BY months.m`
        : `WITH days AS (
             SELECT generate_series($2::date, $3::date, '1 day'::interval)::date AS d
           )
           SELECT TO_CHAR(days.d, 'YYYY-MM-DD') AS day,
                  COALESCE(SUM(je.credit) FILTER (WHERE je.credit > 0), 0) AS inflow,
                  COALESCE(SUM(je.debit) FILTER (WHERE je.debit > 0), 0) AS outflow
             FROM days
             LEFT JOIN journal_entries je ON je.company_id = $1
                  AND EXISTS (SELECT 1 FROM transactions t WHERE t.id = je.transaction_id AND t.company_id = $1 AND t.status = 'posted' AND t.deleted_at IS NULL) AND je.created_at::date = days.d
             LEFT JOIN accounts a ON je.account_id = a.id AND a.company_id = $1
                   AND (a.name_ar ILIKE '%صندوق%' OR a.name_ar ILIKE '%نقد%' OR a.name_ar ILIKE '%خزينة%' OR a.name_en ILIKE '%cash%' OR a.name_en ILIKE '%treasury%')
            GROUP BY days.d ORDER BY days.d`;
      const cashRes = await run(cashSql, [companyId, String(p.from), String(p.to)]);
      // Trend buckets: sales = posted net revenue; purchases = posted purchase
      // invoices; profit = sales - COGS - operating expenses (same basis as
      // the KPI cards). Separate CTEs prevent the join fan-out the old
      // sales x purchases join produced whenever a day held both.
      const trendRes = await run(
        `WITH days AS (
           SELECT generate_series($2::date, $3::date, '1 day'::interval)::date AS d
         ),
         sales AS (
           SELECT si.date::date AS day,
                  COALESCE(SUM(COALESCE(si.base_currency_amount, si.total_amount) - COALESCE(si.vat_amount * NULLIF(si.exchange_rate, 0), si.vat_amount, 0)), 0) AS sales
             FROM sales_invoices si
            WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
              AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
            GROUP BY 1
         ),
         purch AS (
           SELECT pi.date::date AS day,
                  COALESCE(SUM(COALESCE(pi.base_currency_amount, pi.total_amount)), 0) AS purchases
             FROM purchase_invoices pi
            WHERE pi.company_id = $1 AND pi.date >= $2 AND pi.date <= $3
              AND pi.status IN ('posted', 'partially_paid', 'paid') AND pi.deleted_at IS NULL
            GROUP BY 1
         ),
         cogs AS (
           SELECT si.date::date AS day,
                  COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cogs
             FROM sales_invoice_lines sil
             JOIN sales_invoices si ON si.id = sil.invoice_id
            WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
              AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
            GROUP BY 1
         ),
         exp AS (
           SELECT t.date::date AS day,
                  COALESCE(SUM(je.debit - je.credit), 0) AS exp
             FROM journal_entries je
             JOIN transactions t ON t.id = je.transaction_id
             JOIN accounts a ON a.id = je.account_id
            WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1
              AND a.type = 'expense' AND t.status = 'posted' AND t.deleted_at IS NULL
              AND t.date >= $2 AND t.date <= $3
              AND NOT (a.code = '51101' OR a.id IN (SELECT da.account_id FROM default_accounts da WHERE da.company_id = $1 AND da.function_key = 'default_cogs' AND da.account_id IS NOT NULL))
            GROUP BY 1
         )
         SELECT to_char(days.d, 'YYYY-MM-DD') AS day,
                COALESCE(sales.sales, 0) AS sales,
                COALESCE(purch.purchases, 0) AS purchases,
                COALESCE(sales.sales, 0) - COALESCE(cogs.cogs, 0) - COALESCE(exp.exp, 0) AS profit
           FROM days
           LEFT JOIN sales ON sales.day = days.d
           LEFT JOIN purch ON purch.day = days.d
           LEFT JOIN cogs ON cogs.day = days.d
           LEFT JOIN exp ON exp.day = days.d
          ORDER BY days.d`,
        [companyId, String(p.trendFrom), String(p.to)],
      );
      const catRes = await run(
        `SELECT COALESCE(pc.name, 'غير مصنف') AS name,
                COALESCE(SUM(s.quantity * p.cost_price), 0) AS value
           FROM stock s
           JOIN products p ON s.product_id = p.id
           LEFT JOIN product_product_categories ppc ON ppc.product_id = p.id
           LEFT JOIN product_categories pc ON ppc.category_id = pc.id AND pc.company_id = $1
          WHERE p.company_id = $1 AND s.company_id = $1
          GROUP BY pc.name ORDER BY value DESC LIMIT 6`,
        [companyId],
      );
      return {
        success: true,
        data: {
          scalars: scalarsRes.rows?.[0] || {},
          series: seriesRes.rows || [],
          topProducts: topRes.rows || [],
          arCustomers: arCustomersRes.rows || [],
          arBuckets: arBucketsRes.rows || [],
          cashFlow: cashRes.rows || [],
          salesTrend: trendRes.rows || [],
          categoryShare: catRes.rows || [],
        },
      };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Phase-93: reports.getProfitAnalysis — the profit report's nine
  // read groups in ONE main-process call, SQL lifted verbatim from
  // ProfitAnalysisReport.computePeriod; assembly (currency
  // breakdowns, expense categories, month labels) stays renderer-side.
  ipcMain.handle('db:rpc:reports.getProfitAnalysis', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    try {
      const dayRe = /^\d{4}-\d{2}-\d{2}$/;
      for (const f of ['from', 'to']) {
        if (!dayRe.test(String(p[f] || ''))) throw new Error(`${f} must be YYYY-MM-DD`);
      }
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(pool, sql, params);
      };
      const params = [companyId, String(p.from), String(p.to)];
      const revRes = await run(
        `SELECT COALESCE(SUM(COALESCE(base_currency_amount, total_amount) - COALESCE(vat_amount * NULLIF(exchange_rate, 0), vat_amount, 0)), 0) AS revenue,
                COALESCE(SUM(COALESCE(vat_amount * NULLIF(exchange_rate, 0), vat_amount, 0)), 0) AS vat,
                COUNT(*) AS invoice_count
           FROM sales_invoices
          WHERE company_id = $1 AND date >= $2 AND date <= $3
            AND status IN ('posted', 'partially_paid', 'paid') AND deleted_at IS NULL`,
        params,
      );
      if (!revRes.success) return { success: false, error: revRes.error || 'Query failed' };
      const revCurrRes = await run(
        `SELECT currency_code, COALESCE(SUM(total_amount - vat_amount), 0) AS amount, COUNT(*) AS inv_count
           FROM sales_invoices
          WHERE company_id = $1 AND date >= $2 AND date <= $3
            AND status IN ('posted', 'partially_paid', 'paid') AND deleted_at IS NULL
          GROUP BY currency_code`,
        params,
      );
      if (!revCurrRes.success) return { success: false, error: revCurrRes.error || 'Query failed' };
      const discountRes = await run(
        `SELECT COALESCE(SUM(discount_amount), 0) AS discount
           FROM sales_invoices
          WHERE company_id = $1 AND date >= $2 AND date <= $3
            AND status IN ('posted', 'partially_paid', 'paid') AND deleted_at IS NULL`,
        params,
      );
      if (!discountRes.success) return { success: false, error: discountRes.error || 'Query failed' };
      const discountCurrRes = await run(
        `SELECT currency_code, COALESCE(SUM(discount_amount), 0) AS amount
           FROM sales_invoices
          WHERE company_id = $1 AND date >= $2 AND date <= $3
            AND status IN ('posted', 'partially_paid', 'paid') AND deleted_at IS NULL
          GROUP BY currency_code`,
        params,
      );
      if (!discountCurrRes.success) return { success: false, error: discountCurrRes.error || 'Query failed' };
      const cogsRes = await run(
        `SELECT COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cogs
           FROM sales_invoice_lines sil
           JOIN sales_invoices si ON si.id = sil.invoice_id
          WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
            AND si.status IN ('posted','partially_paid','paid') AND si.deleted_at IS NULL`,
        params,
      );
      if (!cogsRes.success) return { success: false, error: cogsRes.error || 'Query failed' };
      const cogsCurrRes = await run(
        `SELECT si.currency_code, COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS amount
           FROM sales_invoice_lines sil
           JOIN sales_invoices si ON si.id = sil.invoice_id
          WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
            AND si.status IN ('posted','partially_paid','paid') AND si.deleted_at IS NULL
          GROUP BY si.currency_code`,
        params,
      );
      if (!cogsCurrRes.success) return { success: false, error: cogsCurrRes.error || 'Query failed' };
      const expenseMovRes = await run(
        `SELECT je.account_id, COALESCE(SUM(je.debit), 0) AS debits, COALESCE(SUM(je.credit), 0) AS credits
           FROM journal_entries je
           JOIN transactions t ON t.id = je.transaction_id
           JOIN accounts a ON a.id = je.account_id
          WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1
            AND a.type = 'expense'
            AND t.status = 'posted' AND t.deleted_at IS NULL
            AND t.date >= $2
            AND t.date <= $3
            AND NOT (a.code = '51101' OR a.id IN (SELECT da.account_id FROM default_accounts da WHERE da.company_id = $1 AND da.function_key = 'default_cogs' AND da.account_id IS NOT NULL))
          GROUP BY je.account_id`,
        params,
      );
      if (!expenseMovRes.success) return { success: false, error: expenseMovRes.error || 'Query failed' };
      const productsRes = await run(
        `SELECT p.id, p.name_ar,
                COALESCE(SUM(COALESCE(sil.base_currency_line_total, sil.line_total)), 0) AS revenue,
                COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity)), 0) AS qty_sold,
                COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cost
           FROM products p
           JOIN sales_invoice_lines sil ON sil.product_id = p.id
           JOIN sales_invoices si ON si.id = sil.invoice_id
          WHERE p.company_id = $1 AND si.company_id = $1
            AND si.date >= $2
            AND si.date <= $3
            AND si.status IN ('posted','partially_paid','paid') AND si.deleted_at IS NULL
          GROUP BY p.id, p.name_ar
          HAVING SUM(COALESCE(sil.base_currency_line_total, sil.line_total)) > 0
          ORDER BY revenue DESC
          LIMIT 10`,
        params,
      );
      if (!productsRes.success) return { success: false, error: productsRes.error || 'Query failed' };
      const monthlyRes = await run(
        `WITH months AS (
             SELECT to_char(d, 'YYYY-MM') AS ym
               FROM generate_series(date_trunc('month', $2::date), date_trunc('month', $3::date), '1 month'::interval) AS d
           ),
           rev AS (
             SELECT to_char(si.date, 'YYYY-MM') AS ym,
                    COALESCE(SUM(COALESCE(si.base_currency_amount, si.total_amount) - COALESCE(si.vat_amount * NULLIF(si.exchange_rate, 0), si.vat_amount, 0)), 0) AS revenue
               FROM sales_invoices si
              WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
                AND si.status IN ('posted','partially_paid','paid') AND si.deleted_at IS NULL
              GROUP BY 1
           ),
           cogs AS (
             SELECT to_char(si.date, 'YYYY-MM') AS ym,
                    COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cogs
               FROM sales_invoice_lines sil
               JOIN sales_invoices si ON si.id = sil.invoice_id
              WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
                AND si.status IN ('posted','partially_paid','paid') AND si.deleted_at IS NULL
              GROUP BY 1
           ),
           exp AS (
             SELECT to_char(t.date, 'YYYY-MM') AS ym,
                    COALESCE(SUM(je.debit - je.credit), 0) AS exp
               FROM journal_entries je
               JOIN transactions t ON t.id = je.transaction_id
               JOIN accounts a ON a.id = je.account_id
              WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1
                AND a.type = 'expense'
                AND t.status = 'posted' AND t.deleted_at IS NULL
                AND t.date >= $2
                AND t.date <= $3
                AND NOT (a.code = '51101' OR a.id IN (SELECT da.account_id FROM default_accounts da WHERE da.company_id = $1 AND da.function_key = 'default_cogs' AND da.account_id IS NOT NULL))
              GROUP BY 1
           )
           SELECT months.ym,
                  COALESCE(rev.revenue, 0) AS revenue,
                  COALESCE(cogs.cogs, 0) AS cogs,
                  COALESCE(exp.exp, 0) AS exp
             FROM months
             LEFT JOIN rev ON rev.ym = months.ym
             LEFT JOIN cogs ON cogs.ym = months.ym
             LEFT JOIN exp ON exp.ym = months.ym
            ORDER BY months.ym`,
        params,
      );
      if (!monthlyRes.success) return { success: false, error: monthlyRes.error || 'Query failed' };
      return {
        success: true,
        data: {
          revRow: revRes.rows?.[0] || {},
          revByCurrencyRows: revCurrRes.rows || [],
          discountRow: discountRes.rows?.[0] || {},
          discountByCurrencyRows: discountCurrRes.rows || [],
          cogsRow: cogsRes.rows?.[0] || {},
          cogsByCurrencyRows: cogsCurrRes.rows || [],
          expenseMovementRows: expenseMovRes.rows || [],
          productRows: productsRes.rows || [],
          monthlyRows: monthlyRes.rows || [],
        },
      };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Phase-94: core.getAppSettings — the seven read groups behind
  // useSettings.readSettings in ONE call, SQL lifted verbatim;
  // per-group failures degrade to empty rows exactly like the
  // renderer's per-query success checks did.
  ipcMain.handle('db:rpc:core.getAppSettings', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const companyId = session.user.companyId;
    try {
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        const res = await execQuery(pool, sql, params);
        return res && res.success ? res.rows || [] : [];
      };
      const taxCountryRows = await run(`SELECT key, value FROM settings WHERE company_id = $1 AND key = 'tax.country_code' LIMIT 1`, [companyId]);
      const vatRows = await run(`SELECT vat_rate FROM vat_settings WHERE company_id = $1 AND is_active = true LIMIT 1`, [companyId]);
      const currencyRows = await run(`SELECT is_default, code FROM currencies WHERE company_id = $1 AND is_active = true`, [companyId]);
      const defaultAccountRows = await run(`SELECT function_key, account_id FROM default_accounts WHERE company_id = $1`, [companyId]);
      const branchRows = await run(`SELECT id FROM branches WHERE company_id = $1 AND is_active = true ORDER BY created_at ASC LIMIT 1`, [companyId]);
      const companyRows = await run(`SELECT date_format, decimal_places, calendar, fiscal_year_start FROM companies WHERE id = $1 LIMIT 1`, [companyId]);
      const invoiceSettingRows = await run(`SELECT key, value FROM settings WHERE company_id = $1 AND key IN ('invoice.showDiscount', 'invoice.showVat', 'documents.showReference')`, [companyId]);
      return {
        success: true,
        data: { taxCountryRows, vatRows, currencyRows, defaultAccountRows, branchRows, companyRows, invoiceSettingRows },
      };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Phase-95: core.setDefaultCurrency — clear-then-set in ONE
  // transaction (the renderer issued two sequential statements; a
  // crash between them left the company with no default currency).
  ipcMain.handle('db:rpc:core.setDefaultCurrency', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!UUID_RE.test(String(payload?.id || ''))) return { success: false, error: 'id must be a uuid' };
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      const cleared = await run('UPDATE currencies SET is_default = false WHERE company_id = $1', [companyId]);
      if (!cleared.success) throw new Error(cleared.error || 'Query failed');
      const set = await run('UPDATE currencies SET is_default = true WHERE id = $1 AND company_id = $2', [String(payload.id), companyId]);
      if (!set.success) throw new Error(set.error || 'Query failed');
      await client.query('COMMIT');
      began = false;
      return { success: true };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-98: analytics.execute — the query engine's three built
  // statements (count/detail/totals) executed main-side. The SQL is
  // composed renderer-side by buildAnalyticsQueries from the
  // catalog whitelist (identifiers validated, values bound), so the
  // handler re-checks the tenant invariant (params[0] === session
  // company on every statement) and runs each statement through
  // the same guard + authorization the renderer's raw channel
  // applies — no new trust for renderer-composed SQL.
  ipcMain.handle('db:rpc:analytics.execute', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = String(session.user.companyId);
    try {
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(pool, sql, params);
      };
      const checkTenant = (params) => {
        if (!Array.isArray(params) || String(params[0] ?? '') !== companyId) {
          throw new Error('Cross-company access denied');
        }
      };
      checkTenant(p.countParams);
      checkTenant(p.detailParams);
      if (p.totalsSql) checkTenant(p.totalsParams);
      const countRes = await run(String(p.countSql || ''), p.countParams);
      if (!countRes.success) return { success: false, error: countRes.error || 'Query failed' };
      const detailRes = await run(String(p.detailSql || ''), p.detailParams);
      if (!detailRes.success) return { success: false, error: detailRes.error || 'Query failed' };
      let totalsRow = {};
      if (p.totalsSql) {
        const totalsRes = await run(String(p.totalsSql), p.totalsParams);
        if (!totalsRes.success) return { success: false, error: totalsRes.error || 'Query failed' };
        totalsRow = totalsRes.rows?.[0] || {};
      }
      return {
        success: true,
        data: {
          rows: detailRes.rows || [],
          totalCount: Number(countRes.rows?.[0]?.__total ?? 0) || 0,
          totalsRow,
        },
      };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Phase-90: pos.resolveWalkInCustomer — configured default else the
  // conventional CASH customer, find-or-create in ONE statement (the
  // WHERE NOT EXISTS inside the statement is the race guard, exactly
  // as the renderer composed it). Session company only.
  ipcMain.handle('db:rpc:pos.resolveWalkInCustomer', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      const setting = await run(
        `SELECT value FROM settings WHERE company_id = $1::uuid AND key = 'pos.defaultWalkInCustomerId'`,
        [companyId],
      );
      const configured = setting.success ? String((setting.rows?.[0] && setting.rows[0].value) || '').trim() : '';
      if (configured && UUID_RE.test(configured)) {
        const live = await run(
          `SELECT id FROM customers WHERE id = $1::uuid AND company_id = $2::uuid AND is_active = true`,
          [configured, companyId],
        );
        if (live.success && live.rows?.[0]) {
          await client.query('COMMIT');
          began = false;
          return { success: true, rows: [{ id: String(live.rows[0].id), customer_id: String(live.rows[0].id) }] };
        }
      }
      const ensured = await run(
        `WITH sel AS (SELECT id FROM customers WHERE company_id = $1::uuid AND code = 'CASH' LIMIT 1),
              ins AS (INSERT INTO customers (company_id, code, name, is_active)
                      SELECT $1::uuid, 'CASH', 'عملاء النقدية', true
                       WHERE NOT EXISTS (SELECT 1 FROM sel)
                       RETURNING id)
         SELECT id FROM ins UNION ALL SELECT id FROM sel LIMIT 1`,
        [companyId],
      );
      await client.query('COMMIT');
      began = false;
      if (!ensured.success) return { success: false, error: ensured.error };
      if (ensured.rows?.[0]) {
        return { success: true, rows: [{ id: String(ensured.rows[0].id), customer_id: String(ensured.rows[0].id) }] };
      }
      return { success: false, error: 'عيّن عميل النقدية الافتراضي من إعدادات نقاط البيع' };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  ipcMain.handle('db:rpc:accounting.createReceiptVoucher', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload?.voucher && typeof payload.voucher === 'object' ? payload.voucher : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      const dayRe = /^\d{4}-\d{2}-\d{2}$/;
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('voucher id must be a uuid');
      if (!UUID_RE.test(String(p.customerId || ''))) throw new Error('customerId must be a uuid');
      if (p.invoiceId && !UUID_RE.test(String(p.invoiceId))) throw new Error('invoiceId must be a uuid');
      if (p.cashBoxId && !UUID_RE.test(String(p.cashBoxId))) throw new Error('cashBoxId must be a uuid');
      if (p.status !== 'draft' && p.status !== 'posted') throw new Error('Invalid voucher status');
      if (!p.voucherNumber || typeof p.voucherNumber !== 'string') throw new Error('voucherNumber required');
      if (!dayRe.test(String(p.date || ''))) throw new Error('date must be YYYY-MM-DD');
      for (const f of ['amount', 'amountApplied', 'exchangeRate', 'baseCurrencyAmount', 'baseCurrencyApplied']) {
        if (!Number.isFinite(Number(p[f]))) throw new Error(`${f} must be a finite number`);
      }
      const validateJe = (spec, label) => {
        if (!spec || typeof spec !== 'object') throw new Error(`${label} must be an object`);
        if (!dayRe.test(String(spec.date || ''))) throw new Error(`${label}.date must be YYYY-MM-DD`);
        if (!Number.isFinite(Number(spec.totalAmount))) throw new Error(`${label}.totalAmount must be a finite number`);
        const entries = Array.isArray(spec.entries) ? spec.entries : [];
        if (entries.length === 0 || entries.length > 1000) throw new Error(`${label} entries out of range`);
        let dr = 0;
        let cr = 0;
        for (const e of entries) {
          if (!UUID_RE.test(String(e?.accountId || ''))) throw new Error(`${label} entry accountId must be a uuid`);
          const d = Number(e.debit);
          const c = Number(e.credit);
          if (!Number.isFinite(d) || !Number.isFinite(c) || d < 0 || c < 0) throw new Error(`${label} entry amounts must be non-negative finite numbers`);
          dr += d;
          cr += c;
        }
        if (Math.abs(dr - cr) > 0.01 || dr === 0) throw new Error(`${label} is not balanced`);
      };
      if (p.je) validateJe(p.je, 'je');
      if (p.fxJe) validateJe(p.fxJe, 'fxJe');
      if (p.invoiceAllocation) {
        const a = p.invoiceAllocation;
        if (!UUID_RE.test(String(a.invoiceId || ''))) throw new Error('invoiceAllocation.invoiceId must be a uuid');
        if (!Number.isFinite(Number(a.amountApplied)) || !Number.isFinite(Number(a.invoiceBaseApplied))) {
          throw new Error('invoiceAllocation amounts must be finite numbers');
        }
      }

      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };

      const conflictClause = p.idempotencyKey
        ? ' ON CONFLICT (company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id'
        : '';
      const ins = await run(
        `INSERT INTO receipt_vouchers (id, company_id, voucher_number, date, customer_id, invoice_id, amount, amount_applied, currency_code, exchange_rate, base_currency_amount, base_currency_applied, payment_method, cash_box_id, check_number, check_date, notes, status, created_by, updated_by, reference, idempotency_key, party_type, party_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24::uuid)${conflictClause}`,
        [String(p.id), companyId, p.voucherNumber, p.date, String(p.customerId), p.invoiceId || null,
          Number(p.amount), Number(p.amountApplied), p.currencyCode || null, Number(p.exchangeRate),
          Number(p.baseCurrencyAmount), Number(p.baseCurrencyApplied), p.paymentMethod || null,
          p.cashBoxId || null, p.checkNumber || null, p.checkDate || null, p.notes ?? null, p.status,
          session.user.id, session.user.id, p.reference || null, p.idempotencyKey || null,
          ...partyPairOf({ partyType: p.partyType || 'customer', partyId: p.partyId || p.customerId })],
      );
      if (p.idempotencyKey && (!ins.rows || ins.rows.length === 0)) {
        const ex = await run(
          `SELECT id FROM receipt_vouchers WHERE idempotency_key = $1::varchar AND company_id = $2::uuid`,
          [String(p.idempotencyKey), companyId],
        );
        if (!ex.rows?.[0]) throw new Error('تعارض idempotency دون صف موجود — أعد المحاولة');
        await client.query('COMMIT');
        began = false;
        return { success: true, rows: [{ id: ex.rows[0].id, conflicted: 1 }], rowCount: 1 };
      }

      const insertJe = async (spec) => {
        const rows = spec.entries.map((_, idx) => {
          const base = 9 + idx * 6;
          return `((SELECT id FROM new_tx), $${base}::uuid, $${base + 1}::numeric, $${base + 2}::numeric, $${base + 3}, $6::uuid, $${base + 4}, $${base + 5}::uuid)`;
        }).join(', ');
        await run(
          `WITH new_tx AS (
             INSERT INTO transactions (company_id, date, reference, description, total_amount, status, source_type, source_id)
             VALUES ($1::uuid, $2::timestamptz, $3, $4, $5::numeric, 'posted', $7, $8::uuid)
             RETURNING id
           )
           INSERT INTO journal_entries (transaction_id, account_id, debit, credit, memo, company_id, party_type, party_id)
           VALUES ${rows}`,
          [companyId, String(spec.date), spec.reference ?? null, spec.description ?? null,
            Number(spec.totalAmount) || 0, companyId, spec.sourceType ?? null, spec.sourceId ?? null,
            ...spec.entries.flatMap((e) => [String(e.accountId), Number(e.debit) || 0, Number(e.credit) || 0, e.memo ?? null, ...partyPairOf(e)])],
        );
      };

      if (p.je) {
        await insertJe(p.je);
        await run(
          `UPDATE customers SET balance = COALESCE(balance,0) - $1::numeric, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`,
          [Number(p.amount), String(p.customerId), companyId],
        );
      }
      if (p.invoiceAllocation) {
        await run(
          `UPDATE sales_invoices AS i
              SET paid_amount = COALESCE(i.paid_amount, 0) + $1,
                  base_currency_paid = COALESCE(i.base_currency_paid, 0) + $2,
                  status = CASE
                    WHEN COALESCE(i.paid_amount, 0) + $1 >= i.total_amount AND i.status NOT IN ('cancelled', 'paid') THEN 'paid'
                    WHEN COALESCE(i.paid_amount, 0) + $1 > 0 AND i.status NOT IN ('cancelled', 'paid') THEN 'partially_paid'
                    ELSE i.status END,
                  updated_at = NOW()
              WHERE i.id = $3::uuid AND i.company_id = $4::uuid`,
          [Number(p.invoiceAllocation.amountApplied), Number(p.invoiceAllocation.invoiceBaseApplied), String(p.invoiceAllocation.invoiceId), companyId],
        );
      }
      if (p.fxJe) await insertJe(p.fxJe);

      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(p.id) }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // Phase-68: accounting.createPaymentVoucher — mirror of
  // createReceiptVoucher (Phase-67): one main-process transaction for
  // voucher INSERT (idempotency arbitration), JE(s) from structured
  // specs, supplier balance (only when a supplier is linked and the
  // amount is non-zero, matching the renderer) and purchase-invoice
  // allocation. Session-only authorization; audit stamps from session.
  ipcMain.handle('db:rpc:accounting.createPaymentVoucher', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    const p = payload?.voucher && typeof payload.voucher === 'object' ? payload.voucher : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      const dayRe = /^\d{4}-\d{2}-\d{2}$/;
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('voucher id must be a uuid');
      if (p.supplierId && !UUID_RE.test(String(p.supplierId))) throw new Error('supplierId must be a uuid');
      if (p.expenseAccountId && !UUID_RE.test(String(p.expenseAccountId))) throw new Error('expenseAccountId must be a uuid');
      if (p.invoiceId && !UUID_RE.test(String(p.invoiceId))) throw new Error('invoiceId must be a uuid');
      if (p.cashBoxId && !UUID_RE.test(String(p.cashBoxId))) throw new Error('cashBoxId must be a uuid');
      if (p.status !== 'draft' && p.status !== 'posted') throw new Error('Invalid voucher status');
      if (!p.voucherNumber || typeof p.voucherNumber !== 'string') throw new Error('voucherNumber required');
      if (!dayRe.test(String(p.date || ''))) throw new Error('date must be YYYY-MM-DD');
      for (const f of ['amount', 'amountApplied', 'exchangeRate', 'baseCurrencyAmount', 'baseCurrencyApplied']) {
        if (!Number.isFinite(Number(p[f]))) throw new Error(`${f} must be a finite number`);
      }
      const validateJe = (spec, label) => {
        if (!spec || typeof spec !== 'object') throw new Error(`${label} must be an object`);
        if (!dayRe.test(String(spec.date || ''))) throw new Error(`${label}.date must be YYYY-MM-DD`);
        if (!Number.isFinite(Number(spec.totalAmount))) throw new Error(`${label}.totalAmount must be a finite number`);
        const entries = Array.isArray(spec.entries) ? spec.entries : [];
        if (entries.length === 0 || entries.length > 1000) throw new Error(`${label} entries out of range`);
        let dr = 0;
        let cr = 0;
        for (const e of entries) {
          if (!UUID_RE.test(String(e?.accountId || ''))) throw new Error(`${label} entry accountId must be a uuid`);
          const d = Number(e.debit);
          const c = Number(e.credit);
          if (!Number.isFinite(d) || !Number.isFinite(c) || d < 0 || c < 0) throw new Error(`${label} entry amounts must be non-negative finite numbers`);
          dr += d;
          cr += c;
        }
        if (Math.abs(dr - cr) > 0.01 || dr === 0) throw new Error(`${label} is not balanced`);
      };
      if (p.je) validateJe(p.je, 'je');
      if (p.fxJe) validateJe(p.fxJe, 'fxJe');
      if (p.invoiceAllocation) {
        const a = p.invoiceAllocation;
        if (!UUID_RE.test(String(a.invoiceId || ''))) throw new Error('invoiceAllocation.invoiceId must be a uuid');
        if (!Number.isFinite(Number(a.amountApplied)) || !Number.isFinite(Number(a.invoiceBaseApplied))) {
          throw new Error('invoiceAllocation amounts must be finite numbers');
        }
      }

      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };

      const conflictClause = p.idempotencyKey
        ? ' ON CONFLICT (company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id'
        : '';
      const ins = await run(
        `INSERT INTO payment_vouchers (id, company_id, voucher_number, date, supplier_id, invoice_id, expense_account_id, amount, amount_applied, currency_code, exchange_rate, base_currency_amount, base_currency_applied, payment_method, cash_box_id, check_number, check_date, notes, status, created_by, updated_by, reference, idempotency_key, party_type, party_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25::uuid)${conflictClause}`,
        [String(p.id), companyId, p.voucherNumber, p.date, p.supplierId ? String(p.supplierId) : null,
          p.invoiceId || null, p.expenseAccountId ? String(p.expenseAccountId) : null,
          Number(p.amount), Number(p.amountApplied), p.currencyCode || null, Number(p.exchangeRate),
          Number(p.baseCurrencyAmount), Number(p.baseCurrencyApplied), p.paymentMethod || null,
          p.cashBoxId || null, p.checkNumber || null, p.checkDate || null, p.notes ?? null, p.status,
          session.user.id, session.user.id, p.reference || null, p.idempotencyKey || null,
          ...partyPairOf(p)],
      );
      if (p.idempotencyKey && (!ins.rows || ins.rows.length === 0)) {
        const ex = await run(
          `SELECT id FROM payment_vouchers WHERE idempotency_key = $1::varchar AND company_id = $2::uuid`,
          [String(p.idempotencyKey), companyId],
        );
        if (!ex.rows?.[0]) throw new Error('تعارض idempotency دون صف موجود — أعد المحاولة');
        await client.query('COMMIT');
        began = false;
        return { success: true, rows: [{ id: ex.rows[0].id, conflicted: 1 }], rowCount: 1 };
      }

      const insertJe = async (spec) => {
        const rows = spec.entries.map((_, idx) => {
          const base = 9 + idx * 6;
          return `((SELECT id FROM new_tx), $${base}::uuid, $${base + 1}::numeric, $${base + 2}::numeric, $${base + 3}, $6::uuid, $${base + 4}, $${base + 5}::uuid)`;
        }).join(', ');
        await run(
          `WITH new_tx AS (
             INSERT INTO transactions (company_id, date, reference, description, total_amount, status, source_type, source_id)
             VALUES ($1::uuid, $2::timestamptz, $3, $4, $5::numeric, 'posted', $7, $8::uuid)
             RETURNING id
           )
           INSERT INTO journal_entries (transaction_id, account_id, debit, credit, memo, company_id, party_type, party_id)
           VALUES ${rows}`,
          [companyId, String(spec.date), spec.reference ?? null, spec.description ?? null,
            Number(spec.totalAmount) || 0, companyId, spec.sourceType ?? null, spec.sourceId ?? null,
            ...spec.entries.flatMap((e) => [String(e.accountId), Number(e.debit) || 0, Number(e.credit) || 0, e.memo ?? null, ...partyPairOf(e)])],
        );
      };

      if (p.je) {
        await insertJe(p.je);
        if (p.supplierId && Number(p.amount) !== 0) {
          await run(
            `UPDATE suppliers SET balance = COALESCE(balance,0) - $1::numeric, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3::uuid`,
            [Number(p.amount), String(p.supplierId), companyId],
          );
        }
      }
      if (p.invoiceAllocation) {
        await run(
          `UPDATE purchase_invoices AS i
              SET paid_amount = COALESCE(i.paid_amount, 0) + $1,
                  base_currency_paid = COALESCE(i.base_currency_paid, 0) + $2,
                  status = CASE
                    WHEN COALESCE(i.paid_amount, 0) + $1 >= i.total_amount AND i.status NOT IN ('cancelled', 'paid') THEN 'paid'
                    WHEN COALESCE(i.paid_amount, 0) + $1 > 0 AND i.status NOT IN ('cancelled', 'paid') THEN 'partially_paid'
                    ELSE i.status END,
                  updated_at = NOW()
              WHERE i.id = $3::uuid AND i.company_id = $4::uuid`,
          [Number(p.invoiceAllocation.amountApplied), Number(p.invoiceAllocation.invoiceBaseApplied), String(p.invoiceAllocation.invoiceId), companyId],
        );
      }
      if (p.fxJe) await insertJe(p.fxJe);

      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(p.id) }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  ipcMain.handle('db:rpc:accounting.postTransaction', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'accounting.post')) return { success: false, error: 'Permission denied' };
    const id = String(payload?.id || '');
    if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(id)) {
      return { success: false, error: 'Invalid transaction id' };
    }

    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      began = true;

      const selectSql = `SELECT t.status, t.date,
          COALESCE((SELECT SUM(je.debit) FROM journal_entries je WHERE je.transaction_id = t.id AND je.company_id = $2::uuid), 0) AS dr,
          COALESCE((SELECT SUM(je.credit) FROM journal_entries je WHERE je.transaction_id = t.id AND je.company_id = $2::uuid), 0) AS cr,
          (SELECT COUNT(*)::int FROM journal_entries je WHERE je.transaction_id = t.id AND je.company_id = $2::uuid) AS n
        FROM transactions t
       WHERE t.id = $1::uuid AND t.company_id = $2::uuid
       FOR UPDATE`;
      if (!isSqlAllowed(selectSql)) throw new Error('SQL operation not permitted');
      assertSqlAuthorized(session, selectSql, [id, companyId], { rawSql: true });
      const current = await execQuery(client, selectSql, [id, companyId]);
      const row = current.rows?.[0];
      if (!row) throw new Error('Transaction not found');
      if (String(row.status) !== 'draft') {
        throw new Error('Transaction is not in draft status (already posted or cancelled)');
      }

      await assertPostingPeriodsOpenOnClient(client, session, row.date);

      const debit = Number(row.dr) || 0;
      const credit = Number(row.cr) || 0;
      if (Number(row.n) === 0 || Math.abs(debit - credit) > 0.01 || debit === 0) {
        throw new Error(`Cannot post unbalanced transaction: debit=${debit}, credit=${credit}`);
      }

      const flipSql = `UPDATE transactions
                         SET status = 'posted', updated_at = NOW(), updated_by = $1::uuid
                       WHERE id = $2::uuid AND company_id = $3::uuid AND status = 'draft'
                       RETURNING id`;
      if (!isSqlAllowed(flipSql)) throw new Error('SQL operation not permitted');
      assertSqlAuthorized(session, flipSql, [session.user.id, id, companyId], { rawSql: true });
      const flipped = await execQuery(client, flipSql, [session.user.id, id, companyId]);
      if (!flipped.rows?.length) {
        throw new Error('Transaction is not in draft status (already posted or cancelled)');
      }

      await client.query('COMMIT');
      began = false;
      return { success: true, rows: flipped.rows, rowCount: flipped.rowCount };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // ── inventory + contacts (Phase 4 slice 2) ─────────────────────────

  // inventory.getProducts — embeds category_ids via json_agg so the
  // renderer doesn't need a second round-trip.
  registerRpc('inventory.getProducts', {
    paramCount: 1,
    compose: (p, session) => ({
      sql: `SELECT p.*, COALESCE(
              (SELECT json_agg(ppc.category_id)
               FROM product_product_categories ppc
               WHERE ppc.product_id = p.id), '[]'::json
            ) AS category_ids
            FROM products p
            WHERE p.company_id = $1
            ORDER BY p.name_ar`,
      params: [session.user.companyId],
    }),
  });

  // inventory.createProduct — single INSERT, returns id. Multi-table
  // fan-out (product_product_categories rows) is handled by the caller
  // since it's truly dynamic and needs `ON CONFLICT DO NOTHING`.
  registerRpc('inventory.createProduct', {
    permission: 'inventory.create',
    paramCount: 19,
    validate: async (p, session) => {
      if (!p.code || !p.nameAr) throw new Error('code and nameAr required');
      if (p.categoryId !== undefined && p.categoryId !== null) {
        await assertCompanyReferences('product_categories', [p.categoryId], session.user.companyId, 'Category not found in company');
      }
      if (p.productTypeId !== undefined && p.productTypeId !== null) {
        await assertCompanyReferences('product_types', [p.productTypeId], session.user.companyId, 'Product type not found in company');
      }
    },
    compose: (p, session) => ({
      sql: `INSERT INTO products (company_id, code, name_ar, name_en, barcode, sku, unit, category_id, product_type_id, cost_price, sale_price, is_active, created_by, updated_by, image, min_stock, max_stock, reorder_point, standard_cost)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING id`,
      params: [
        session.user.companyId,
        String(p.code || ''),
        String(p.nameAr || ''),
        String(p.nameEn || ''),
        p.barcode ?? null,
        p.sku ?? null,
        p.unit ?? null,
        p.categoryId ?? null,
        p.productTypeId ?? null,
        Number(p.costPrice || 0),
        Number(p.salePrice || 0),
        p.isActive === false ? false : true,
        session.user.id,
        session.user.id,
        p.image ?? null,
        p.minStock ?? null,
        p.maxStock ?? null,
        p.reorderPoint ?? null,
        p.standardCost ?? null,
      ],
    }),
  });

  // inventory.createProductCategories — fan-out handler for the m2m
  // join rows after `inventory.createProduct` returns an id.
  ipcMain.handle('db:rpc:inventory.createProductCategories', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasAnyPermission(session, ['inventory.create', 'inventory.edit'])) return { success: false, error: 'Permission denied' };
    try {
      const productId = String(payload.productId || '');
      const categoryIds = Array.isArray(payload.categoryIds) ? payload.categoryIds.map(String) : [];
      if (!productId) return { success: false, error: 'productId required' };
      if (categoryIds.length === 0) return { success: true, rows: [], rowCount: 0 };
      const companyId = session.user.companyId;
      const productSql = `SELECT id FROM products WHERE id = $1::uuid AND company_id = $2::uuid`;
      assertSqlAuthorized(session, productSql, [productId, companyId]);
      const productResult = await execQuery(pool, productSql, [productId, companyId]);
      if (!productResult.rows?.length) return { success: false, error: 'Product not found in company' };
      const categorySql = `SELECT id FROM product_categories WHERE company_id = $1::uuid AND id = ANY($2::uuid[])`;
      assertSqlAuthorized(session, categorySql, [companyId, categoryIds]);
      const categoryResult = await execQuery(pool, categorySql, [companyId, categoryIds]);
      if ((categoryResult.rows || []).length !== new Set(categoryIds).size) return { success: false, error: 'Category not found in company' };
      const placeholders = categoryIds.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2})`).join(', ');
      const params = categoryIds.flatMap((cid) => [productId, cid]);
      const sql = `INSERT INTO product_product_categories (product_id, category_id) VALUES ${placeholders} ON CONFLICT DO NOTHING`;
      if (!isSqlAllowed(sql)) return { success: false, error: 'SQL operation not permitted' };
      assertSqlAuthorized(session, sql, params);
      const result = await execQuery(pool, sql, params);
      return { success: true, rows: result.rows, rowCount: result.rowCount };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // ── inventory product_units (multi-unit, migration 0021) ──────────
  // Session-derived company scoping: the renderer never sends company_id.

  // inventory.getProductUnits — units of one product with catalog names.
  registerRpc('inventory.getProductUnits', {
    paramCount: 2,
    validate: (p) => { if (!p.productId) throw new Error('productId required'); },
    compose: (p, session) => ({
      sql: `SELECT pu.*, u.name_ar AS unit_name, u.name_en AS unit_name_en, u.code AS unit_code
              FROM product_units pu JOIN units u ON u.id = pu.unit_id
             WHERE pu.product_id = $1::uuid AND pu.company_id = $2::uuid
             ORDER BY pu.is_base DESC, pu.factor`,
      params: [String(p.productId), session.user.companyId],
    }),
  });

  // inventory.ensureBaseProductUnit — idempotent base-row backfill.
  registerRpc('inventory.ensureBaseProductUnit', {
    paramCount: 2,
    validate: (p) => { if (!p.productId) throw new Error('productId required'); },
    compose: (p, session) => ({
      sql: `INSERT INTO product_units (company_id, product_id, unit_id, factor, sale_price, purchase_price, is_base, is_default_sale, is_default_purchase)
            SELECT p.company_id, p.id, u.id, 1, COALESCE(p.sale_price, 0), COALESCE(p.cost_price, 0), true, true, true
              FROM products p
              JOIN units u ON u.company_id = p.company_id AND (u.name_ar = p.unit OR u.code = p.unit OR u.name_en = p.unit)
             WHERE p.id = $1::uuid AND p.company_id = $2::uuid
               AND NOT EXISTS (SELECT 1 FROM product_units pu WHERE pu.product_id = p.id)
            RETURNING id`,
      params: [String(p.productId), session.user.companyId],
    }),
  });

  // inventory.createProductUnit — transaction: clear-then-set. The partial
  // unique indexes (one base / default-sale / default-purchase per
  // product) would otherwise raise uq_product_units_* on flag handover.
  // NOTE: a single-statement CTE is NOT safe here — PG runs WITH
  // sub-statements interleaved with the outer query, so the INSERT's
  // uniqueness check can fire before the pre-clear lands (reproduced live:
  // "duplicate key violates uq_product_units_default_sale"). Sequential
  // statements inside one transaction order it correctly.
  ipcMain.handle('db:rpc:inventory.createProductUnit', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'inventory.create')) return { success: false, error: 'Permission denied' };
    const p = payload;
    if (!p.productId) return { success: false, error: 'productId required' };
    if (!p.unitId) return { success: false, error: 'unitId required' };
    if (!Number.isFinite(Number(p.factor)) || !(Number(p.factor) > 0)) return { success: false, error: 'factor must be positive' };
    const companyId = session.user.companyId;
    const productId = String(p.productId);
    const unitId = String(p.unitId);
    try {
      const scopeSql = `SELECT p.id, u.id
                          FROM products p
                          JOIN units u ON u.id = $2::uuid AND u.company_id = $3::uuid
                         WHERE p.id = $1::uuid AND p.company_id = $3::uuid`;
      assertSqlAuthorized(session, scopeSql, [productId, unitId, companyId]);
      const scope = await execQuery(pool, scopeSql, [productId, unitId, companyId]);
      if (!scope.rows?.length) return { success: false, error: 'Product or unit not found in company' };
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const flags = [
          ['isBase', 'is_base'],
          ['isDefaultSale', 'is_default_sale'],
          ['isDefaultPurchase', 'is_default_purchase'],
        ];
        for (const [key, column] of flags) {
          if (p[key] !== true) continue;
          const clearSql = `UPDATE product_units SET ${column} = false WHERE product_id = $1::uuid AND company_id = $2::uuid`;
          assertSqlAuthorized(session, clearSql, [productId, companyId]);
          await execQuery(client, clearSql, [productId, companyId]);
        }
        const insSql = `INSERT INTO product_units (company_id, product_id, unit_id, factor, sale_price, purchase_price, barcode, is_base, is_default_sale, is_default_purchase)
          VALUES ($1::uuid, $2::uuid, $3::uuid, $4::numeric, $5::numeric, $6::numeric, $7, $8, $9, $10) RETURNING id`;
        const insParams = [companyId, productId, unitId, Number(p.factor), Number(p.salePrice) || 0, Number(p.purchasePrice) || 0, p.barcode ?? null, p.isBase === true, p.isDefaultSale === true, p.isDefaultPurchase === true];
        assertSqlAuthorized(session, insSql, insParams);
        const ins = await execQuery(client, insSql, insParams);
        await client.query('COMMIT');
        return { success: true, rows: ins.rows, rowCount: ins.rowCount };
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (rbErr) { void rbErr; }
        return { success: false, error: e.message || String(e) };
      } finally {
        client.release();
      }
    } catch (e) {
      return { success: false, error: e.message || String(e) };
    }
  });

  // inventory.updateProductUnit — transaction: clear-then-set (same CTE
  // interleaving hazard as create; see note above).
  ipcMain.handle('db:rpc:inventory.updateProductUnit', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'inventory.edit')) return { success: false, error: 'Permission denied' };
    const d = payload.data || {};
    if (!d.id) return { success: false, error: 'id required' };
    if (d.factor !== undefined && (!Number.isFinite(Number(d.factor)) || !(Number(d.factor) > 0))) return { success: false, error: 'factor must be positive' };
    const companyId = session.user.companyId;
    const unitId = String(d.id);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const targetSql = `SELECT id, product_id, unit_id FROM product_units WHERE id = $1::uuid AND company_id = $2::uuid FOR UPDATE`;
      assertSqlAuthorized(session, targetSql, [unitId, companyId]);
      const target = await execQuery(client, targetSql, [unitId, companyId]);
      if (!target.rows?.length) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Product unit not found in company' };
      }
      if (d.unitId !== undefined) {
        const unitSql = `SELECT id FROM units WHERE id = $1::uuid AND company_id = $2::uuid`;
        assertSqlAuthorized(session, unitSql, [String(d.unitId), companyId]);
        const unit = await execQuery(client, unitSql, [String(d.unitId), companyId]);
        if (!unit.rows?.length) {
          await client.query('ROLLBACK');
          return { success: false, error: 'Unit not found in company' };
        }
      }
      const scope = `product_id = (SELECT product_id FROM product_units WHERE id = $1::uuid AND company_id = $2::uuid) AND company_id = $2::uuid AND id <> $1::uuid`;
      const flags = [
        ['isBase', 'is_base'],
        ['isDefaultSale', 'is_default_sale'],
        ['isDefaultPurchase', 'is_default_purchase'],
      ];
      for (const [key, column] of flags) {
        if (d[key] !== true) continue;
        const clearSql = `UPDATE product_units SET ${column} = false WHERE ${scope}`;
        assertSqlAuthorized(session, clearSql, [unitId, companyId]);
        await execQuery(client, clearSql, [unitId, companyId]);
      }
      const fields = [];
      const values = [];
      let idx = 1;
      if (d.unitId !== undefined) { fields.push(`unit_id = $${idx++}::uuid`); values.push(String(d.unitId)); }
      if (d.factor !== undefined) { fields.push(`factor = $${idx++}::numeric`); values.push(Number(d.factor)); }
      if (d.salePrice !== undefined) { fields.push(`sale_price = $${idx++}::numeric`); values.push(Number(d.salePrice) || 0); }
      if (d.purchasePrice !== undefined) { fields.push(`purchase_price = $${idx++}::numeric`); values.push(Number(d.purchasePrice) || 0); }
      if (d.barcode !== undefined) { fields.push(`barcode = $${idx++}`); values.push(d.barcode || null); }
      if (d.isBase !== undefined) { fields.push(`is_base = $${idx++}`); values.push(d.isBase === true); }
      if (d.isDefaultSale !== undefined) { fields.push(`is_default_sale = $${idx++}`); values.push(d.isDefaultSale === true); }
      if (d.isDefaultPurchase !== undefined) { fields.push(`is_default_purchase = $${idx++}`); values.push(d.isDefaultPurchase === true); }
      fields.push('updated_at = NOW()');
      values.push(unitId, companyId);
      const updateSql = `UPDATE product_units SET ${fields.join(', ')} WHERE id = $${idx++}::uuid AND company_id = $${idx}::uuid`;
      assertSqlAuthorized(session, updateSql, values);
      await execQuery(client, updateSql, values);
      await client.query('COMMIT');
      return { success: true };
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (rbErr) { void rbErr; }
      return { success: false, error: e.message || String(e) };
    } finally {
      client.release();
    }
  });

  // inventory.deleteProductUnit — guarded: never delete the last unit row.
  registerRpc('inventory.deleteProductUnit', {
    permission: 'inventory.delete',
    paramCount: 2,
    validate: (p) => { if (!p.id) throw new Error('id required'); },
    compose: (p, session) => ({
      sql: `WITH target AS (SELECT product_id FROM product_units WHERE id = $1::uuid AND company_id = $2::uuid),
            cnt AS (SELECT COUNT(*)::int AS n FROM product_units pu JOIN target t ON t.product_id = pu.product_id WHERE pu.company_id = $2::uuid),
            del AS (DELETE FROM product_units WHERE id = $1::uuid AND company_id = $2::uuid AND (SELECT n FROM cnt) > 1 RETURNING id)
            SELECT (SELECT n FROM cnt) AS remaining, (SELECT id::text FROM del) AS deleted`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // contacts.getCustomers
  registerRpc('contacts.getCustomers', {
    paramCount: 1,
    compose: (p, session) => ({
      sql: `SELECT id, company_id, 'customer' AS type, name, phone, email, address,
            tax_number, balance, is_active, created_at, updated_at
            FROM customers WHERE company_id = $1 ORDER BY name`,
            params: [session.user.companyId],
    }),
  });

  // contacts.getSuppliers
  registerRpc('contacts.getSuppliers', {
    paramCount: 1,
    compose: (p, session) => ({
      sql: `SELECT id, company_id, 'supplier' AS type, name, phone, email, address,
            tax_number, balance, is_active, created_at, updated_at
            FROM suppliers WHERE company_id = $1 ORDER BY name`,
      params: [session.user.companyId],
    }),
  });

  // contacts.createCustomer
  registerRpc('contacts.createCustomer', {
    paramCount: 8,
    validate: (p) => {
      if (!p.name) throw new Error('name required');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO customers (company_id, code, name, phone, email, address, tax_number, balance)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      params: [
        session.user.companyId,
        p.code ?? null,
        String(p.name || ''),
        p.phone ?? null,
        p.email ?? null,
        p.address ?? null,
        p.taxNumber ?? null,
        Number(p.balance || 0),
      ],
    }),
  });

  // contacts.createSupplier
  registerRpc('contacts.createSupplier', {
    paramCount: 8,
    validate: (p, session) => {
      if (!p.name) throw new Error('name required');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO suppliers (company_id, code, name, phone, email, address, tax_number, balance)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      params: [
        session.user.companyId,
        p.code ?? null,
        String(p.name || ''),
        p.phone ?? null,
        p.email ?? null,
        p.address ?? null,
        p.taxNumber ?? null,
        Number(p.balance || 0),
      ],
    }),
  });

  // ── core company (Phase 4 slice 3) ─────────────────────────────────
  // Both handlers derive the company id from the authenticated session,
  // not from the renderer payload — closing the cross-tenant read/update
  // gap of the legacy `SELECT * FROM companies LIMIT 1` / `WHERE id = $1`
  // statements. The renderer can never reference another company's row.

  // audit.log — the audit trail write, with the company id from the session.
  //
  // This one was a cross-tenant hole: the renderer inserted with a company id
  // from its own payload, and 71 call sites across 30 files supply it. An audit
  // entry is a claim about who did what in which company, so filing one against
  // another company is exactly the kind of record that must not be forgeable.
  // No company id in the payload — the session decides, and the user id comes
  // from it too rather than from the caller.
  registerRpc('audit.log', {
    paramCount: 10,
    compose: (p, session) => ({
      sql: `INSERT INTO audit_logs (id, user_id, action, table_name, record_id, old_values, new_values, ip_address, company_id, session_id, created_at)
            VALUES ($1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, $6::jsonb, $7::jsonb, $8::varchar, $9::uuid, $10::uuid, NOW())`,
      params: [
        crypto.randomUUID(),
        session.user.id,
        String(p.action || ''),
        String(p.tableName || ''),
        String(p.recordId || ''),
        p.oldValues ? JSON.stringify(p.oldValues) : null,
        p.newValues ? JSON.stringify(p.newValues) : null,
        p.ipAddress || null,
        session.user.companyId,
        session.token,
      ],
    }),
    validate: (p) => {
      if (!/^[a-z_]+$/.test(String(p.action || ''))) throw new Error('action must be a known audit action');
      if (!p.tableName || !p.recordId) throw new Error('tableName and recordId are required');
      for (const f of ['oldValues', 'newValues']) {
        const v = p[f];
        if (v !== undefined && v !== null && (typeof v !== 'object' || Array.isArray(v))) {
          throw new Error(`${f} must be an object`);
        }
      }
    },
  });

  // audit.list — the read side, same session-derived scope. Reading the trail
  // is an accounting-view affair; the table rule is the authority, so no
  // explicit permission is named here.
  registerRpc('audit.list', {
    // dynamic: the filter count varies, so the parameter count is not fixed
    paramCount: null,
    compose: (p, session) => {
      const conditions = ['company_id = $1::uuid'];
      const params = [session.user.companyId];
      const add = (clause, value) => {
        params.push(value);
        conditions.push(clause.replace('$N', '$' + params.length));
      };
      if (p.userId) add('user_id = $N::uuid', String(p.userId));
      if (p.tableName) add('table_name = $N::varchar', String(p.tableName));
      if (p.action) add('action = $N::varchar', String(p.action));
      if (p.fromDate) add('created_at >= $N::timestamptz', String(p.fromDate));
      if (p.toDate) add('created_at <= $N::timestamptz', String(p.toDate));
      return {
        sql: `SELECT * FROM audit_logs WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT 1000`,
        params,
      };
    },
    validate: (p) => {
      for (const f of ['fromDate', 'toDate']) {
        if (p[f] && !/^\d{4}-\d{2}-\d{2}/.test(String(p[f]))) throw new Error(`${f} must be YYYY-MM-DD`);
      }
    },
  });

  // core.deleteSetting — the DELETE half of setSetting, for keys that are
  // cleared rather than set to an empty value. Same session-derived scoping.
  registerRpc('core.deleteSetting', {
    permission: 'settings.edit',
    paramCount: 2,
    validate: (p) => {
      if (!p.key) throw new Error('key required');
    },
    compose: (p, session) => ({
      sql: `DELETE FROM settings WHERE company_id = $1::uuid AND key = $2`,
      params: [session.user.companyId, String(p.key)],
    }),
  });

  // ── Document sequences (Phase 0 tranche 5) ──────────────────────────────────
  // The numbering path is the most load-bearing raw SQL left in the app: every
  // invoice, voucher, receipt and product code passes through
  // getNextDocumentNumber, and it interpolates a table name chosen from a map.
  // Those two maps move here so the renderer never contributes an identifier to
  // a statement at all - a map lookup cannot be injected, but a payload string
  // in an interpolated position can.
  const DOC_TYPE_TO_TABLE = {
    sales_invoice: 'sales_invoices',
    sales_return: 'sales_returns',
    quotation: 'quotations',
    pos_receipt: 'sales_invoices',
    purchase_order: 'purchase_orders',
    purchase_invoice: 'purchase_invoices',
    purchase_return: 'purchase_returns',
    journal_voucher: 'transactions',
    receipt_voucher: 'receipt_vouchers',
    payment_voucher: 'payment_vouchers',
    fixed_asset: 'fixed_assets',
    work_order: 'work_orders',
    payroll_run: 'payroll_runs',
    product: 'products',
    stock_adjustment: 'stock_adjustments',
    inventory_transfer: 'warehouse_transfers',
    customer: 'customers',
    supplier: 'suppliers',
    employee: 'employees',
  };
  const DOC_TYPE_TO_NUMBER_COLUMN = {
    sales_invoice: 'invoice_number',
    sales_return: 'return_number',
    quotation: 'quotation_number',
    pos_receipt: 'invoice_number',
    purchase_order: 'order_number',
    purchase_invoice: 'invoice_number',
    purchase_return: 'return_number',
    journal_voucher: 'reference',
    receipt_voucher: 'voucher_number',
    payment_voucher: 'voucher_number',
    fixed_asset: 'code',
    work_order: 'order_number',
    payroll_run: 'run_number',
    product: 'code',
    stock_adjustment: 'adjustment_number',
    inventory_transfer: 'transfer_number',
    customer: 'code',
    supplier: 'code',
    employee: 'employee_number',
  };
  const KNOWN_DOC_TYPES = new Set(Object.keys(DOC_TYPE_TO_TABLE));

  registerRpc('core.getDocumentSequences', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT * FROM document_sequences WHERE company_id = $1::uuid ORDER BY document_type`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('core.updateDocumentSequence', {
    permission: 'settings.edit',
    paramCount: 12,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      // 0017 OCC: version bump + optional expectedVersion predicate in the
      // same statement; RETURNING id lets the renderer tell a conflict
      // (0 rows) from a landed save instead of trusting `success` alone.
      sql: `UPDATE document_sequences
              SET prefix = $1, suffix = $2, starting_number = $3, current_number = $4,
                  increment_step = $5, padding_length = $6, year_reset = $7, is_active = $8,
                  updated_by = $9::uuid, updated_at = NOW(), version = version + 1
            WHERE id = $10::uuid AND company_id = $11::uuid AND ($12::int IS NULL OR version = $12::int)
            RETURNING id`,
      params: [
        p.prefix ?? null,
        p.suffix ?? null,
        p.startingNumber ?? null,
        p.currentNumber ?? null,
        p.incrementStep ?? null,
        p.paddingLength ?? null,
        p.yearReset ?? null,
        p.isActive ?? null,
        session.user.id,
        String(p.id),
        session.user.companyId,
        p.expectedVersion !== undefined && p.expectedVersion !== null ? Number(p.expectedVersion) : null,
      ],
    }),
  });

  // peek — read-only, no increment. Used by the UI to preview a number.
  registerRpc('core.peekNextDocumentNumber', {
    paramCount: 2,
    validate: (p) => {
      if (!KNOWN_DOC_TYPES.has(String(p.documentType || ''))) throw new Error('unknown documentType');
    },
    compose: (p, session) => ({
      sql: `SELECT * FROM document_sequences
             WHERE company_id = $1::uuid AND document_type = $2 AND is_active = true`,
      params: [session.user.companyId, String(p.documentType)],
    }),
  });

  // next — the atomic increment (Phase 3): the UNIQUE constraints from
  // 0005_document_number_uniques.sql now reject duplicates at the database
  // level, so the old "available" pre-bump probe and the stale candidate that
  // came with it are gone. The caller derives the display number from the
  // bumped sequence row.
  registerRpc('core.getNextDocumentNumber', {
    paramCount: 3,
    validate: (p) => {
      if (!KNOWN_DOC_TYPES.has(String(p.documentType || ''))) throw new Error('unknown documentType');
    },
    compose: (p, session) => ({
      sql: `WITH bumped AS (
              UPDATE document_sequences
                 SET current_number = CASE WHEN year_reset AND COALESCE(period_year, EXTRACT(YEAR FROM NOW())::int) <> EXTRACT(YEAR FROM NOW())::int THEN starting_number ELSE current_number + increment_step END, period_year = EXTRACT(YEAR FROM NOW())::int, updated_by = $3::uuid, updated_at = NOW()
               WHERE company_id = $1::uuid AND document_type = $2 AND is_active = true
              RETURNING *
            )
            SELECT row_to_json(bumped) AS sequence FROM bumped`,
      params: [session.user.companyId, String(p.documentType), session.user.id],
    }),
  });

  // ── Reference data reads (Phase 0 tranche 7a) ──────────────────────────────
  // No `permission` here on purpose. The raw path this replaces ran through
  // `assertSqlAuthorized` too, so the SQL_MODULE_TABLE_RULES already decided
  // access: units/cash_boxes/default_accounts are readAny, product_types needs
  // inventory.*, cost_centers needs accounting.*, payroll_components needs
  // hr.*. Adding an explicit permission would not restore the old behaviour, it
  // would change it. Authorization is identical before and after this move.
  //
  // Registered one by one, never in a loop over a table of names: the CI gate

  // that checks preload wiring for every channel discovers them by matching the
  // call plus a quoted literal, so a loop would keep this file DRY while
  // erasing the names from the source and silently switching that check off.
  // Verbose source, verified wiring.
  registerRpc('core.getProductTypes', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM product_types WHERE company_id = $1::uuid ORDER BY name_ar',
      params: [session.user.companyId],
    }),
  });

  registerRpc('core.getUnits', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM units WHERE company_id = $1::uuid AND is_active = true ORDER BY name_ar',
      params: [session.user.companyId],
    }),
  });

  registerRpc('core.getCashBoxes', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM cash_boxes WHERE company_id = $1::uuid AND is_active = true ORDER BY name',
      params: [session.user.companyId],
    }),
  });

  registerRpc('core.getCostCenters', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM cost_centers WHERE company_id = $1::uuid AND is_active = true ORDER BY name_ar',
      params: [session.user.companyId],
    }),
  });

  registerRpc('core.getPayrollComponents', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM payroll_components WHERE company_id = $1::uuid AND is_active = true ORDER BY type, name_ar',
      params: [session.user.companyId],
    }),
  });

  registerRpc('core.getDefaultAccounts', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM default_accounts WHERE company_id = $1::uuid ORDER BY function_key',
      params: [session.user.companyId],
    }),
  });

  // ── Reference data writes (Phase 0 tranche 7b) ─────────────────────────────
  // Same reasoning as the reads: no explicit `permission`, because the raw
  // statements they replace already passed through assertSqlAuthorized and its
  // per-table write permissions. company_id and the audit user come from the
  // session, so a payload cannot name a tenant - registerRpc additionally
  // refuses a companyId that disagrees with the session.
  registerRpc('core.createProductType', {
    paramCount: 17,
    compose: (p, session) => ({
      sql: `INSERT INTO product_types (company_id, name_ar, name_en, code, usage, appears_in_sales, appears_in_purchases, appears_in_inventory, appears_in_manufacturing, has_stock_tracking, has_bom, default_sales_account_id, default_cogs_account_id, default_inventory_account_id, is_active, created_by, updated_by)
            VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::uuid,$17::uuid) RETURNING id`,
      params: [
        session.user.companyId,
        p.nameAr ?? null, p.nameEn ?? null, p.code ?? null, p.usage || 'other',
        p.appearsInSales ?? null, p.appearsInPurchases ?? null, p.appearsInInventory ?? null,
        p.appearsInManufacturing ?? null, p.hasStockTracking ?? null, p.hasBOM ?? null,
        p.defaultSalesAccountId ?? null, p.defaultCOGSAccountId ?? null,
        p.defaultInventoryAccountId ?? null, p.isActive ?? null,
        session.user.id, session.user.id,
      ],
    }),
  });

  registerRpc('core.updateProductType', {
    paramCount: 17,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `UPDATE product_types SET name_ar = $1, name_en = $2, code = $3, usage = $4, appears_in_sales = $5, appears_in_purchases = $6, appears_in_inventory = $7, appears_in_manufacturing = $8, has_stock_tracking = $9, has_bom = $10, default_sales_account_id = $11, default_cogs_account_id = $12, default_inventory_account_id = $13, is_active = $14, updated_by = $15::uuid, updated_at = NOW()
            WHERE id = $16::uuid AND company_id = $17::uuid`,
      params: [
        p.nameAr ?? null, p.nameEn ?? null, p.code ?? null, p.usage || 'other',
        p.appearsInSales ?? null, p.appearsInPurchases ?? null, p.appearsInInventory ?? null,
        p.appearsInManufacturing ?? null, p.hasStockTracking ?? null, p.hasBOM ?? null,
        p.defaultSalesAccountId ?? null, p.defaultCOGSAccountId ?? null,
        p.defaultInventoryAccountId ?? null, p.isActive ?? null,
        session.user.id,
        String(p.id), session.user.companyId,
      ],
    }),
  });

  registerRpc('core.deleteProductType', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: 'DELETE FROM product_types WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('core.createUnit', {
    paramCount: 7,
    compose: (p, session) => ({
      sql: `INSERT INTO units (company_id, name_ar, name_en, code, conversion_factor, base_unit_id, is_active)
            VALUES ($1::uuid,$2,$3,$4,$5,$6,$7) RETURNING id`,
      params: [
        session.user.companyId,
        p.nameAr ?? null, p.nameEn ?? null, p.code ?? null,
        p.conversionFactor ?? null, p.baseUnitId ?? null, p.isActive ?? null,
      ],
    }),
  });

  registerRpc('core.updateUnit', {
    paramCount: 8,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `UPDATE units SET name_ar = $1, name_en = $2, code = $3, conversion_factor = $4, base_unit_id = $5, is_active = $6
            WHERE id = $7::uuid AND company_id = $8::uuid`,
      params: [
        p.nameAr ?? null, p.nameEn ?? null, p.code ?? null,
        p.conversionFactor ?? null, p.baseUnitId ?? null, p.isActive ?? null,
        String(p.id), session.user.companyId,
      ],
    }),
  });

  registerRpc('core.deleteUnit', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: 'DELETE FROM units WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('core.createCashBox', {
    paramCount: 10,
    compose: (p, session) => ({
      sql: `INSERT INTO cash_boxes (company_id, name, code, account_id, branch_id, responsible_user_id, is_active, current_balance, created_by, updated_by)
            VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9::uuid,$10::uuid) RETURNING id`,
      params: [
        session.user.companyId,
        p.name ?? null, p.code ?? null, p.accountId ?? null, p.branchId ?? null,
        p.responsibleUserId ?? null, p.isActive ?? null, p.currentBalance ?? null,
        session.user.id, session.user.id,
      ],
    }),
  });

  registerRpc('core.updateCashBox', {
    paramCount: 10,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `UPDATE cash_boxes SET name = $1, code = $2, account_id = $3, branch_id = $4, responsible_user_id = $5, is_active = $6, current_balance = $7, updated_by = $8::uuid, updated_at = NOW()
            WHERE id = $9::uuid AND company_id = $10::uuid`,
      params: [
        p.name ?? null, p.code ?? null, p.accountId ?? null, p.branchId ?? null,
        p.responsibleUserId ?? null, p.isActive ?? null, p.currentBalance ?? null,
        session.user.id,
        String(p.id), session.user.companyId,
      ],
    }),
  });

  registerRpc('core.deleteCashBox', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: 'DELETE FROM cash_boxes WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('core.createCostCenter', {
    paramCount: 8,
    compose: (p, session) => ({
      sql: `INSERT INTO cost_centers (company_id, name_ar, name_en, code, parent_id, type, budget_amount, is_active)
            VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      params: [
        session.user.companyId,
        p.nameAr ?? null, p.nameEn ?? null, p.code ?? null, p.parentId ?? null,
        p.type ?? null, p.budgetAmount ?? null, p.isActive ?? null,
      ],
    }),
  });

  registerRpc('core.updateCostCenter', {
    paramCount: 9,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `UPDATE cost_centers SET name_ar = $1, name_en = $2, code = $3, parent_id = $4, type = $5, budget_amount = $6, is_active = $7
            WHERE id = $8::uuid AND company_id = $9::uuid`,
      params: [
        p.nameAr ?? null, p.nameEn ?? null, p.code ?? null, p.parentId ?? null,
        p.type ?? null, p.budgetAmount ?? null, p.isActive ?? null,
        String(p.id), session.user.companyId,
      ],
    }),
  });

  registerRpc('core.deleteCostCenter', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: 'DELETE FROM cost_centers WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('core.createPayrollComponent', {
    paramCount: 14,
    compose: (p, session) => ({
      sql: `INSERT INTO payroll_components (company_id, name_ar, name_en, code, type, calculation_method, default_amount, affects_gross_salary, affects_tax, affects_social_insurance, default_account_id, is_active, created_by, updated_by)
            VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::uuid,$14::uuid) RETURNING id`,
      params: [
        session.user.companyId,
        p.nameAr ?? null, p.nameEn ?? null, p.code ?? null, p.type ?? null,
        p.calculationMethod ?? null, p.defaultAmount ?? null,
        p.affectsGrossSalary ?? null, p.affectsTax ?? null, p.affectsSocialInsurance ?? null,
        p.defaultAccountId ?? null, p.isActive ?? null,
        session.user.id, session.user.id,
      ],
    }),
  });

  registerRpc('core.updatePayrollComponent', {
    paramCount: 14,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `UPDATE payroll_components SET name_ar = $1, name_en = $2, code = $3, type = $4, calculation_method = $5, default_amount = $6, affects_gross_salary = $7, affects_tax = $8, affects_social_insurance = $9, default_account_id = $10, is_active = $11, updated_by = $12::uuid, updated_at = NOW()
            WHERE id = $13::uuid AND company_id = $14::uuid`,
      params: [
        p.nameAr ?? null, p.nameEn ?? null, p.code ?? null, p.type ?? null,
        p.calculationMethod ?? null, p.defaultAmount ?? null,
        p.affectsGrossSalary ?? null, p.affectsTax ?? null, p.affectsSocialInsurance ?? null,
        p.defaultAccountId ?? null, p.isActive ?? null,
        session.user.id,
        String(p.id), session.user.companyId,
      ],
    }),
  });

  // The original statement numbers its placeholders out of order - account_id
  // is $1 while id and company_id are $2/$3 and the audit user is $4. Kept
  // exactly, so the desktop and the browser bind the same values to the same
  // columns.
  registerRpc('core.updateDefaultAccount', {
    paramCount: 4,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `UPDATE default_accounts SET account_id = $1, updated_by = $4::uuid, updated_at = NOW()
            WHERE id = $2::uuid AND company_id = $3::uuid`,
      params: [p.accountId ?? null, String(p.id), session.user.companyId, session.user.id],
    }),
  });

  // ── Posting pre-flight reads (Phase 0 tranche 8a) ──────────────────────────
  // Read-only. The status check that gates every posting path is the one part
  // of postingService with no accounting effect, so it moves on its own; the
  // transactions stay put until the compensation gap below is settled.
  registerRpc('accounting.getSalesInvoiceForPosting', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `SELECT customer_id, total_amount, paid_amount, subtotal, vat_amount, invoice_number, date, status
              FROM sales_invoices WHERE id = $1::uuid AND company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('accounting.getSalesReturnForPosting', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `SELECT sr.customer_id, sr.total_amount, sr.return_number, sr.date, sr.status, c.name as customer_name
              FROM sales_returns sr LEFT JOIN customers c ON sr.customer_id = c.id
             WHERE sr.id = $1::uuid AND sr.company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('accounting.getPurchaseInvoiceForPosting', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `SELECT supplier_id, total_amount, paid_amount, subtotal, vat_amount, invoice_number, date, status
              FROM purchase_invoices WHERE id = $1::uuid AND company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('accounting.getPurchaseReturnForPosting', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `SELECT pr.supplier_id, pr.total_amount, pr.return_number, pr.date, pr.status, s.name as supplier_name
              FROM purchase_returns pr LEFT JOIN suppliers s ON pr.supplier_id = s.id
             WHERE pr.id = $1::uuid AND pr.company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // ── Accounting single-row read (Phase 0 tranche 8b) ────────────────────────
  // A faithful port of the renderer statement, which is a single unfiltered
  // SELECT - there is no room for the two to drift.
  //
  // Deliberately NOT wired, and this is the finding of the tranche rather than an
  // omission. Three accounting channels already exist yet their methods still
  // reach the adapter, and each is a partial port rather than a translation:
  //   - createAccount inserts 9 columns where the renderer writes 13 (no id,
  //     is_active, created_by or updated_by), so wiring it would drop the audit
  //     columns on the desktop
  //   - getAccounts builds the tree shape in main, which the renderer does not
  //   - getTransactions joins journal_entries and aggregates `entries` as JSON,
  //     where the renderer selects plain t.*
  // getTransactionById is excluded here for the same reason: its renderer body
  // runs TWO statements (the row, then its journal entries), so a single-query
  // channel would be a third shape rather than a translation. Existence of a
  // channel is not evidence of a completed migration.
  registerRpc('accounting.getAccountById', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: 'SELECT * FROM accounts WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // A transaction and its legs are two statements in the renderer, so this is
  // one CTE returning both, for the same reason a single-query channel would
  // have been a third shape rather than a translation. Only the SQL moves: the
  // mapping into `entries[].account` stays in the renderer, so the two paths
  // cannot disagree about the object the UI receives.
  registerRpc('accounting.getTransactionById', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `WITH tx AS (
              SELECT * FROM transactions WHERE id = $1::uuid AND company_id = $2::uuid
            ), legs AS (
              SELECT COALESCE(json_agg(row_to_json(l) ORDER BY l.id), '[]'::json) AS rows
              FROM (
                SELECT je.*, a.name_ar AS account_name, a.code AS account_code
                FROM journal_entries je
                LEFT JOIN accounts a ON je.account_id = a.id
                WHERE je.transaction_id = $1::uuid AND je.company_id = $2::uuid
              ) l
            )
            SELECT (SELECT row_to_json(tx) FROM tx) AS transaction,
                   (SELECT rows FROM legs) AS entries`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // Phase-58: account update/delete mutations. updateFixedAsset-style
  // dynamic SET over an allow-list (balance is never writable here);
  // delete folds the children/JE guards into one statement so the
  // renderer branches on returned counts instead of pre-querying.
  registerRpc('accounting.updateAccount', {
    paramCount: null,
    compose: (p, session) => {
      const data = (p && typeof p.data === 'object' && p.data) ? p.data : {};
      const values = [session.user.companyId];
      const fields = [];
      let idx = 2;
      const pushField = (present, sql, val) => {
        if (present) { fields.push(`${sql} = $${idx++}`); values.push(val); }
      };
      pushField(data.nameAr !== undefined, 'name_ar', data.nameAr);
      pushField(data.nameEn !== undefined, 'name_en', data.nameEn);
      pushField(data.code !== undefined, 'code', data.code);
      if (data.parentId !== undefined) { fields.push(`parent_id = $${idx++}::uuid`); values.push(data.parentId || null); }
      pushField(data.type !== undefined, 'type', data.type);
      pushField(data.nature !== undefined, 'nature', data.nature);
      pushField(data.isGroup !== undefined, 'is_group', data.isGroup);
      pushField(data.isActive !== undefined, 'is_active', data.isActive);
      fields.push('updated_at = NOW()');
      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(session.user.id);
      values.push(String(p.id));
      return {
        sql: `UPDATE accounts SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $1::uuid`,
        params: values,
      };
    },
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  registerRpc('accounting.deleteAccount', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `WITH g AS (
              SELECT
                (SELECT COUNT(*)::int FROM accounts WHERE parent_id = $2::uuid AND company_id = $1::uuid) AS child_count,
                (SELECT COUNT(*)::int FROM journal_entries WHERE account_id = $2 AND company_id = $1) AS je_count,
                EXISTS(SELECT 1 FROM accounts WHERE id = $2::uuid AND company_id = $1::uuid) AS exists_flag
            ),
            del AS (
              DELETE FROM accounts a USING g
               WHERE a.id = $2::uuid AND a.company_id = $1::uuid
                 AND g.child_count = 0 AND g.je_count = 0
              RETURNING a.id
            )
            SELECT g.child_count, g.je_count, g.exists_flag,
                   (SELECT COUNT(*)::int FROM del) AS deleted_count FROM g`,
      params: [session.user.companyId, String(p.id)],
    }),
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  // ── Flat voucher lists (Phase 0 tranche 8e) ───────────────────────────────
  // Faithful ports. Each keeps the renderer's optional ownedByUserId semantics,
  // where the filter is added ONLY when the argument is supplied, so the
  // unfiltered case returns everything. paramCount is null because the arity is
  // 1 or 2 depending on that argument.
  //
  // accounting.getTransactions is deliberately NOT ported here. Its two branches
  // return different shapes: with ownedByUserId it selects t.* and returns no
  // entries, without it it calls adapter.getTransactions, which attaches a
  // json-aggregated entries array to every row. A single channel cannot mirror
  // both, and the existing channel matches the second branch - so wiring it
  // would silently drop the created_by filter for one caller. Porting it needs
  // the shape difference settled, not a name match.
  registerRpc('accounting.getReceiptVouchers', {
    paramCount: null,
    compose: (p, session) => {
      const params = [session.user.companyId];
      let tail = '';
      if (p.ownedByUserId) {
        params.push(String(p.ownedByUserId));
        tail = ` AND (rv.created_by = $${params.length}::uuid OR rv.created_by IS NULL)`;
      }
      params.push(p.includeDeleted === true);
      tail += ` AND ($${params.length}::boolean IS TRUE OR rv.deleted_at IS NULL)`;
      return {
        sql: `SELECT rv.*, c.name as customer_name
                FROM receipt_vouchers rv
                LEFT JOIN customers c ON rv.customer_id = c.id
               WHERE rv.company_id = $1::uuid${tail}
               ORDER BY rv.date DESC`,
        params,
      };
    },
  });

  registerRpc('accounting.getPaymentVouchers', {
    paramCount: null,
    compose: (p, session) => {
      const params = [session.user.companyId];
      let tail = '';
      if (p.ownedByUserId) {
        params.push(String(p.ownedByUserId));
        tail = ` AND (pv.created_by = $${params.length}::uuid OR pv.created_by IS NULL)`;
      }
      params.push(p.includeDeleted === true);
      tail += ` AND ($${params.length}::boolean IS TRUE OR pv.deleted_at IS NULL)`;
      return {
        sql: `SELECT pv.*, c.name as supplier_name, a.name_ar as expense_account_name
                FROM payment_vouchers pv
                LEFT JOIN suppliers c ON pv.supplier_id = c.id
                LEFT JOIN accounts a ON pv.expense_account_id = a.id
               WHERE pv.company_id = $1::uuid${tail}
               ORDER BY pv.date DESC`,
        params,
      };
    },
  });

  // ── Paginated lists (Phase 0 tranche 8g) ───────────────────────────────────
  // The renderer runs a COUNT and a page query as two statements, so the total is
  // known even when the requested page is past the end. COUNT(*) OVER() cannot
  // reproduce that: an empty page returns no rows and the total is lost with it,
  // which is why the 20 existing channels that use OVER() report total = 0 for an
  // out-of-range page while the browser path reports the true count. These three
  // use count LEFT JOIN LATERAL page ON true, which always emits one row
  // carrying the total, and has_row to tell an empty page from a real row.
  // Being faithful here means keeping the renderer's behaviour, not copying the
  // newer channels' shortcut.
  // Kept as three literal channels rather than a shared builder: the value of a
  // port is that its SQL can be read next to the renderer line it replaces, and
  // a string-splitting template would hide the table and the ORDER BY.

  registerRpc('accounting.getTransactionsPaginated', {
    paramCount: 7,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const status = typeof p.status === 'string' && p.status ? p.status : null;
      const createdBy = UUID_FILTER(p.createdBy);
      // Phase-43: appended $7 (no renumbering) — server-side reference
      // search for AI journal-by-number lookups beyond the newest window.
      const reference = TEXT_FILTER(p.reference);
      const sql = `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                     FROM (SELECT COUNT(*)::int AS total_count FROM transactions t
                            WHERE t.company_id = $1::uuid
                              AND ($2::text IS NULL OR t.status = $2)
                              AND ($3::uuid IS NULL OR t.created_by = $3 OR t.created_by IS NULL) AND ($6::boolean IS TRUE OR t.deleted_at IS NULL) AND ($7::text IS NULL OR t.reference ILIKE $7)) c
                     LEFT JOIN LATERAL (
                       SELECT * FROM (
                         SELECT t.* FROM transactions t
                          WHERE t.company_id = $1::uuid
                            AND ($2::text IS NULL OR t.status = $2)
                            AND ($3::uuid IS NULL OR t.created_by = $3 OR t.created_by IS NULL) AND ($6::boolean IS TRUE OR t.deleted_at IS NULL) AND ($7::text IS NULL OR t.reference ILIKE $7)
                          ORDER BY t.date DESC LIMIT $4 OFFSET $5
                       ) _p
                     ) pg ON true`;
      return { sql, params: [session.user.companyId, status, createdBy, limit, offset, p.includeDeleted === true, reference] };
    },
  });

  registerRpc('accounting.getReceiptVouchersPaginated', {
    paramCount: 7,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const status = typeof p.status === 'string' && p.status ? p.status : null;
      const method = typeof p.paymentMethod === 'string' && p.paymentMethod ? p.paymentMethod : null;
      const search = TEXT_FILTER(p.search);
      // Search must cover what the placeholder promises. It said "voucher
      // number / customer" but Electron matched the customer name only, while
      // the renderer fallback matched both — so the same query returned
      // different results depending on which path ran. `reference` is included
      // because the paper voucher number is what an accountant searches for
      // when reconciling a physical document.
      const sql = `SELECT c.*, (pg.id IS NOT NULL) AS has_row, pg.*
                     FROM (SELECT COUNT(*)::int AS total_count,
                                  COALESCE(SUM(CASE WHEN rv.status = 'posted' AND rv.payment_method = 'cash' AND rv.deleted_at IS NULL THEN rv.amount ELSE 0 END), 0) AS agg_posted_cash_amount,
                                  COALESCE(SUM(CASE WHEN rv.status = 'posted' AND rv.payment_method = 'bank' AND rv.deleted_at IS NULL THEN rv.amount ELSE 0 END), 0) AS agg_posted_bank_amount,
                                  COUNT(*) FILTER (WHERE rv.status = 'draft' AND rv.deleted_at IS NULL)::int AS agg_draft_count,
                                  COUNT(*) FILTER (WHERE rv.status = 'posted' AND rv.deleted_at IS NULL)::int AS agg_posted_count
                             FROM receipt_vouchers rv LEFT JOIN customers c2 ON rv.customer_id = c2.id
                            WHERE rv.company_id = $1::uuid
                              AND ($2::text IS NULL OR rv.status = $2)
                              AND ($3::text IS NULL OR rv.payment_method = $3)
                              AND ($4::text IS NULL OR rv.voucher_number ILIKE $4 OR c2.name ILIKE $4 OR rv.reference ILIKE $4) AND ($7::boolean IS TRUE OR rv.deleted_at IS NULL)) c
                     LEFT JOIN LATERAL (
                       SELECT * FROM (
                         SELECT rv.*, c.name as customer_name
                           FROM receipt_vouchers rv
                           LEFT JOIN customers c ON rv.customer_id = c.id
                          WHERE rv.company_id = $1::uuid
                            AND ($2::text IS NULL OR rv.status = $2)
                            AND ($3::text IS NULL OR rv.payment_method = $3)
                            AND ($4::text IS NULL OR rv.voucher_number ILIKE $4 OR c.name ILIKE $4 OR rv.reference ILIKE $4) AND ($7::boolean IS TRUE OR rv.deleted_at IS NULL)
                          ORDER BY rv.date DESC LIMIT $5 OFFSET $6
                       ) _p
                     ) pg ON true`;
      return { sql, params: [session.user.companyId, status, method, search, limit, offset, p.includeDeleted === true] };
    },
  });

  registerRpc('accounting.getPaymentVouchersPaginated', {
    paramCount: 7,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const status = typeof p.status === 'string' && p.status ? p.status : null;
      const method = typeof p.paymentMethod === 'string' && p.paymentMethod ? p.paymentMethod : null;
      const search = TEXT_FILTER(p.search);
      // Same predicate as the receipt side, for the same reason: the
      // placeholder promises voucher number, and `reference` is the paper
      // document an accountant reconciles against.
      const sql = `SELECT c.*, (pg.id IS NOT NULL) AS has_row, pg.*
                     FROM (SELECT COUNT(*)::int AS total_count,
                                  COALESCE(SUM(CASE WHEN pv.status = 'posted' AND pv.payment_method = 'cash' AND pv.deleted_at IS NULL THEN pv.amount ELSE 0 END), 0) AS agg_posted_cash_amount,
                                  COALESCE(SUM(CASE WHEN pv.status = 'posted' AND pv.payment_method = 'bank' AND pv.deleted_at IS NULL THEN pv.amount ELSE 0 END), 0) AS agg_posted_bank_amount,
                                  COUNT(*) FILTER (WHERE pv.status = 'draft' AND pv.deleted_at IS NULL)::int AS agg_draft_count,
                                  COUNT(*) FILTER (WHERE pv.status = 'posted' AND pv.deleted_at IS NULL)::int AS agg_posted_count
                             FROM payment_vouchers pv LEFT JOIN suppliers s2 ON pv.supplier_id = s2.id
                            WHERE pv.company_id = $1::uuid
                              AND ($2::text IS NULL OR pv.status = $2)
                              AND ($3::text IS NULL OR pv.payment_method = $3)
                              AND ($4::text IS NULL OR pv.voucher_number ILIKE $4 OR s2.name ILIKE $4 OR pv.reference ILIKE $4) AND ($7::boolean IS TRUE OR pv.deleted_at IS NULL)) c
                     LEFT JOIN LATERAL (
                       SELECT * FROM (
                         SELECT pv.*, c.name as supplier_name, a.name_ar as expense_account_name
                           FROM payment_vouchers pv
                           LEFT JOIN suppliers c ON pv.supplier_id = c.id
                           LEFT JOIN accounts a ON pv.expense_account_id = a.id
                          WHERE pv.company_id = $1::uuid
                            AND ($2::text IS NULL OR pv.status = $2)
                            AND ($3::text IS NULL OR pv.payment_method = $3)
                            AND ($4::text IS NULL OR pv.voucher_number ILIKE $4 OR c.name ILIKE $4 OR pv.reference ILIKE $4) AND ($7::boolean IS TRUE OR pv.deleted_at IS NULL)
                          ORDER BY pv.date DESC LIMIT $5 OFFSET $6
                       ) _p
                     ) pg ON true`;
      return { sql, params: [session.user.companyId, status, method, search, limit, offset, p.includeDeleted === true] };
    },
  });

  // ── Inventory fixed-SQL reads (Phase 0 tranche 8n) ─────────────────────────
  // Single-statement, no filters beyond the tenant scope, no total to keep:
  // these are the mechanical case, and they are mechanical on purpose. The
  // paged ones need LEFT JOIN LATERAL and the writes need their guards moved,
  // so neither is in this tranche.

  // ── Inventory fixed-SQL reads (Phase 0 tranche 8n) ─────────────────────────
  // Single-statement, no filters beyond the tenant scope, no total to keep:
  // these are the mechanical case, and they are mechanical on purpose. The
  // paged ones need LEFT JOIN LATERAL and the writes need their guards moved,
  // so neither is in this tranche.
  registerRpc('inventory.getWarehouses', {
    // Lifted verbatim from inventory/api.ts - not retyped. A port that is
    // rewritten by hand acquires a typo no test can see.
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT * FROM warehouses WHERE company_id = $1 AND is_active = true ORDER BY name`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('inventory.getStock', {
    // Lifted verbatim from inventory/api.ts - not retyped. A port that is
    // rewritten by hand acquires a typo no test can see.
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT * FROM stock WHERE company_id = $1`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('inventory.getStockDetailed', {
    // Lifted verbatim from inventory/api.ts - not retyped. A port that is
    // rewritten by hand acquires a typo no test can see.
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT s.*, p.name_ar as product_name, p.code as product_code, p.unit, p.cost_price, w.name as warehouse_name
                    FROM stock s
                    JOIN products p ON p.id = s.product_id
                    JOIN warehouses w ON w.id = s.warehouse_id
                    WHERE s.company_id = $1`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('inventory.getStockTransfers', {
    // Lifted verbatim from inventory/api.ts - not retyped. A port that is
    // rewritten by hand acquires a typo no test can see.
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT wt.id, wt.company_id, wt.from_warehouse_id, wt.to_warehouse_id, wt.date, wt.transfer_number,
                            wt.reference, wt.status, wt.notes, wt.created_at,
                            fw.name AS from_warehouse_name, tw.name AS to_warehouse_name,
                            COUNT(wl.id)::int AS lines_count,
                            COALESCE(SUM(wl.quantity), 0) AS total_quantity
                     FROM warehouse_transfers wt
                     LEFT JOIN warehouses fw ON fw.id = wt.from_warehouse_id
                     LEFT JOIN warehouses tw ON tw.id = wt.to_warehouse_id
                     LEFT JOIN warehouse_transfer_lines wl ON wl.transfer_id = wt.id
                     WHERE wt.company_id = $1
                     GROUP BY wt.id, fw.name, tw.name
                     ORDER BY wt.created_at DESC`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('inventory.getInventoryTransactions', {
    // Lifted verbatim from inventory/api.ts - not retyped. A port that is
    // rewritten by hand acquires a typo no test can see.
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT sm.id, sm.company_id, sm.product_id, sm.warehouse_id, sm.type, sm.quantity,
                            sm.reference, sm.notes, sm.created_at, sm.created_at AS date,
                            p.name_ar AS product_name, p.code AS product_code,
                            w.name AS warehouse_name
                       FROM stock_movements sm
                       LEFT JOIN products p ON p.id = sm.product_id
                       LEFT JOIN warehouses w ON w.id = sm.warehouse_id
                      WHERE sm.company_id = $1
                      ORDER BY sm.created_at DESC`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('inventory.getStockAdjustments', {
    // Lifted verbatim from inventory/api.ts - not retyped. A port that is
    // rewritten by hand acquires a typo no test can see.
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT sa.*, p.name_ar AS product_name, p.code AS product_code,
                            w.name AS warehouse_name, u.username AS approved_by_name,
                            COALESCE((
                              SELECT json_agg(json_build_object(
                                'id', sal.id, 'productId', sal.product_id, 'warehouseId', sal.warehouse_id,
                                'systemQty', sal.system_qty, 'actualQty', sal.actual_qty, 'difference', sal.difference,
                                'unitCost', sal.unit_cost, 'reason', sal.reason
                              ) ORDER BY sal.created_at)
                              FROM stock_adjustment_lines sal WHERE sal.adjustment_id = sa.id
                            ), '[]'::json) AS lines
                       FROM stock_adjustments sa
                       LEFT JOIN products p ON p.id = sa.product_id
                       LEFT JOIN warehouses w ON w.id = sa.warehouse_id
                       LEFT JOIN users u ON u.id = sa.approved_by
                      WHERE sa.company_id = $1
                      ORDER BY sa.date DESC, sa.created_at DESC`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('inventory.getCategories', {
    // Lifted verbatim from inventory/api.ts - not retyped. A port that is
    // rewritten by hand acquires a typo no test can see.
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT * FROM product_categories WHERE company_id = $1 ORDER BY name`,
      params: [session.user.companyId],
    }),
  });

  // ── Inventory paged reads (Phase 0 tranche 8o) ─────────────────────────────
  // count LEFT JOIN LATERAL page ON true, so a page past the end still reports
  // the true total - the renderer runs a COUNT and a page query as two
  // statements and its total is always known. Fixed slots for the optional
  // filters rather than a built WHERE: isActive uses !== undefined, so a
  // deliberate false is a filter and only an absent value becomes NULL.
  registerRpc('inventory.getProductsPaginated', {
    paramCount: 6,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const isActive = p.isActive === undefined || p.isActive === null ? null : Boolean(p.isActive);
      const productTypeId = UUID_FILTER(p.productTypeId);
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count
                        FROM products p
            LEFT JOIN product_types pt ON pt.id = p.product_type_id
            LEFT JOIN units u ON (u.name_ar = p.unit OR u.code = p.unit) AND u.company_id = p.company_id
                       WHERE p.company_id = $1::uuid
                AND ($2::boolean IS NULL OR p.is_active = $2)
                AND ($3::uuid IS NULL OR p.product_type_id = $3)
                AND ($4::text IS NULL OR p.name_ar ILIKE $4 OR p.name_en ILIKE $4 OR p.code ILIKE $4 OR p.barcode ILIKE $4 OR p.sku ILIKE $4)) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT p.*, pt.name_ar AS product_type_name,
                u.name_ar AS unit_name, u.code AS unit_code,
                COALESCE(
                  (SELECT json_agg(ppc.category_id)
                   FROM product_product_categories ppc
                   WHERE ppc.product_id = p.id), '[]'::json
                ) AS category_ids,
                COALESCE(
                  (SELECT json_agg(jsonb_build_object('id', pc.id, 'name', pc.name) ORDER BY pc.name)
                   FROM product_product_categories ppc
                   JOIN product_categories pc ON pc.id = ppc.category_id
                   WHERE ppc.product_id = p.id), '[]'::json
                ) AS category_names
                      FROM products p
            LEFT JOIN product_types pt ON pt.id = p.product_type_id
            LEFT JOIN units u ON (u.name_ar = p.unit OR u.code = p.unit) AND u.company_id = p.company_id
                     WHERE p.company_id = $1::uuid
                AND ($2::boolean IS NULL OR p.is_active = $2)
                AND ($3::uuid IS NULL OR p.product_type_id = $3)
                AND ($4::text IS NULL OR p.name_ar ILIKE $4 OR p.name_en ILIKE $4 OR p.code ILIKE $4 OR p.barcode ILIKE $4 OR p.sku ILIKE $4)
                    ORDER BY p.code, p.name_ar
                    LIMIT $5 OFFSET $6
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, isActive, productTypeId, TEXT_FILTER(p.search), limit, offset],
      };
    },
  });
  registerRpc('inventory.getInventoryTransactionsPaginated', {
    paramCount: 6,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const type = typeof p.type === 'string' && p.type ? p.type : null;
      const productId = UUID_FILTER(p.productId);
      // Phase-47: appended $6 (no renumbering) — server search pass.
      const search = TEXT_FILTER(p.search);
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count
                        FROM stock_movements sm
           LEFT JOIN products p ON sm.product_id = p.id
           LEFT JOIN warehouses w ON sm.warehouse_id = w.id
                       WHERE sm.company_id = $1::uuid
                     AND ($2::text IS NULL OR sm.type = $2)
                     AND ($3::uuid IS NULL OR sm.product_id = $3) AND ($6::text IS NULL OR p.name_ar ILIKE $6 OR sm.type ILIKE $6)) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT sm.*, sm.created_at AS date, p.name_ar as product_name, w.name as warehouse_name
                      FROM stock_movements sm
           LEFT JOIN products p ON sm.product_id = p.id
           LEFT JOIN warehouses w ON sm.warehouse_id = w.id
                     WHERE sm.company_id = $1::uuid
                     AND ($2::text IS NULL OR sm.type = $2)
                     AND ($3::uuid IS NULL OR sm.product_id = $3) AND ($6::text IS NULL OR p.name_ar ILIKE $6 OR sm.type ILIKE $6)
                    ORDER BY sm.created_at DESC
                    LIMIT $4 OFFSET $5
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, type, productId, limit, offset, search],
      };
    },
  });

  // Phase-48: paginated transfers/adjustments (window + server search),
  // same total_count LEFT JOIN LATERAL shape as tranche 8o above.
  registerRpc('inventory.getStockTransfersPaginated', {
    paramCount: 5,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const status = typeof p.status === 'string' && p.status ? p.status : null;
      const search = TEXT_FILTER(p.search);
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count
                        FROM warehouse_transfers wt
               LEFT JOIN warehouses fw ON fw.id = wt.from_warehouse_id
               LEFT JOIN warehouses tw ON tw.id = wt.to_warehouse_id
                       WHERE wt.company_id = $1::uuid
                AND ($2::text IS NULL OR wt.status = $2)
                AND ($3::text IS NULL OR fw.name ILIKE $3 OR tw.name ILIKE $3 OR wt.status ILIKE $3 OR wt.transfer_number ILIKE $3 OR wt.reference ILIKE $3)) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT wt.id, wt.company_id, wt.from_warehouse_id, wt.to_warehouse_id, wt.date, wt.transfer_number,
                      wt.reference, wt.status, wt.notes, wt.created_at,
                      fw.name AS from_warehouse_name, tw.name AS to_warehouse_name,
                      COUNT(wl.id)::int AS lines_count,
                      COALESCE(SUM(wl.quantity), 0) AS total_quantity
                      FROM warehouse_transfers wt
               LEFT JOIN warehouses fw ON fw.id = wt.from_warehouse_id
               LEFT JOIN warehouses tw ON tw.id = wt.to_warehouse_id
               LEFT JOIN warehouse_transfer_lines wl ON wl.transfer_id = wt.id
                       WHERE wt.company_id = $1::uuid
                AND ($2::text IS NULL OR wt.status = $2)
                AND ($3::text IS NULL OR fw.name ILIKE $3 OR tw.name ILIKE $3 OR wt.status ILIKE $3 OR wt.transfer_number ILIKE $3 OR wt.reference ILIKE $3)
                      GROUP BY wt.id, fw.name, tw.name
                      ORDER BY wt.created_at DESC
                      LIMIT $4 OFFSET $5
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, status, search, limit, offset],
      };
    },
  });

  registerRpc('inventory.getStockAdjustmentsPaginated', {
    paramCount: 5,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const status = typeof p.status === 'string' && p.status ? p.status : null;
      const search = TEXT_FILTER(p.search);
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count
                        FROM stock_adjustments sa
               LEFT JOIN products p ON p.id = sa.product_id
               LEFT JOIN warehouses w ON w.id = sa.warehouse_id
                       WHERE sa.company_id = $1::uuid
                AND ($2::text IS NULL OR sa.status = $2)
                AND ($3::text IS NULL OR p.name_ar ILIKE $3 OR w.name ILIKE $3 OR sa.status ILIKE $3)) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT sa.*, p.name_ar AS product_name, p.code AS product_code,
                      w.name AS warehouse_name, u.username AS approved_by_name,
                      COALESCE((
                        SELECT json_agg(json_build_object(
                          'id', sal.id, 'productId', sal.product_id, 'warehouseId', sal.warehouse_id,
                          'systemQty', sal.system_qty, 'actualQty', sal.actual_qty, 'difference', sal.difference,
                          'unitCost', sal.unit_cost, 'reason', sal.reason
                        ) ORDER BY sal.created_at)
                        FROM stock_adjustment_lines sal WHERE sal.adjustment_id = sa.id
                      ), '[]'::json) AS lines
                      FROM stock_adjustments sa
               LEFT JOIN products p ON p.id = sa.product_id
               LEFT JOIN warehouses w ON w.id = sa.warehouse_id
               LEFT JOIN users u ON u.id = sa.approved_by
                       WHERE sa.company_id = $1::uuid
                AND ($2::text IS NULL OR sa.status = $2)
                AND ($3::text IS NULL OR p.name_ar ILIKE $3 OR w.name ILIKE $3 OR sa.status ILIKE $3)
                      ORDER BY sa.date DESC, sa.created_at DESC
                      LIMIT $4 OFFSET $5
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, status, search, limit, offset],
      };
    },
  });

  // ── Inventory guarded delete (Phase 0 tranche 8p) ─────────────────────────
  // The guard asks four tables whether they still reference the warehouse, so
  // it is a fact from the database and belongs here rather than in the
  // renderer. The renderer version is deleted, not kept: a second copy of the
  // same rule is not defence in depth, it is a second thing to drift.
  //
  // One statement, so the check and the delete cannot interleave and both see
  // the same snapshot. The SQL and the message text are lifted from the
  // renderer, not retyped, so the user-visible wording is unchanged.
  registerRpc('inventory.deleteWarehouse', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `WITH refs AS (
              SELECT source, count(*)::int AS count FROM (
        SELECT 'sales_invoice_lines' AS source FROM sales_invoice_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'quotation_lines' FROM quotation_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'sales_return_lines' FROM sales_return_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'purchase_invoice_lines' FROM purchase_invoice_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'purchase_order_lines' FROM purchase_order_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'purchase_return_lines' FROM purchase_return_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'work_orders' FROM work_orders WHERE product_id = $1::uuid AND company_id = $2::uuid
        ) t GROUP BY source HAVING count(*) > 0 ORDER BY source
            ), del AS (
              DELETE FROM warehouses w
               WHERE w.id = $1::uuid AND w.company_id = $2::uuid
                 AND NOT EXISTS (SELECT 1 FROM refs)
              RETURNING w.id
            )
            SELECT (SELECT COALESCE(json_agg(json_build_object('source', source, 'count', count) ORDER BY source), '[]'::json) FROM refs) AS refs,
                   (SELECT count(*) FROM del) AS deleted`,
      params: [String(p.id), session.user.companyId],
    }),
    mapResult: (rows) => {
      const r = rows && rows[0];
      if (r && Number(r.deleted) === 0) {
        const list = Array.isArray(r.refs)
          ? r.refs.map((x) => `${x.source}: ${x.count}`).join('، ')
          : '';
        throw new Error('لا يمكن حذف المستودع لوجود حركات أو أرصدة مرتبطة به (${list}). عطّل المستودع بدلاً من حذفه.');
      }
      return rows;
    },
  });

  // ── Inventory writes, tranche 8q (shape-detected) ────────────────────
  // deleteProduct: the guard asks which ledgers still point here, so it is a
  // database fact and this process decides it. refs and the delete are one
  // statement, so they cannot interleave and both read the same snapshot.
  // SQL and message text are lifted from the renderer, not retyped.
  registerRpc('inventory.deleteProduct', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `WITH refs AS (
              SELECT source, count(*)::int AS count FROM (
        SELECT 'sales_invoice_lines' AS source FROM sales_invoice_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'quotation_lines' FROM quotation_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'sales_return_lines' FROM sales_return_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'purchase_invoice_lines' FROM purchase_invoice_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'purchase_order_lines' FROM purchase_order_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'purchase_return_lines' FROM purchase_return_lines WHERE product_id = $1::uuid
        UNION ALL SELECT 'work_orders' FROM work_orders WHERE product_id = $1::uuid AND company_id = $2::uuid
        ) t GROUP BY source HAVING count(*) > 0 ORDER BY source
            ), del AS (
              DELETE FROM products WHERE id = $1::uuid AND company_id = $2::uuid
                 AND NOT EXISTS (SELECT 1 FROM refs)
              RETURNING id
            )
            SELECT (SELECT COALESCE(json_agg(json_build_object('source', source, 'count', count) ORDER BY source), '[]'::json) FROM refs) AS refs,
                   (SELECT count(*) FROM del) AS deleted`,
      params: [String(p.id), session.user.companyId],
    }),
    mapResult: (rows) => {
      const r = rows && rows[0];
      if (r && Number(r.deleted) === 0) {
        const list = Array.isArray(r.refs)
          ? r.refs.map((x) => `${x.source}: ${x.count}`).join('، ')
          : '';
        throw new Error('لا يمكن حذف الصنف لأنه مستخدم في مستندات قائمة (${list}). عطّل الصنف بدلاً من حذفه.');
      }
      return rows;
    },
  });

  // deleteStockTransfer: the renderer deleted the lines and then the parent as two
  // statements, so a failure on the second left a header with no lines. One
  // statement, with the line delete reading the parent RETURNING output, so the
  // order is guaranteed and the orphan window does not exist.
  registerRpc('inventory.deleteStockTransfer', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `WITH del AS (
              DELETE FROM warehouse_transfers WHERE id = $1::uuid AND company_id = $2::uuid
              RETURNING id
            ), lines AS (
              DELETE FROM warehouse_transfer_lines WHERE transfer_id IN (SELECT id FROM warehouse_transfers WHERE id = $1 AND company_id = $2)
            )
            SELECT (SELECT count(*) FROM del) AS deleted,
                   (SELECT count(*) FROM lines) AS lines_deleted`,
      params: [String(p.id), session.user.companyId],
    }),
    mapResult: (rows) => {
      const r = rows && rows[0];
      if (r && Number(r.deleted) === 0) return rows;
      return rows;
    },
  });

  // deleteInventoryTransaction: a single DELETE with no guard - the lifted statement,
  // scoped by the session company rather than a payload one.
  registerRpc('inventory.deleteInventoryTransaction', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: 'DELETE FROM stock_movements WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // deleteStockAdjustment: a single DELETE with no guard - the lifted statement,
  // scoped by the session company rather than a payload one.
  registerRpc('inventory.deleteStockAdjustment', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: 'DELETE FROM stock_adjustments WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // inventory.updateWarehouse — partial update, so `paramCount: null`.
  // The renderer named the columns; here the main process does. The payload says
  // WHICH fields changed and never which columns, so a caller cannot steer
  // `company_id` or the audit trail by guessing a field name.
  //
  // No "nothing to update" early return, deliberately: the renderer had one,
  // but it sat AFTER `updated_by` was pushed, so `fields.length` could never be
  // zero and the guard could never fire. Copying it would have copied a lie.
  // Here the audit columns are always written, which is what actually happened.
  registerRpc('inventory.updateWarehouse', {
    paramCount: null, // dynamic: the SET clause length follows the payload
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => {
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.name !== undefined) { fields.push(`name = $${idx++}`); values.push(p.name); }
      if (p.code !== undefined) { fields.push(`code = $${idx++}`); values.push(p.code); }
      if (p.branchId !== undefined) { fields.push(`branch_id = $${idx++}`); values.push(p.branchId); }
      if (p.isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(p.isActive); }
      fields.push(`updated_by = $${idx++}`);
      values.push(session.user.id);
      // No `updated_at`, and that is not an oversight: `warehouses` carries
      // created_by/updated_by/created_at and has never had an updated_at. The
      // renderer stamped `updated_at = NOW()` all along, the engine rejected it,
      // and editing a warehouse therefore failed on both platforms. `updated_by`
      // carries the audit intent by itself.
      const whereIdx = idx;
      values.push(String(p.id));
      values.push(session.user.companyId);
      const sql = `UPDATE warehouses SET ${fields.join(', ')} WHERE id = $${whereIdx}::uuid AND company_id = $${whereIdx + 1}::uuid`;
      return { sql, params: values };
    },
  });

  // inventory.updateStockAdjustment — partial update, same shape.
  //
  // `status` is deliberately NOT in the allowlist. The renderer accepted it, but
  // no caller sends it (the page and the AI tool send quantities, reason and
  // cost only), and accepting it is the P0-4 shape: a status flip with no
  // journal entry and no stock movement, because those live in
  // postStockAdjustment. Dropping it here AND in the PGlite fallback keeps the
  // two execution paths identical — a column the desktop refuses and the browser
  // honours is the drift this whole layer exists to remove.
  registerRpc('inventory.updateStockAdjustment', {
    paramCount: null, // dynamic: the SET clause length follows the payload
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => {
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.systemQty !== undefined) { fields.push(`system_qty = $${idx++}`); values.push(p.systemQty); }
      if (p.actualQty !== undefined) { fields.push(`actual_qty = $${idx++}`); values.push(p.actualQty); }
      if (p.difference !== undefined) { fields.push(`difference = $${idx++}`); values.push(p.difference); }
      if (p.reason !== undefined) { fields.push(`reason = $${idx++}`); values.push(p.reason); }
      if (p.unitCost !== undefined) { fields.push(`unit_cost = $${idx++}`); values.push(p.unitCost); }
      if (p.warehouseId !== undefined) { fields.push(`warehouse_id = $${idx++}`); values.push(p.warehouseId); }
      fields.push(`updated_by = $${idx++}`);
      values.push(session.user.id);
      fields.push('updated_at = NOW()');
      const whereIdx = idx;
      values.push(String(p.id));
      values.push(session.user.companyId);
      // Multi-line `stock_adjustment_lines`: when `p.lines` provided, replace
      // child rows atomically with the header update (single statement CTE).
      const newLines = Array.isArray(p.lines) ? p.lines : null;
      if (newLines) {
        const clean = newLines.filter((l) => l && l.productId);
        const headerSql = `UPDATE stock_adjustments SET ${fields.join(', ')} WHERE id = $${whereIdx}::uuid AND company_id = $${whereIdx + 1}::uuid`;
        let sql = `WITH upd AS (${headerSql} RETURNING id), del AS (DELETE FROM stock_adjustment_lines WHERE adjustment_id = (SELECT id FROM upd) AND company_id = $${whereIdx + 1}::uuid RETURNING 1) SELECT id FROM upd`;
        if (clean.length > 0) {
          const off = values.length;
          const valueRows = clean.map((_l, i) => {
            const b = off + i * 7;
            return `($${b + 1}::uuid, $${b + 2}::uuid, $${b + 3}::numeric, $${b + 4}::numeric, $${b + 5}::numeric, $${b + 6}::numeric, $${b + 7})`;
          }).join(', ');
          const lineParams = [...values];
          for (const l of clean) {
            const systemQty = Number(l.systemQty) || 0;
            const actualQty = Number(l.actualQty) || 0;
            const difference = l.difference !== undefined ? (Number(l.difference) || 0) : actualQty - systemQty;
            lineParams.push(String(l.productId), l.warehouseId || null, systemQty, actualQty, difference, l.unitCost !== undefined ? (Number(l.unitCost) || 0) : null, l.reason ?? null);
          }
          sql = `WITH upd AS (${headerSql} RETURNING id), del AS (DELETE FROM stock_adjustment_lines WHERE adjustment_id = (SELECT id FROM upd) AND company_id = $${whereIdx + 1}::uuid RETURNING 1), ins AS (INSERT INTO stock_adjustment_lines (adjustment_id, company_id, product_id, warehouse_id, system_qty, actual_qty, difference, unit_cost, reason) SELECT upd.id, $${whereIdx + 1}::uuid, v.product_id, v.warehouse_id, v.system_qty, v.actual_qty, v.difference, v.unit_cost, v.reason FROM upd CROSS JOIN (VALUES ${valueRows}) v(product_id, warehouse_id, system_qty, actual_qty, difference, unit_cost, reason) RETURNING 1) SELECT id FROM upd`;
          return { sql, params: lineParams };
        }
        return { sql, params: values };
      }
      const sql = `UPDATE stock_adjustments SET ${fields.join(', ')} WHERE id = $${whereIdx}::uuid AND company_id = $${whereIdx + 1}::uuid`;
      return { sql, params: values };
    },
  });

  // inventory.approveStockAdjustment — the approver is the SESSION user.
  // The renderer used to name the approver and the statement was raw SQL, so
  // "approved by" was a value the caller chose; approving a stock adjustment is
  // a certification that moves inventory and posts a journal entry, so it is
  // stamped by whoever actually pressed the button. Lifting the statement here
  // is what makes that possible at all — there is no session on the raw path.
  registerRpc('inventory.approveStockAdjustment', {
    paramCount: 4,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `UPDATE stock_adjustments SET status = 'approved', approved_by = $1::uuid, approved_at = NOW(),
              updated_by = $2::uuid, updated_at = NOW()
            WHERE id = $3::uuid AND company_id = $4::uuid`,
      params: [session.user.id, session.user.id, String(p.id), session.user.companyId],
    }),
  });

  // ── Inventory single-statement writes, tranche 8r ──────────────────

  // deleteProductCategory: one DELETE FROM, no guard, statement lifted from the
  // renderer and scoped by the session company instead of a payload one.
  registerRpc('inventory.deleteProductCategory', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: 'DELETE FROM product_categories WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // ── Tax engine (Phase 0 tranche) ───────────────────────────────────────────
  // The tax engine is a posting guard: assertPeriodOpen runs inside eight
  // posting paths, so on desktop it was reaching PostgreSQL through the raw
  // renderer channel. These channels move the SQL here, where the company id
  // comes from the session and the table rules above are the only authority.
  //
  // No explicit `permission` on any of them, on purpose. Each statement lands
  // on a table whose rule already names the rights that fit: settings and
  // tax_periods are readAny, tax_periods writes take accounting.create/edit/post,
  // and journal legs read under accounting.view|own|reports.view. Naming a
  // permission here would be a *second*, narrower source of truth that drifts.

  // tax.getContext — the country's tax settings. Keys arrive from the renderer
  // (single source of truth stays in tax/engine.ts) but are constrained to the
  // tax namespace, so the channel can never be used as a generic settings read.
  registerRpc('tax.getContext', {
    paramCount: 2,
    compose: (p, session) => {
      const keys = (Array.isArray(p.keys) ? p.keys : []).map((k) => String(k));
      return {
        sql: `SELECT key, value FROM settings
               WHERE company_id = $1::uuid AND key = ANY($2::text[])`,
        params: [session.user.companyId, keys],
      };
    },
    validate: (p) => {
      const keys = Array.isArray(p.keys) ? p.keys : [];
      if (keys.length === 0 || keys.length > 8) throw new Error('keys must be a non-empty list of at most 8 settings keys');
      for (const k of keys) {
        if (!/^tax\.[a-z][a-z0-9_]*$/.test(String(k))) throw new Error(`Unsupported tax setting key: ${k}`);
      }
    },
  });

  // tax.setContext — one atomic statement for every key. The renderer used to
  // loop over two INSERTs, so a failure on the second left a half-written
  // country/timezone pair; unnest makes the pair a single round trip.
  registerRpc('tax.setContext', {
    paramCount: 3,
    compose: (p, session) => {
      const entries = (Array.isArray(p.entries) ? p.entries : []).map((e) => ({
        key: String(e && e.key),
        value: String((e && e.value) || ''),
      }));
      return {
        sql: `INSERT INTO settings (company_id, key, value, category)
              SELECT $1::uuid, u.key, u.value, 'tax'
                FROM unnest($2::text[], $3::text[]) AS u(key, value)
              ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        params: [session.user.companyId, entries.map((e) => e.key), entries.map((e) => e.value)],
      };
    },
    validate: (p) => {
      const entries = Array.isArray(p.entries) ? p.entries : [];
      if (entries.length === 0 || entries.length > 8) throw new Error('entries must be a non-empty list of at most 8 settings');
      for (const e of entries) {
        if (!e || !/^tax\.[a-z][a-z0-9_]*$/.test(String(e.key))) throw new Error(`Unsupported tax setting key: ${e && e.key}`);
      }
    },
  });

  // tax.findPeriod — the period covering a posting date, or none (open).
  registerRpc('tax.findPeriod', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT id, company_id, country_code, period_type, start_date, end_date, status, filed_at
               FROM tax_periods
              WHERE company_id = $1::uuid AND start_date <= $2::date AND end_date >= $2::date
              ORDER BY CASE WHEN status IN ('closed', 'filed') THEN 0 WHEN status = 'open' THEN 2 ELSE 1 END,
                       end_date DESC LIMIT 1`,
      params: [session.user.companyId, String(p.date || '').slice(0, 10)],
    }),
    validate: (p) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.date || '').slice(0, 10))) throw new Error('date must be YYYY-MM-DD');
    },
  });

  // tax.openPeriod — idempotent per company + range, overlap-guarded: any
  // intersecting range (not just the exact duplicate) refuses via mapResult.
  registerRpc('tax.openPeriod', {
    paramCount: 5,
    mapResult: (rows) => {
      if (!rows?.length) throw new Error('Tax period overlaps an existing period');
      return rows;
    },
    compose: (p, session) => ({
      sql: `INSERT INTO tax_periods (company_id, country_code, period_type, start_date, end_date, status)
            SELECT $1::uuid, $2, $3, $4::date, $5::date, 'open'
            WHERE NOT EXISTS (
              SELECT 1 FROM tax_periods
              WHERE company_id = $1::uuid AND start_date <= $5::date AND end_date >= $4::date
            )
            ON CONFLICT (company_id, start_date, end_date) DO UPDATE SET updated_at = NOW()
            RETURNING id`,
      params: [
        session.user.companyId,
        String(p.countryCode || ''),
        String(p.periodType || ''),
        String(p.startDate || '').slice(0, 10),
        String(p.endDate || '').slice(0, 10),
      ],
    }),
    validate: (p) => {
      for (const f of ['startDate', 'endDate']) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p[f] || '').slice(0, 10))) throw new Error(`${f} must be YYYY-MM-DD`);
      }
      if (String(p.endDate).slice(0, 10) < String(p.startDate).slice(0, 10)) throw new Error('endDate must be on or after startDate');
      if (!p.countryCode || !p.periodType) throw new Error('countryCode and periodType are required');
    },
  });

  // tax.setPeriodStatus — close / reopen / mark filed. The filed_at stamp is
  // set by the same UPDATE, so a filed period always carries its filing date.
  // State machine (open → closed → filed; closed → open): filed is terminal.
  registerRpc('tax.setPeriodStatus', {
    paramCount: 3,
    mapResult: (rows) => {
      if (!rows?.length) throw new Error('Illegal tax-period transition (open → closed → filed; filed is terminal)');
      return rows;
    },
    compose: (p, session) => ({
      sql: `UPDATE tax_periods
               SET status = $1::varchar,
                   filed_at = CASE WHEN $1::varchar = 'filed' THEN NOW() ELSE filed_at END,
                   updated_at = NOW()
             WHERE id = $2::uuid AND company_id = $3::uuid
               AND ((status = 'open' AND $1::varchar = 'closed')
                 OR (status = 'closed' AND $1::varchar IN ('open', 'filed'))
                 OR (status = $1::varchar))
               AND ($1::varchar NOT IN ('closed', 'filed') OR status = $1::varchar OR NOT EXISTS (
                 SELECT 1 FROM tax_periods prev
                  WHERE prev.company_id = $3::uuid AND prev.id <> $2::uuid
                    AND prev.status = 'open'
                    AND prev.end_date < (SELECT end_date FROM tax_periods cur WHERE cur.id = $2::uuid AND cur.company_id = $3::uuid)
               ))
             RETURNING id`,
      params: [String(p.status || ''), String(p.periodId || ''), session.user.companyId],
    }),
    validate: (p) => {
      if (!['open', 'closed', 'filed'].includes(String(p.status))) throw new Error('status must be open, closed or filed');
      if (!UUID_RE.test(String(p.periodId || ''))) throw new Error('periodId must be a uuid');
    },
  });

  // tax.listPeriods — newest first.
  registerRpc('tax.listPeriods', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT id, company_id, country_code, period_type, start_date, end_date, status, filed_at
               FROM tax_periods WHERE company_id = $1::uuid ORDER BY end_date DESC`,
      params: [session.user.companyId],
    }),
  });

  // tax.vatLegs — output and input VAT for a period, from POSTED journal legs.
  // One statement for both accounts (the renderer issued two), grouped by
  // account so the caller can tell the two apart.
  registerRpc('tax.vatLegs', {
    paramCount: 5,
    compose: (p, session) => ({
      sql: `SELECT je.account_id, COALESCE(SUM(je.debit), 0) AS dr, COALESCE(SUM(je.credit), 0) AS cr,
                   COUNT(*)::int AS cnt
               FROM journal_entries je
               JOIN transactions t ON t.id = je.transaction_id
              WHERE je.company_id = $1::uuid AND je.account_id IN ($2::uuid, $3::uuid)
                AND t.status = 'posted' AND t.deleted_at IS NULL AND t.date >= $4::date AND t.date <= $5::date
              AND t.reference NOT LIKE 'VATSET-%'
               GROUP BY je.account_id`,
      params: [
        session.user.companyId,
        String(p.outputAccountId || ''),
        String(p.inputAccountId || ''),
        String(p.startDate || '').slice(0, 10),
        String(p.endDate || '').slice(0, 10),
      ],
    }),
    validate: (p) => {
      for (const f of ['outputAccountId', 'inputAccountId']) {
        if (!UUID_RE.test(String(p[f] || ''))) throw new Error(`${f} must be a uuid`);
      }
      for (const f of ['startDate', 'endDate']) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p[f] || '').slice(0, 10))) throw new Error(`${f} must be YYYY-MM-DD`);
      }
    },
  });

  // ── Fixed-asset register reads (Phase 6 RPC tranche) ─────────────────────
  // Session-derived company; the renderer fallback (adapter) serves
  // PGlite/e2e with the identical SQL. Posting paths stay renderer-composed
  // through the guarded transaction channel, like POS checkout.

  // assets.summary — whole-register aggregates for the KPI cards.
  registerRpc('assets.summary', {
    paramCount: 4,
    compose: (p, session) => ({
      sql: `SELECT
              COUNT(*)::int AS total_count,
              COUNT(*) FILTER (WHERE status = 'active')::int AS active_count,
              COUNT(*) FILTER (WHERE status = 'disposed')::int AS disposed_count,
              COUNT(*) FILTER (WHERE status = 'active' AND cost - salvage_value > 0.005
                                 AND accumulated_depreciation >= cost - salvage_value - 0.005)::int AS fully_count,
              COUNT(*) FILTER (WHERE status = 'active' AND warranty_expiry IS NOT NULL
                                 AND warranty_expiry >= $2::date AND warranty_expiry <= $3::date)::int AS warranty_soon,
              COALESCE(SUM(cost), 0) AS cost_total,
              COALESCE(SUM(accumulated_depreciation), 0) AS acc_total,
              COALESCE(SUM(CASE WHEN status = 'disposed' THEN 0 ELSE cost - accumulated_depreciation END), 0) AS nbv_total
            FROM fixed_assets
           WHERE company_id = $1::uuid AND ($4::varchar IS NULL OR status = $4::varchar)`,
      params: [
        session.user.companyId,
        String(p.today || ''),
        String(p.in30Days || ''),
        p.status ? String(p.status) : null,
      ],
    }),
    validate: (p) => {
      for (const f of ['today', 'in30Days']) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p[f] || ''))) throw new Error(`${f} must be YYYY-MM-DD`);
      }
      if (p.status !== undefined && p.status !== null && !['active', 'disposed'].includes(String(p.status))) {
        throw new Error('status must be active or disposed');
      }
    },
  });

  // assets.registerTotals — active-register cost/accumulated sums (reconciliation leg 1).
  registerRpc('assets.registerTotals', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT COALESCE(SUM(cost), 0) AS cost_total, COALESCE(SUM(accumulated_depreciation), 0) AS acc_total
              FROM fixed_assets WHERE company_id = $1::uuid AND status = 'active'`,
      params: [session.user.companyId],
    }),
  });

  // assets.controlLegs — posted GL movement on the two control accounts (leg 2).
  registerRpc('assets.controlLegs', {
    paramCount: 3,
    compose: (p, session) => ({
      sql: `SELECT je.account_id, COALESCE(SUM(je.debit), 0) AS dr, COALESCE(SUM(je.credit), 0) AS cr
              FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id
             WHERE je.company_id = $1::uuid AND je.account_id IN ($2::uuid, $3::uuid) AND t.status = 'posted' AND t.deleted_at IS NULL
             GROUP BY je.account_id`,
      params: [
        session.user.companyId,
        String(p.fixedAssetsAccountId || ''),
        String(p.accumulatedAccountId || ''),
      ],
    }),
    validate: (p) => {
      for (const f of ['fixedAssetsAccountId', 'accumulatedAccountId']) {
        if (!UUID_RE.test(String(p[f] || ''))) throw new Error(`${f} must be a uuid`);
      }
    },
  });

  // assets.forecastRows — active basis rows; the forecast math stays in the renderer.
  registerRpc('assets.forecastRows', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT cost, salvage_value, useful_life_months, method, purchase_date, accumulated_depreciation
              FROM fixed_assets WHERE company_id = $1::uuid AND status = 'active'`,
      params: [session.user.companyId],
    }),
  });

  // assets.listRows — full register list ordered by code.
  registerRpc('assets.listRows', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT * FROM fixed_assets WHERE company_id = $1::uuid ORDER BY code`,
      params: [session.user.companyId],
    }),
  });

  // assets.byId — one asset by id, company from the session.
  registerRpc('assets.byId', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT * FROM fixed_assets WHERE id = $2::uuid AND company_id = $1::uuid`,
      params: [session.user.companyId, String(p.id || '')],
    }),
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  // Phase-57: asset update/delete mutations (dynamic SET allow-list
  // mirrors the renderer's field list; updated_by from the session).
  registerRpc('assets.updateFixedAsset', {
    paramCount: null,
    compose: (p, session) => {
      const data = (p && typeof p.data === 'object' && p.data) ? p.data : {};
      const values = [session.user.companyId];
      const fields = [];
      let idx = 2;
      const pushField = (present, sql, val) => {
        if (present) { fields.push(`${sql} = $${idx++}`); values.push(val); }
      };
      pushField(data.nameAr !== undefined, 'name_ar', data.nameAr);
      pushField(data.nameEn !== undefined, 'name_en', data.nameEn || null);
      pushField(data.category !== undefined, 'category', data.category || null);
      if (data.purchaseDate !== undefined) { fields.push(`purchase_date = $${idx++}::date`); values.push(data.purchaseDate); }
      if (data.salvageValue !== undefined) { fields.push(`salvage_value = $${idx++}::numeric`); values.push(data.salvageValue); }
      pushField(data.usefulLifeMonths !== undefined, 'useful_life_months', data.usefulLifeMonths);
      pushField(data.method !== undefined, 'method', data.method);
      pushField(data.location !== undefined, 'location', data.location || null);
      pushField(data.custodian !== undefined, 'custodian', data.custodian || null);
      pushField(data.serialNumber !== undefined, 'serial_number', data.serialNumber || null);
      if (data.warrantyExpiry !== undefined) { fields.push(`warranty_expiry = $${idx++}::date`); values.push(data.warrantyExpiry || null); }
      pushField(data.notes !== undefined, 'notes', data.notes || null);
      fields.push('updated_at = NOW()');
      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(session.user.id);
      values.push(String(p.id));
      return {
        sql: `UPDATE fixed_assets SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $1::uuid`,
        params: values,
      };
    },
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  registerRpc('assets.deleteFixedAsset', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `DELETE FROM fixed_assets WHERE id = $2::uuid AND company_id = $1::uuid`,
      params: [session.user.companyId, String(p.id)],
    }),
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  // assets.previewRows — active assets purchased on/before the run date.
  registerRpc('assets.previewRows', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT * FROM fixed_assets WHERE company_id = $1::uuid AND status = 'active' AND purchase_date <= $2::date ORDER BY code`,
      params: [session.user.companyId, String(p.asOf || '')],
    }),
    validate: (p) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.asOf || ''))) throw new Error('asOf must be YYYY-MM-DD');
    },
  });

  // assets.previewRefs — which of this month's DEP- references already posted.
  registerRpc('assets.previewRefs', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT reference FROM transactions WHERE company_id = $1::uuid AND reference = ANY($2::text[])`,
      params: [session.user.companyId, Array.isArray(p.references) ? p.references.map(String) : []],
    }),
    validate: (p) => {
      if (!Array.isArray(p.references) || p.references.length > 5000 || p.references.some((r) => typeof r !== 'string' || r.length > 200)) {
        throw new Error('references must be an array of short strings');
      }
    },
  });

  // Shared WHERE builder for the paginated register (count + rows channels
  // must filter identically or the pager lies about the total).
  const assetsPageWhere = (p, session) => {
    const params = [session.user.companyId];
    const conditions = ['company_id = $1::uuid'];
    if (p.status) {
      params.push(String(p.status));
      conditions.push(`status = $${params.length}`);
    }
    const search = String(p.search || '').trim();
    if (search) {
      params.push(`%${search}%`);
      const s = `$${params.length}`;
      conditions.push(`(code ILIKE ${s} OR name_ar ILIKE ${s} OR name_en ILIKE ${s} OR custodian ILIKE ${s} OR serial_number ILIKE ${s} OR location ILIKE ${s})`);
    }
    return { where: conditions.join(' AND '), params };
  };
  const validateAssetsPage = (p) => {
    if (p.status !== undefined && p.status !== null && !['active', 'disposed'].includes(String(p.status))) {
      throw new Error('status must be active or disposed');
    }
    if (p.search !== undefined && p.search !== null && (typeof p.search !== 'string' || p.search.length > 100)) {
      throw new Error('search must be a short string');
    }
  };

  registerRpc('assets.paginatedCount', {
    paramCount: null,
    compose: (p, session) => {
      const { where, params } = assetsPageWhere(p, session);
      return {
        sql: `SELECT COUNT(*)::int AS total FROM fixed_assets WHERE ${where}`,
        params,
      };
    },
    validate: validateAssetsPage,
  });

  registerRpc('assets.paginatedRows', {
    paramCount: null,
    compose: (p, session) => {
      const { where, params } = assetsPageWhere(p, session);
      const pageSize = Math.max(1, Math.min(500, Math.floor(Number(p.pageSize) || 25)));
      const page = Math.max(1, Math.floor(Number(p.page) || 1));
      const offset = (page - 1) * pageSize;
      params.push(pageSize, offset);
      // Count LEFT JOIN LATERAL page ON true (pagedTotalGate contract): the
      // total survives an out-of-range page, unlike a window-count total
      // which attaches to the first row and vanishes with it.
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count FROM fixed_assets WHERE ${where}) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (SELECT * FROM fixed_assets WHERE ${where} ORDER BY code LIMIT $${params.length - 1} OFFSET $${params.length}) _p
                ) pg ON true`,
        params,
      };
    },
    validate: validateAssetsPage,
  });

  // accounting.closeChecklistCore — one aggregate row behind the fiscal-close
  // checklist: trial-balance diff, draft count, open sub-period count and
  // overlapping open tax periods. Company/year/dates are session-validated
  // scalars; the $1..$4 slots are fixed.
  registerRpc('accounting.closeChecklistCore', {
    paramCount: 4,
    compose: (p, session) => ({
      sql: `SELECT
              COALESCE((SELECT SUM(je.debit - je.credit)
                          FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id
                         WHERE je.company_id = $1::uuid AND t.status = 'posted' AND t.deleted_at IS NULL
                           AND t.date >= $2::date AND t.date < ($3::date + INTERVAL '1 day')), 0) AS diff,
              (SELECT COUNT(*)::int FROM transactions
                WHERE company_id = $1::uuid AND status = 'draft' AND deleted_at IS NULL
                  AND date >= $2::date AND date < ($3::date + INTERVAL '1 day')) AS draft_count,
              (SELECT COUNT(*)::int FROM accounting_periods
                WHERE company_id = $1::uuid AND year = $4 AND period_type <> 'annual' AND status <> 'closed') AS sub_count,
              (SELECT COUNT(*)::int FROM tax_periods
                WHERE company_id = $1::uuid AND start_date <= $3::date AND end_date >= $2::date AND status = 'open') AS tax_count`,
      params: [
        session.user.companyId,
        String(p.startDate || ''),
        String(p.endDate || ''),
        Number(p.year) || 0,
      ],
    }),
    validate: (p) => {
      for (const f of ['startDate', 'endDate']) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p[f] || ''))) throw new Error(`${f} must be YYYY-MM-DD`);
      }
      if (!Number.isInteger(Number(p.year)) || Number(p.year) < 2000 || Number(p.year) > 2100) {
        throw new Error('year must be an integer in 2000-2100');
      }
    },
  });

  // accounting.closeChecklistAssets — active basis rows; the pending-charge
  // math (straight-line + declining switch) stays in the renderer, shared
  // with the PGlite fallback through countPendingDepreciation.
  registerRpc('accounting.closeChecklistAssets', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT cost, salvage_value, useful_life_months, method, purchase_date, accumulated_depreciation
              FROM fixed_assets WHERE company_id = $1::uuid AND status = 'active' AND purchase_date <= $2::date`,
      params: [session.user.companyId, String(p.endDate || '')],
    }),
    validate: (p) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.endDate || ''))) throw new Error('endDate must be YYYY-MM-DD');
    },
  });

  // ── Fiscal-period reads (Phase 7 RPC tranche) ─────────────────────────────
  // Session-derived company. coveringPeriods/list/preview rows are reads the
  // checklist and posting gates share; the guard probes are scalar-keyed so
  // the main process owns the sequencing predicates. MUTATIONS stay on the
  // guarded transaction channel.

  registerRpc('accounting.fiscalYearStart', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT fiscal_year_start FROM companies WHERE id = $1::uuid`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('accounting.coveringPeriods', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT id, company_id, year, period_type, start_date, end_date, status, closed_at
              FROM accounting_periods
             WHERE company_id = $1::uuid AND start_date <= $2::date AND end_date >= $2::date
             ORDER BY (end_date - start_date) ASC, end_date DESC`,
      params: [session.user.companyId, String(p.date || '')],
    }),
    validate: (p) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.date || ''))) throw new Error('date must be YYYY-MM-DD');
    },
  });

  registerRpc('accounting.periodList', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT id, company_id, year, period_type, start_date, end_date, status, closed_at
              FROM accounting_periods WHERE company_id = $1::uuid ORDER BY end_date DESC, year DESC`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('accounting.closePreviewRows', {
    paramCount: 3,
    compose: (p, session) => ({
      sql: `SELECT a.id AS account_id, a.code, a.name_ar AS name, a.type,
              COALESCE(SUM(je.credit - je.debit), 0) AS rev_net,
              COALESCE(SUM(je.debit - je.credit), 0) AS exp_net
         FROM accounts a
         JOIN journal_entries je ON je.account_id = a.id AND je.company_id = $1::uuid
         JOIN transactions t ON t.id = je.transaction_id AND t.status = 'posted' AND t.deleted_at IS NULL
                              AND t.date >= $2::date AND t.date < ($3::date + INTERVAL '1 day')
                              AND t.reference NOT LIKE 'CLS-%'
        WHERE a.company_id = $1::uuid AND a.type IN ('revenue', 'expense')
        GROUP BY a.id, a.code, a.name_ar, a.type
       HAVING ABS(COALESCE(SUM(je.credit - je.debit), 0)) >= 0.005
           OR ABS(COALESCE(SUM(je.debit - je.credit), 0)) >= 0.005
        ORDER BY a.code`,
      params: [session.user.companyId, String(p.startDate || ''), String(p.endDate || '')],
    }),
    validate: (p) => {
      for (const f of ['startDate', 'endDate']) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p[f] || ''))) throw new Error(`${f} must be YYYY-MM-DD`);
      }
    },
  });

  // Sequencing guards, keyed by fiscal year (closeFiscalYear) — one channel,
  // three fixed predicates selected by an allow-listed kind.
  registerRpc('accounting.periodGuard', {
    paramCount: 2,
    compose: (p, session) => {
      const kind = String(p.kind || '');
      const sql = kind === 'laterClosed'
        ? `SELECT year FROM accounting_periods WHERE company_id = $1::uuid AND year > $2 AND status = 'closed' LIMIT 1`
        : kind === 'earlierOpen'
          ? `SELECT year FROM accounting_periods WHERE company_id = $1::uuid AND year < $2 AND status <> 'closed' ORDER BY year ASC LIMIT 1`
          : `SELECT id, status FROM accounting_periods WHERE company_id = $1::uuid AND year = $2 AND period_type <> 'annual' AND status = 'open' LIMIT 1`;
      return {
        sql,
        params: [session.user.companyId, Number(p.year) || 0],
      };
    },
    validate: (p) => {
      if (!['laterClosed', 'earlierOpen', 'openSubperiod'].includes(String(p.kind || ''))) {
        throw new Error('kind must be laterClosed, earlierOpen or openSubperiod');
      }
      if (!Number.isInteger(Number(p.year)) || Number(p.year) < 2000 || Number(p.year) > 2100) {
        throw new Error('year must be an integer in 2000-2100');
      }
    },
  });

  // Sequencing guards keyed by end_date (sub-period close/reopen).
  registerRpc('accounting.periodGuardByEnd', {
    paramCount: 2,
    compose: (p, session) => {
      const kind = String(p.kind || '');
      const sql = kind === 'earlierOpenByEnd'
        ? `SELECT end_date FROM accounting_periods WHERE company_id = $1::uuid AND end_date < $2::date AND status = 'open' LIMIT 1`
        : `SELECT end_date FROM accounting_periods WHERE company_id = $1::uuid AND end_date > $2::date AND status = 'closed' LIMIT 1`;
      return {
        sql,
        params: [session.user.companyId, String(p.endDate || '')],
      };
    },
    validate: (p) => {
      if (!['earlierOpenByEnd', 'laterClosedByEnd'].includes(String(p.kind || ''))) {
        throw new Error('kind must be earlierOpenByEnd or laterClosedByEnd');
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.endDate || ''))) throw new Error('endDate must be YYYY-MM-DD');
    },
  });

  // Phase-56: period mutations (open/generate upsert + close/reopen flips)
  // — completes the yearEnd migration; the renderer fallback statements
  // stay for PGlite/e2e only.
  registerRpc('accounting.periodUpsert', {
    paramCount: 5,
    compose: (p, session) => ({
      sql: `INSERT INTO accounting_periods (company_id, year, period_type, start_date, end_date, status)
             VALUES ($1::uuid, $2, $3, $4::date, $5::date, 'open')
             ON CONFLICT (company_id, start_date, end_date) DO UPDATE SET updated_at = NOW()
             RETURNING id, company_id, year, period_type, start_date, end_date, status, closed_at`,
      params: [session.user.companyId, Number(p.year), String(p.periodType), String(p.startDate), String(p.endDate)],
    }),
    validate: (p) => {
      if (!Number.isInteger(Number(p.year)) || Number(p.year) < 2000 || Number(p.year) > 2100) throw new Error('year must be an integer in 2000-2100');
      if (!['annual', 'monthly', 'quarterly', 'half'].includes(String(p.periodType || ''))) throw new Error('periodType must be annual|monthly|quarterly|half');
      for (const f of ['startDate', 'endDate']) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p[f] || ''))) throw new Error(`${f} must be YYYY-MM-DD`);
      }
    },
  });

  registerRpc('accounting.periodById', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT id, year, period_type, start_date, end_date, status
              FROM accounting_periods WHERE id = $2::uuid AND company_id = $1::uuid`,
      params: [session.user.companyId, String(p.id)],
    }),
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  registerRpc('accounting.setPeriodStatus', {
    paramCount: 3,
    compose: (p, session) => ({
      sql: `UPDATE accounting_periods SET status = $2, closed_at = NOW(), updated_at = NOW()
             WHERE id = $3::uuid AND company_id = $1::uuid
               AND (status = 'open' OR (status = 'soft_closed' AND $2 = 'closed'))`,
      params: [session.user.companyId, String(p.status), String(p.id)],
    }),
    validate: (p) => {
      if (!['soft_closed', 'closed'].includes(String(p.status || ''))) throw new Error('status must be soft_closed|closed');
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  registerRpc('accounting.reopenPeriodStatus', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `UPDATE accounting_periods SET status = 'open', closed_at = NULL, updated_at = NOW()
             WHERE id = $2::uuid AND company_id = $1::uuid AND status <> 'open'`,
      params: [session.user.companyId, String(p.id)],
    }),
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
  });

  // ── Pre-write reads for close/dispose/delete (Phase 8 RPC tranche) ───────
  // Session-derived company; these are read-only probes that gate the
  // guarded transaction channel (CLS journal, disposal, delete reversal).

  registerRpc('accounting.txByReference', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT id FROM transactions WHERE company_id = $1::uuid AND reference = $2 LIMIT 1`,
      params: [session.user.companyId, String(p.reference || '')],
    }),
    validate: (p) => {
      const r = String(p.reference || '');
      if (!r || r.length > 200) throw new Error('reference must be a short string');
    },
  });

  // Phase-92: reversal probes — voucher row (kind picks the table from
  // a whitelist, never caller SQL) and posted legs by JE reference.
  registerRpc('accounting.getVoucherById', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (p.kind !== 'receipt' && p.kind !== 'payment') throw new Error('kind must be receipt or payment');
    },
    compose: (p, session) => ({
      sql: `SELECT * FROM ${p.kind === 'payment' ? 'payment_vouchers' : 'receipt_vouchers'} WHERE id = $1::uuid AND company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('accounting.getLegsByReference', {
    paramCount: 2,
    validate: (p) => {
      const r = String(p.reference || '');
      if (!r || r.length > 200) throw new Error('reference must be a short string');
    },
    compose: (p, session) => ({
      sql: `SELECT je.account_id, je.debit, je.credit, je.memo
              FROM journal_entries je
              JOIN transactions t ON t.id = je.transaction_id
             WHERE t.company_id = $1::uuid AND t.reference = $2 AND t.status = 'posted'
             ORDER BY je.id`,
      params: [session.user.companyId, String(p.reference || '')],
    }),
  });

  registerRpc('accounting.clsLegs', {
    paramCount: 3,
    compose: (p, session) => ({
      sql: `SELECT je.account_id, COALESCE(SUM(je.debit), 0) AS dr, COALESCE(SUM(je.credit), 0) AS cr
              FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id
             WHERE je.company_id = $1::uuid AND t.status = 'posted' AND t.deleted_at IS NULL
               AND (t.reference = $2 OR t.reference LIKE $3)
             GROUP BY je.account_id`,
      params: [session.user.companyId, String(p.reference || ''), `${String(p.reference || '')}-%`],
    }),
    validate: (p) => {
      const r = String(p.reference || '');
      if (!r || r.length > 200) throw new Error('reference must be a short string');
    },
  });

  registerRpc('accounting.clsRefs', {
    paramCount: 3,
    compose: (p, session) => ({
      sql: `SELECT reference FROM transactions WHERE company_id = $1::uuid AND (reference = $2 OR reference LIKE $3)`,
      params: [session.user.companyId, String(p.reference || ''), `${String(p.reference || '')}-%`],
    }),
    validate: (p) => {
      const r = String(p.reference || '');
      if (!r || r.length > 200) throw new Error('reference must be a short string');
    },
  });

  registerRpc('accounting.annualPeriodStatus', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT status FROM accounting_periods WHERE company_id = $1::uuid AND year = $2`,
      params: [session.user.companyId, Number(p.year) || 0],
    }),
    validate: (p) => {
      if (!Number.isInteger(Number(p.year)) || Number(p.year) < 2000 || Number(p.year) > 2100) {
        throw new Error('year must be an integer in 2000-2100');
      }
    },
  });

  registerRpc('accounting.closedAnnualPeriodId', {
    paramCount: 3,
    compose: (p, session) => ({
      sql: `SELECT id FROM accounting_periods
             WHERE company_id = $1::uuid AND start_date = $2::date AND end_date = $3::date AND status = 'closed'`,
      params: [session.user.companyId, String(p.startDate || ''), String(p.endDate || '')],
    }),
    validate: (p) => {
      for (const f of ['startDate', 'endDate']) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p[f] || ''))) throw new Error(`${f} must be YYYY-MM-DD`);
      }
    },
  });

  registerRpc('assets.txByReference', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT id FROM transactions WHERE company_id = $1::uuid AND reference = $2 LIMIT 1`,
      params: [session.user.companyId, String(p.reference || '')],
    }),
    validate: (p) => {
      const r = String(p.reference || '');
      if (!r || r.length > 200) throw new Error('reference must be a short string');
    },
  });

  registerRpc('assets.txLegs', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT account_id, debit, credit, memo FROM journal_entries WHERE transaction_id = $2::uuid AND company_id = $1::uuid ORDER BY debit DESC`,
      params: [session.user.companyId, String(p.transactionId || '')],
    }),
    validate: (p) => {
      if (!UUID_RE.test(String(p.transactionId || ''))) throw new Error('transactionId must be a uuid');
    },
  });

  // core.getDefaultAccountId — resolve a posting account for the session company.
  // 36 call sites across ten files funnel through this one function, so the
  // single raw SELECT here was the whole dependency for every posting path.
  // Read-only, and default_accounts is readAny, so no explicit permission.
  registerRpc('core.getDefaultAccountId', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT account_id FROM default_accounts WHERE company_id = $1::uuid AND function_key = $2`,
      params: [session.user.companyId, String(p.functionKey || '')],
    }),
    validate: (p) => {
      if (!/^default_[a-z][a-z0-9_]*$/.test(String(p.functionKey || ''))) throw new Error('functionKey must be a default_* key');
    },
  });

  // core.findAccountByCode — the account behind a hardcoded code, with the
  // legacy name-pattern fallback. The patterns travel from the renderer
  // (journalEntryGenerator owns that map) so there is no second copy to drift;
  // main only executes. An exact code match outranks a name match.
  registerRpc('core.findAccountByCode', {
    paramCount: 3,
    compose: (p, session) => ({
      sql: `SELECT id FROM accounts
             WHERE company_id = $1::uuid
               AND (code = $2 OR name_ar SIMILAR TO ANY($3::text[]) OR name_en SIMILAR TO ANY($3::text[]))
             ORDER BY (code = $2) DESC
             LIMIT 1`,
      params: [
        session.user.companyId,
        String(p.code || ''),
        (Array.isArray(p.namePatterns) ? p.namePatterns : []).map((x) => String(x)),
      ],
    }),
    validate: (p) => {
      if (!p.code) throw new Error('code is required');
      const patterns = Array.isArray(p.namePatterns) ? p.namePatterns : [];
      if (patterns.length > 6) throw new Error('at most 6 name patterns');
    },
  });

  // core.getCompany — zero-param; id comes from the session.
  registerRpc('core.getCompany', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM companies WHERE id = $1',
      params: [session.user.companyId],
    }),
  });

  // core.updateCompany — payload carries only mutable profile fields;
  // the WHERE clause uses the session company id (payload.id is ignored)
  // and `updated_by` is derived from the session (renderer value ignored).
  registerRpc('core.updateCompany', {
    permission: 'settings.edit',
    paramCount: 14,
    validate: (p) => {
      if (!p.name) throw new Error('name required');
    },
    compose: (p, session) => ({
      // P1 fix: COALESCE every optional column. The old full-column SET
      // nulled address/phone/email/tax_number (and forced decimal_places
      // = 2, calendar = gregorian) whenever the caller sent a SPARSE
      // payload — e.g. the AI update_company tool sending only {name}.
      // Sparse updates now preserve; full-record updates behave identically.
      sql: `UPDATE companies SET name = $1, name_en = COALESCE($2, name_en), currency = COALESCE($3, currency),
              tax_number = COALESCE($4, tax_number), address = COALESCE($5, address), phone = COALESCE($6, phone),
              email = COALESCE($7, email), logo_url = COALESCE($8, logo_url), date_format = COALESCE($9, date_format),
              decimal_places = COALESCE($10::numeric, decimal_places), calendar = COALESCE($11, calendar),
              fiscal_year_start = COALESCE($12::date, fiscal_year_start),
              updated_by = $13, updated_at = NOW() WHERE id = $14::uuid`,
      params: [
        String(p.name || ''),
        p.nameEn ?? null,
        p.currency ?? null,
        p.taxNumber ?? null,
        p.address ?? null,
        p.phone ?? null,
        p.email ?? null,
        p.logoUrl ?? null,
        p.dateFormat ?? null,
        p.decimalPlaces ?? 2,
        p.calendar ?? 'gregorian',
        p.fiscalYearStart ?? null,
        session.user.id,
        session.user.companyId,
      ],
    }),
  });

  // ── core settings (Phase 4 slice 6) ───────────────────────────────────
  // All settings queries derive `company_id` from the authenticated session
  // rather than the renderer payload — closing cross-tenant gaps for the
  // currencies, vat_settings, branches, and settings tables. Audit columns
  // (`created_by`/`updated_by`) are likewise session-derived.

  // core.getCurrencies
  registerRpc('core.getCurrencies', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM currencies WHERE company_id = $1 AND is_active = true ORDER BY is_default DESC, code',
      params: [session.user.companyId],
    }),
  });

  // core.createCurrency
  registerRpc('core.createCurrency', {
    permission: 'settings.edit',
    paramCount: 7,
    validate: (p) => {
      if (!p.code || !p.name) throw new Error('code and name required');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO currencies (company_id, code, name, symbol, exchange_rate, is_default, is_active, created_by, updated_by)
            VALUES ($1, $2, $3, $4, $5, $6, true, $7, $7) RETURNING id`,
      params: [
        session.user.companyId,
        String(p.code),
        String(p.name),
        p.symbol ?? null,
        Number(p.exchangeRate ?? 0),
        Boolean(p.isDefault ?? false),
        session.user.id,
      ],
    }),
  });

  // core.updateCurrency
  registerRpc('core.updateCurrency', {
    permission: 'settings.edit',
    paramCount: 9,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
    compose: (p, session) => ({
      sql: `UPDATE currencies SET code = $1, name = $2, symbol = $3, exchange_rate = $4, is_default = $5, is_active = $6, updated_by = $7, updated_at = NOW() WHERE id = $8 AND company_id = $9`,
      params: [
        p.code ?? null,
        p.name ?? null,
        p.symbol ?? null,
        p.exchangeRate != null ? Number(p.exchangeRate) : null,
        p.isDefault ?? null,
        p.isActive ?? null,
        session.user.id,
        String(p.id),
        session.user.companyId,
      ],
    }),
  });

  // Phase-95: every currency of the session company incl. inactive
  // rows (core.getCurrencies filters active-only for pickers; the
  // settings page lists all).
  registerRpc('core.getAllCurrencies', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM currencies WHERE company_id = $1',
      params: [session.user.companyId],
    }),
  });

  registerRpc('core.deleteCurrency', {
    permission: 'settings.edit',
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: 'DELETE FROM currencies WHERE id = $1 AND company_id = $2',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // core.getVatSettings
  registerRpc('core.getVatSettings', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM vat_settings WHERE company_id = $1 LIMIT 1',
      params: [session.user.companyId],
    }),
  });

  // core.updateVatSettings
  registerRpc('core.updateVatSettings', {
    permission: 'settings.edit',
    paramCount: 7,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
    compose: (p, session) => ({
      sql: `UPDATE vat_settings SET vat_rate = $1, vat_number = $2, is_inclusive = $3, is_active = $4, updated_by = $5, updated_at = NOW() WHERE id = $6 AND company_id = $7`,
      params: [
        p.vatRate != null ? Number(p.vatRate) : null,
        p.vatNumber ?? null,
        p.isInclusive ?? null,
        p.isActive ?? null,
        session.user.id,
        String(p.id),
        session.user.companyId,
      ],
    }),
  });

  // Phase-96: VAT settings page rows (core.getVatSettings is the
  // single-row picker read; the page lists/creates/updates/deletes).
  registerRpc('core.getAllVatSettings', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM vat_settings WHERE company_id = $1',
      params: [session.user.companyId],
    }),
  });

  registerRpc('core.updateVatSettingRow', {
    permission: 'settings.edit',
    paramCount: 6,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `UPDATE vat_settings SET name = $1, vat_rate = $2, account_id = $3, is_active = $4, updated_at = NOW() WHERE id = $5 AND company_id = $6`,
      params: [
        p.name ?? null,
        p.rate ?? null,
        p.accountId ?? null,
        p.isActive ?? null,
        String(p.id),
        session.user.companyId,
      ],
    }),
  });

  registerRpc('core.insertVatSettingRow', {
    permission: 'settings.edit',
    paramCount: 6,
    validate: (p) => { if (!p.name) throw new Error('name required'); },
    compose: (p, session) => ({
      sql: `INSERT INTO vat_settings (id, company_id, name, vat_rate, account_id, is_active, updated_at) VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      params: [
        randomUUID(),
        session.user.companyId,
        String(p.name),
        p.rate ?? null,
        p.accountId ?? null,
        p.isActive ?? null,
      ],
    }),
  });

  registerRpc('core.deleteVatSetting', {
    permission: 'settings.edit',
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: 'DELETE FROM vat_settings WHERE id = $1 AND company_id = $2',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // core.getBranches
  registerRpc('core.getBranches', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM branches WHERE company_id = $1 AND is_active = true ORDER BY name',
      params: [session.user.companyId],
    }),
  });

  // core.createBranch
  registerRpc('core.createBranch', {
    permission: 'settings.edit',
    paramCount: 5,
    validate: (p) => {
      if (!p.name) throw new Error('name required');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO branches (company_id, name, code, address, is_active, created_by, updated_by)
            VALUES ($1, $2, $3, $4, true, $5, $5) RETURNING id`,
      params: [
        session.user.companyId,
        String(p.name),
        p.code ?? null,
        p.address ?? null,
        session.user.id,
      ],
    }),
  });

  // core.updateBranch
  registerRpc('core.updateBranch', {
    permission: 'settings.edit',
    paramCount: 7,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
    compose: (p, session) => ({
      sql: `UPDATE branches SET name = $1, code = $2, address = $3, is_active = $4, updated_by = $5, updated_at = NOW() WHERE id = $6 AND company_id = $7`,
      params: [
        p.name ?? null,
        p.code ?? null,
        p.address ?? null,
        p.isActive ?? null,
        session.user.id,
        String(p.id),
        session.user.companyId,
      ],
    }),
  });

  // core.getSettings
  registerRpc('core.getSettings', {
    paramCount: null, // 1 or 2 params depending on category filter
    compose: (p, session) => {
      if (p.category) {
        return {
          sql: 'SELECT * FROM settings WHERE company_id = $1 AND category = $2 ORDER BY key',
          params: [session.user.companyId, String(p.category)],
        };
      }
      return {
        sql: 'SELECT * FROM settings WHERE company_id = $1 ORDER BY key',
        params: [session.user.companyId],
      };
    },
  });

  // core.setSetting
  registerRpc('core.setSetting', {
    permission: 'settings.edit',
    paramCount: 4,
    validate: (p) => {
      if (!p.key) throw new Error('key required');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO settings (company_id, key, value, category)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (company_id, key) DO UPDATE SET value = $3, updated_at = NOW()`,
      params: [
        session.user.companyId,
        String(p.key),
        p.value ?? null,
        p.category ?? null,
      ],
    }),
  });

  // core.listDeletedDocuments — the soft-delete register (0018): every
  // flagged document of the session company across the 8 document tables,
  // newest deletion first. Review/control surface: gated like the audit log
  // (settings.audit_log / settings.edit). Document type is an allowlist
  // filter over literal UNION legs — no identifier ever comes from the wire.
  registerRpc('core.listDeletedDocuments', {
    anyOf: ['settings.audit_log', 'settings.edit'],
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT 'transaction'::text AS document_type, id::text AS id, COALESCE(reference, '') AS document_number, date::text AS document_date, total_amount::numeric AS amount, status::text AS status, deleted_at::text AS deleted_at, deleted_by::text AS deleted_by, deleted_reason, created_by::text AS created_by
              FROM transactions WHERE company_id = $1::uuid AND deleted_at IS NOT NULL AND ($2::text IS NULL OR $2 = 'transaction')
             UNION ALL
             SELECT 'receipt_voucher', id::text, voucher_number, date::text, amount::numeric, status::text, deleted_at::text, deleted_by::text, deleted_reason, created_by::text
              FROM receipt_vouchers WHERE company_id = $1::uuid AND deleted_at IS NOT NULL AND ($2::text IS NULL OR $2 = 'receipt_voucher')
             UNION ALL
             SELECT 'payment_voucher', id::text, voucher_number, date::text, amount::numeric, status::text, deleted_at::text, deleted_by::text, deleted_reason, created_by::text
              FROM payment_vouchers WHERE company_id = $1::uuid AND deleted_at IS NOT NULL AND ($2::text IS NULL OR $2 = 'payment_voucher')
             UNION ALL
             SELECT 'sales_invoice', id::text, invoice_number, date::text, total_amount::numeric, status::text, deleted_at::text, deleted_by::text, deleted_reason, created_by::text
              FROM sales_invoices WHERE company_id = $1::uuid AND deleted_at IS NOT NULL AND ($2::text IS NULL OR $2 = 'sales_invoice')
             UNION ALL
             SELECT 'purchase_invoice', id::text, invoice_number, date::text, total_amount::numeric, status::text, deleted_at::text, deleted_by::text, deleted_reason, created_by::text
              FROM purchase_invoices WHERE company_id = $1::uuid AND deleted_at IS NOT NULL AND ($2::text IS NULL OR $2 = 'purchase_invoice')
             UNION ALL
             SELECT 'sales_return', id::text, return_number, date::text, total_amount::numeric, status::text, deleted_at::text, deleted_by::text, deleted_reason, created_by::text
              FROM sales_returns WHERE company_id = $1::uuid AND deleted_at IS NOT NULL AND ($2::text IS NULL OR $2 = 'sales_return')
             UNION ALL
             SELECT 'purchase_return', id::text, return_number, date::text, total_amount::numeric, status::text, deleted_at::text, deleted_by::text, deleted_reason, created_by::text
              FROM purchase_returns WHERE company_id = $1::uuid AND deleted_at IS NOT NULL AND ($2::text IS NULL OR $2 = 'purchase_return')
             UNION ALL
             SELECT 'work_order', id::text, order_number, COALESCE(actual_start_date, planned_start_date, created_at::date)::text, total_cost::numeric, status::text, deleted_at::text, deleted_by::text, deleted_reason, created_by::text
              FROM work_orders WHERE company_id = $1::uuid AND deleted_at IS NOT NULL AND ($2::text IS NULL OR $2 = 'work_order')
             ORDER BY deleted_at DESC LIMIT 500`,
      params: [session.user.companyId, typeof p.documentType === 'string' && p.documentType ? String(p.documentType) : null],
    }),
  });

  // core.restoreDocument — clears the soft-delete flags (0018). The document
  // type allowlist and its delete permission live INSIDE the channel (the
  // gate extracts the literal); the table name comes from this fixed map in
  // the main process, never from the payload. Restoring user is session.
  registerRpc('core.restoreDocument', {
    paramCount: 3,
    validate: (p, session) => {
      const PERMS = {
        transaction: 'accounting.delete',
        receipt_voucher: 'accounting.delete',
        payment_voucher: 'accounting.delete',
        sales_invoice: 'sales.delete',
        purchase_invoice: 'purchases.delete',
        sales_return: 'sales.delete',
        purchase_return: 'purchases.delete',
        work_order: 'manufacturing.delete',
      };
      const perm = PERMS[String(p.documentType || '')];
      if (!perm) throw new Error('Unknown document type');
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!p.reason || String(p.reason).trim().length < 3) throw new Error('Restore reason is required');
      if (!hasPermission(session, perm)) throw new Error('Permission denied');
    },
    compose: (p, session) => {
      const TABLES = {
        transaction: 'transactions',
        receipt_voucher: 'receipt_vouchers',
        payment_voucher: 'payment_vouchers',
        sales_invoice: 'sales_invoices',
        purchase_invoice: 'purchase_invoices',
        sales_return: 'sales_returns',
        purchase_return: 'purchase_returns',
        work_order: 'work_orders',
      };
      const table = TABLES[String(p.documentType)];
      return {
        sql: `UPDATE ${table} SET deleted_at = NULL, deleted_by = NULL, deleted_reason = NULL, updated_by = $3::uuid, updated_at = NOW()
               WHERE id = $1::uuid AND company_id = $2::uuid AND deleted_at IS NOT NULL
              RETURNING id`,
        params: [String(p.id), session.user.companyId, session.user.id],
      };
    },
    mapResult: (rows) => {
      const r = rows && rows[0];
      if (!r || !r.id) throw new Error('Document not found or not deleted');
      return rows;
    },
  });

  // ── crm (Phase 4 slice 7) ────────────────────────────────────────────────
  // All CRM queries derive `company_id` from the authenticated session.
  // The renderer payload carries only the editable fields + filters.
  // Paginated queries use the `($N::type IS NULL OR col = $N)` pattern so
  // the SQL statement is fixed (paramCount matches) regardless of which
  // optional filters the caller passes. Filters are normalised to NULL
  // (not undefined, not empty string) so the `IS NULL` branch fires when
  // the caller omitted them.

  const TEXT_FILTER = (s) => (typeof s === 'string' && s.trim() !== '' ? `%${s.trim()}%` : null);
  const UUID_FILTER = (s) => (typeof s === 'string' && /^[0-9a-fA-F]{8}-/.test(s) ? s : null);

  // ── Leads ──

  // crm.getLeads
  registerRpc('crm.getLeads', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT l.*, u.full_name as assigned_name
              FROM leads l LEFT JOIN users u ON l.assigned_to = u.id
             WHERE l.company_id = $1
             ORDER BY l.created_at DESC`,
      params: [session.user.companyId],
    }),
  });

  // crm.getLeadsPaginated — 6 params (company, status, assignedTo, search, pageSize, offset)
  registerRpc('crm.getLeadsPaginated', {
    paramCount: 6,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const search = TEXT_FILTER(p.search);
      const status = typeof p.status === 'string' && p.status ? p.status : null;
      const assignedTo = UUID_FILTER(p.assignedTo);
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                  FROM (SELECT COUNT(*)::int AS total_count
                          FROM leads l LEFT JOIN users u ON l.assigned_to = u.id
                         WHERE l.company_id = $1
                 AND ($2::text IS NULL OR l.status = $2)
                 AND ($3::uuid IS NULL OR l.assigned_to = $3)
                 AND ($4::text IS NULL OR l.name ILIKE $4 OR l.email ILIKE $4 OR l.phone ILIKE $4)) c
                  LEFT JOIN LATERAL (
                    SELECT * FROM (
                      SELECT l.*, u.full_name as assigned_name
                        FROM leads l LEFT JOIN users u ON l.assigned_to = u.id
                       WHERE l.company_id = $1
                 AND ($2::text IS NULL OR l.status = $2)
                 AND ($3::uuid IS NULL OR l.assigned_to = $3)
                 AND ($4::text IS NULL OR l.name ILIKE $4 OR l.email ILIKE $4 OR l.phone ILIKE $4)
                      ORDER BY l.created_at DESC
                      LIMIT $5 OFFSET $6
                    ) _p
                  ) pg ON true`,
        params: [session.user.companyId, status, assignedTo, search, limit, offset],
      };
    },
  });

  // crm.getLeadById
  registerRpc('crm.getLeadById', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT l.*, u.full_name as assigned_name
              FROM leads l LEFT JOIN users u ON l.assigned_to = u.id
             WHERE l.id = $1 AND l.company_id = $2
             LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // crm.createLead — 12 cols (company, name, phone, email, company_name, source, status, rating, value, assignedTo, notes, created_by)
  registerRpc('crm.createLead', {
    paramCount: 12,
    validate: (p) => { if (!p.name) throw new Error('name required'); },
    compose: (p, session) => ({
      sql: `INSERT INTO leads (company_id, name, phone, email, company, source, status, rating, estimated_value, assigned_to, notes, created_at, created_by, updated_by)
            VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid, $11, NOW(), $12::uuid, $12::uuid)
            RETURNING id`,
      params: [
        session.user.companyId,
        String(p.name),
        p.phone || null,
        p.email || null,
        p.company || null,
        p.source || null,
        p.status || 'new',
        p.rating || 'warm',
        p.estimatedValue != null ? Number(p.estimatedValue) : null,
        UUID_FILTER(p.assignedTo),
        p.notes || null,
        session.user.id,
      ],
    }),
  });

  // crm.updateLead — dynamic SET via composable SQL. `updated_by` always appended.
  registerRpc('crm.updateLead', {
    paramCount: null, // dynamic
    validate: (p) => { if (!p.id) throw new Error('id required'); },
    compose: (p, session) => {
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.name !== undefined) { fields.push(`name = $${idx++}`); values.push(p.name); }
      if (p.phone !== undefined) { fields.push(`phone = $${idx++}`); values.push(p.phone || null); }
      if (p.email !== undefined) { fields.push(`email = $${idx++}`); values.push(p.email || null); }
      if (p.company !== undefined) { fields.push(`company = $${idx++}`); values.push(p.company || null); }
      if (p.source !== undefined) { fields.push(`source = $${idx++}`); values.push(p.source || null); }
      if (p.status !== undefined) { fields.push(`status = $${idx++}`); values.push(p.status); }
      if (p.rating !== undefined) { fields.push(`rating = $${idx++}`); values.push(p.rating); }
      if (p.estimatedValue !== undefined) { fields.push(`estimated_value = $${idx++}`); values.push(p.estimatedValue != null ? Number(p.estimatedValue) : null); }
      if (p.assignedTo !== undefined) { fields.push(`assigned_to = $${idx++}`); values.push(UUID_FILTER(p.assignedTo)); }
      if (p.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(p.notes || null); }
      fields.push(`updated_by = $${idx++}`); values.push(session.user.id);
      fields.push(`updated_at = NOW()`);
      const whereIdx = idx;
      values.push(String(p.id));
      const cidIdx = idx + 1;
      values.push(session.user.companyId);
      const sql = `UPDATE leads SET ${fields.join(', ')} WHERE id = $${whereIdx}::uuid AND company_id = $${cidIdx}::uuid`;
      return { sql, params: values };
    },
  });

  // crm.deleteLead — protected: rejects when the lead still has opportunities,
  // tasks or activities referencing it (accidental history loss guard).
  registerRpc('crm.deleteLead', {
    permission: 'crm.delete',
    paramCount: 2,
    compose: (p, session) => ({
      sql: `WITH refs AS (
              SELECT
                (SELECT COUNT(*)::int FROM opportunities WHERE lead_id = $1::uuid AND company_id = $2::uuid) AS opps,
                (SELECT COUNT(*)::int FROM tasks WHERE lead_id = $1::uuid AND company_id = $2::uuid) AS tasks,
                (SELECT COUNT(*)::int FROM activities WHERE lead_id = $1::uuid AND company_id = $2::uuid) AS acts
            ),
            del AS (
              DELETE FROM leads
               WHERE id = $1::uuid AND company_id = $2::uuid
                 AND (SELECT opps FROM refs) = 0
                 AND (SELECT tasks FROM refs) = 0
                 AND (SELECT acts FROM refs) = 0
              RETURNING id
            )
            SELECT (SELECT opps FROM refs) AS opps,
                   (SELECT tasks FROM refs) AS tasks,
                   (SELECT acts FROM refs) AS acts,
                   (SELECT COUNT(*)::int FROM del) AS deleted`,
      params: [String(p.id), session.user.companyId],
    }),
    mapResult: (rows) => {
      const r = rows && rows[0];
      if (r && Number(r.deleted) === 0) {
        throw new Error(
          `لا يمكن حذف العميل المحتمل: لديه ${r.opps} فرصة و ${r.tasks} مهمة و ${r.acts} نشاط مرتبطة. احذف المراجع أولاً.`
        );
      }
      return rows;
    },
  });

  // crm.convertLeadToCustomer — single atomic CTE. The renderer generates the
  // customer code via document_sequences (unified mechanism across UI/AI)
  // and passes the lead's contact fields it already loaded from getLeadById.
  // The CTE INSERTs a customer referencing them, then UPDATEs the lead status
  // to 'converted', and (optionally) creates a first opportunity — all or
  // nothing.
  registerRpc('crm.convertLeadToCustomer', {
    paramCount: 12,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
      if (!p.name) throw new Error('name required');
    },
    compose: (p, session) => ({
      sql: `WITH lead_check AS (
              SELECT id, name, phone, email, estimated_value, assigned_to
                FROM leads
               WHERE id = $1::uuid AND company_id = $2::uuid AND status <> 'converted'
               LIMIT 1
            ),
            new_customer AS (
              INSERT INTO customers (company_id, code, name, phone, email, address, tax_number, credit_limit, balance, is_active, created_by, updated_by)
              SELECT $2::uuid, $3, $4, $5, $6, $7, $8, $9, 0, true, $12::uuid, $12::uuid
                FROM lead_check
              RETURNING id
            ),
            updated_lead AS (
              UPDATE leads SET status = 'converted', updated_by = $12::uuid, updated_at = NOW()
               WHERE id = $1::uuid AND company_id = $2::uuid
                 AND EXISTS (SELECT 1 FROM lead_check)
              RETURNING id
            ),
            new_opportunity AS (
              INSERT INTO opportunities (company_id, lead_id, customer_id, name, value, stage, probability, assigned_to, created_at, created_by, updated_by)
              SELECT $2::uuid, $1::uuid, nc.id,
                     'فرصة ' || lc.name,
                     COALESCE(lc.estimated_value, 0),
                     'new', 50, lc.assigned_to, NOW(), $12::uuid, $12::uuid
                FROM lead_check lc CROSS JOIN new_customer nc
               WHERE $11::boolean
              RETURNING id
            )
            SELECT nc.id, (SELECT id FROM new_opportunity) AS opportunity_id
              FROM new_customer nc, updated_lead`,
      params: [
        String(p.id),
        session.user.companyId,
        p.customerCode || null,
        String(p.name),
        p.phone || null,
        p.email || null,
        p.address || null,
        p.taxNumber || null,
        p.creditLimit != null ? Number(p.creditLimit) : 0,
        null,
        p.createOpportunity === true,
        session.user.id,
      ],
    }),
  });

  // ── Opportunities ──

  // crm.getOpportunityById — used by the stage-machine guard + AI tools.
  registerRpc('crm.getOpportunityById', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT o.*, u.full_name as assigned_name
              FROM opportunities o LEFT JOIN users u ON o.assigned_to = u.id
             WHERE o.id = $1::uuid AND o.company_id = $2::uuid
             LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // crm.getOpportunities
  registerRpc('crm.getOpportunities', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT o.*, u.full_name as assigned_name
              FROM opportunities o LEFT JOIN users u ON o.assigned_to = u.id
             WHERE o.company_id = $1
             ORDER BY o.created_at DESC`,
      params: [session.user.companyId],
    }),
  });

  // crm.getOpportunitiesPaginated
  registerRpc('crm.getOpportunitiesPaginated', {
    paramCount: 6,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const search = TEXT_FILTER(p.search);
      const stage = typeof p.stage === 'string' && p.stage ? p.stage : null;
      const assignedTo = UUID_FILTER(p.assignedTo);
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                  FROM (SELECT COUNT(*)::int AS total_count
                          FROM opportunities o LEFT JOIN users u ON o.assigned_to = u.id
                         WHERE o.company_id = $1
                 AND ($2::text IS NULL OR o.stage = $2)
                 AND ($3::uuid IS NULL OR o.assigned_to = $3)
                 AND ($4::text IS NULL OR o.name ILIKE $4)) c
                  LEFT JOIN LATERAL (
                    SELECT * FROM (
                      SELECT o.*, u.full_name as assigned_name
                        FROM opportunities o LEFT JOIN users u ON o.assigned_to = u.id
                       WHERE o.company_id = $1
                 AND ($2::text IS NULL OR o.stage = $2)
                 AND ($3::uuid IS NULL OR o.assigned_to = $3)
                 AND ($4::text IS NULL OR o.name ILIKE $4)
                      ORDER BY o.created_at DESC
                      LIMIT $5 OFFSET $6
                    ) _p
                  ) pg ON true`,
        params: [session.user.companyId, stage, assignedTo, search, limit, offset],
      };
    },
  });

  // crm.createOpportunity — 12 cols (company, lead, customer, name, value, stage, probability, expectedDate, assignedTo, notes, created_at, created_by)
  registerRpc('crm.createOpportunity', {
    paramCount: 11,
    validate: (p) => { if (!p.name) throw new Error('name required'); },
    compose: (p, session) => ({
      sql: `INSERT INTO opportunities (company_id, lead_id, customer_id, name, value, stage, probability, expected_close_date, assigned_to, notes, created_at, created_by, updated_by)
            VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9::uuid, $10, NOW(), $11::uuid, $11::uuid)
            RETURNING id`,
      params: [
        session.user.companyId,
        UUID_FILTER(p.leadId),
        UUID_FILTER(p.customerId),
        String(p.name),
        Number(p.value || 0),
        p.stage || 'new',
        p.probability != null ? Number(p.probability) : null,
        p.expectedCloseDate || null,
        UUID_FILTER(p.assignedTo),
        p.notes || null,
        session.user.id,
      ],
    }),
  });

  // crm.updateOpportunity — dynamic SET. The stage-machine legality check
  // happens in the renderer API layer (crm/api.ts) via getOpportunityById
  // BEFORE the RPC call — same rule for UI and AI. The SQL below only
  // implements the mechanical side-effects: reaching won/lost stamps
  // close_date + probability (100/0). Defense-in-depth: terminal stages
  // can never move (the CASE keeps the old stage when the request tries).
  registerRpc('crm.updateOpportunity', {
    paramCount: null,
    validate: (p) => { if (!p.id) throw new Error('id required'); },
    compose: (p, session) => {
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.name !== undefined) { fields.push(`name = $${idx++}`); values.push(p.name); }
      if (p.value !== undefined) { fields.push(`value = $${idx++}`); values.push(Number(p.value)); }
      if (p.stage !== undefined) {
        const stageIdx = idx++;
        fields.push(`stage = CASE
            WHEN o.stage IN ('won', 'lost') THEN o.stage
            WHEN $${stageIdx}::text = 'won' OR $${stageIdx}::text = 'lost' THEN $${stageIdx}::text
            ELSE $${stageIdx}::text
          END`);
        values.push(String(p.stage));
        fields.push(`close_date = CASE
            WHEN o.stage IN ('won', 'lost') THEN o.close_date
            WHEN $${stageIdx}::text IN ('won', 'lost') THEN CURRENT_DATE
            ELSE o.close_date
          END`);
        fields.push(`probability = CASE
            WHEN o.stage IN ('won', 'lost') THEN o.probability
            WHEN $${stageIdx}::text = 'won' THEN 100
            WHEN $${stageIdx}::text = 'lost' THEN 0
            WHEN o.stage = $${stageIdx}::text AND $${idx}::int IS NOT NULL THEN $${idx}::int
            WHEN o.stage = $${stageIdx}::text THEN o.probability
            ELSE $${idx}::int
          END`);
        values.push(p.probability != null ? Number(p.probability) : null);
      } else if (p.probability !== undefined) {
        fields.push(`probability = $${idx++}::int`);
        values.push(p.probability != null ? Number(p.probability) : null);
      }
      if (p.expectedCloseDate !== undefined) { fields.push(`expected_close_date = $${idx++}`); values.push(p.expectedCloseDate || null); }
      if (p.leadId !== undefined) { fields.push(`lead_id = $${idx++}`); values.push(UUID_FILTER(p.leadId)); }
      if (p.customerId !== undefined) { fields.push(`customer_id = $${idx++}`); values.push(UUID_FILTER(p.customerId)); }
      if (p.assignedTo !== undefined) { fields.push(`assigned_to = $${idx++}`); values.push(UUID_FILTER(p.assignedTo)); }
      if (p.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(p.notes || null); }
      fields.push(`updated_by = $${idx++}::uuid`); values.push(session.user.id);
      fields.push(`updated_at = NOW()`);
      const whereIdx = idx; values.push(String(p.id));
      const cidIdx = idx + 1; values.push(session.user.companyId);
      const sql = `UPDATE opportunities o SET ${fields.join(', ')}
                     WHERE o.id = $${whereIdx}::uuid AND o.company_id = $${cidIdx}::uuid
                RETURNING o.stage, o.close_date`;
      return { sql, params: values };
    },
  });

  // crm.deleteOpportunity
  registerRpc('crm.deleteOpportunity', {
    permission: 'crm.delete',
    paramCount: 2,
    compose: (p, session) => ({
      sql: 'DELETE FROM opportunities WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // ── Tasks ──

  // crm.getTasks
  registerRpc('crm.getTasks', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT t.*, u.full_name as assigned_name
              FROM tasks t LEFT JOIN users u ON t.assigned_to = u.id
             WHERE t.company_id = $1
             ORDER BY t.due_date ASC`,
      params: [session.user.companyId],
    }),
  });

  // crm.getTasksPaginated
  registerRpc('crm.getTasksPaginated', {
    paramCount: 6,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const search = TEXT_FILTER(p.search);
      const status = typeof p.status === 'string' && p.status ? p.status : null;
      const priority = typeof p.priority === 'string' && p.priority ? p.priority : null;
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                  FROM (SELECT COUNT(*)::int AS total_count
                          FROM tasks t LEFT JOIN users u ON t.assigned_to = u.id
                         WHERE t.company_id = $1
                 AND ($2::text IS NULL OR t.status = $2)
                 AND ($3::text IS NULL OR t.priority = $3)
                 AND ($4::text IS NULL OR t.title ILIKE $4 OR t.description ILIKE $4)) c
                  LEFT JOIN LATERAL (
                    SELECT * FROM (
                      SELECT t.*, u.full_name as assigned_name
                        FROM tasks t LEFT JOIN users u ON t.assigned_to = u.id
                       WHERE t.company_id = $1
                 AND ($2::text IS NULL OR t.status = $2)
                 AND ($3::text IS NULL OR t.priority = $3)
                 AND ($4::text IS NULL OR t.title ILIKE $4 OR t.description ILIKE $4)
                      ORDER BY t.due_date ASC
                      LIMIT $5 OFFSET $6
                    ) _p
                  ) pg ON true`,
        params: [session.user.companyId, status, priority, search, limit, offset],
      };
    },
  });

  // crm.createTask — 12 cols
  registerRpc('crm.createTask', {
    paramCount: 11,
    validate: (p) => { if (!p.title) throw new Error('title required'); },
    compose: (p, session) => ({
      sql: `INSERT INTO tasks (company_id, opportunity_id, lead_id, customer_id, title, description, due_date, priority, status, assigned_to, created_at, created_by, updated_by)
            VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7::date, $8, $9, $10::uuid, NOW(), $11::uuid, $11::uuid)
            RETURNING id`,
      params: [
        session.user.companyId,
        UUID_FILTER(p.opportunityId),
        UUID_FILTER(p.leadId),
        UUID_FILTER(p.customerId),
        String(p.title),
        p.description || null,
        p.dueDate || null,
        p.priority || 'medium',
        p.status || 'pending',
        UUID_FILTER(p.assignedTo),
        session.user.id,
      ],
    }),
  });

  // crm.updateTask — dynamic SET
  registerRpc('crm.updateTask', {
    paramCount: null,
    validate: (p) => { if (!p.id) throw new Error('id required'); },
    compose: (p, session) => {
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.title !== undefined) { fields.push(`title = $${idx++}`); values.push(p.title); }
      if (p.description !== undefined) { fields.push(`description = $${idx++}`); values.push(p.description || null); }
      if (p.dueDate !== undefined) { fields.push(`due_date = $${idx++}`); values.push(p.dueDate || null); }
      if (p.priority !== undefined) { fields.push(`priority = $${idx++}`); values.push(p.priority); }
      if (p.status !== undefined) { fields.push(`status = $${idx++}`); values.push(p.status); }
      if (p.opportunityId !== undefined) { fields.push(`opportunity_id = $${idx++}`); values.push(UUID_FILTER(p.opportunityId)); }
      if (p.leadId !== undefined) { fields.push(`lead_id = $${idx++}`); values.push(UUID_FILTER(p.leadId)); }
      if (p.customerId !== undefined) { fields.push(`customer_id = $${idx++}`); values.push(UUID_FILTER(p.customerId)); }
      if (p.assignedTo !== undefined) { fields.push(`assigned_to = $${idx++}`); values.push(UUID_FILTER(p.assignedTo)); }
      fields.push(`updated_by = $${idx++}`); values.push(session.user.id);
      fields.push(`updated_at = NOW()`);
      const whereIdx = idx; values.push(String(p.id));
      const cidIdx = idx + 1; values.push(session.user.companyId);
      const sql = `UPDATE tasks SET ${fields.join(', ')} WHERE id = $${whereIdx}::uuid AND company_id = $${cidIdx}::uuid`;
      return { sql, params: values };
    },
  });

  // crm.deleteTask
  registerRpc('crm.deleteTask', {
    permission: 'crm.delete',
    paramCount: 2,
    compose: (p, session) => ({
      sql: 'DELETE FROM tasks WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // ── Activities ──

  // crm.getActivities
  registerRpc('crm.getActivities', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT a.*, u.full_name as assigned_name
              FROM activities a LEFT JOIN users u ON a.assigned_to = u.id
             WHERE a.company_id = $1
             ORDER BY a.activity_date DESC`,
      params: [session.user.companyId],
    }),
  });

  // crm.getActivitiesPaginated
  registerRpc('crm.getActivitiesPaginated', {
    paramCount: 6,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const type = typeof p.type === 'string' && p.type ? p.type : null;
      const assignedTo = UUID_FILTER(p.assignedTo);
      const search = TEXT_FILTER(p.search);
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                  FROM (SELECT COUNT(*)::int AS total_count
                          FROM activities a LEFT JOIN users u ON a.assigned_to = u.id
                         WHERE a.company_id = $1
                 AND ($2::text IS NULL OR a.type = $2)
                 AND ($3::uuid IS NULL OR a.assigned_to = $3)
                 AND ($4::text IS NULL OR a.subject ILIKE $4)) c
                  LEFT JOIN LATERAL (
                    SELECT * FROM (
                      SELECT a.*, u.full_name as assigned_name
                        FROM activities a LEFT JOIN users u ON a.assigned_to = u.id
                       WHERE a.company_id = $1
                 AND ($2::text IS NULL OR a.type = $2)
                 AND ($3::uuid IS NULL OR a.assigned_to = $3)
                 AND ($4::text IS NULL OR a.subject ILIKE $4)
                      ORDER BY a.activity_date DESC
                      LIMIT $5 OFFSET $6
                    ) _p
                  ) pg ON true`,
        params: [session.user.companyId, type, assignedTo, search, limit, offset],
      };
    },
  });

  // crm.createActivity — CTE: INSERT activity + atomically stamp lead last_contacted_at
  registerRpc('crm.createActivity', {
    paramCount: 11,
    validate: (p) => {
      if (!p.type) throw new Error('type required');
      if (!p.subject) throw new Error('subject required');
    },
    compose: (p, session) => ({
      sql: `WITH new_activity AS (
              INSERT INTO activities (company_id, lead_id, opportunity_id, customer_id, type, subject, description, activity_date, duration_minutes, assigned_to, created_at, created_by, updated_by)
              VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10::uuid, NOW(), $11::uuid, $11::uuid)
              RETURNING id
            ),
            touched_lead AS (
              UPDATE leads SET last_contacted_at = $8, updated_at = NOW()
               WHERE id = $2::uuid AND company_id = $1::uuid
              RETURNING id
            )
            SELECT id FROM new_activity`,
      params: [
        session.user.companyId,
        UUID_FILTER(p.leadId),
        UUID_FILTER(p.opportunityId),
        UUID_FILTER(p.customerId),
        String(p.type),
        String(p.subject),
        p.description || null,
        p.activityDate || null,
        p.durationMinutes != null ? Number(p.durationMinutes) : null,
        UUID_FILTER(p.assignedTo),
        session.user.id,
      ],
    }),
  });

  // crm.updateActivity — dynamic SET
  registerRpc('crm.updateActivity', {
    paramCount: null,
    validate: (p) => { if (!p.id) throw new Error('id required'); },
    compose: (p, session) => {
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.type !== undefined) { fields.push(`type = $${idx++}`); values.push(p.type); }
      if (p.subject !== undefined) { fields.push(`subject = $${idx++}`); values.push(p.subject); }
      if (p.description !== undefined) { fields.push(`description = $${idx++}`); values.push(p.description || null); }
      if (p.activityDate !== undefined) { fields.push(`activity_date = $${idx++}`); values.push(p.activityDate || null); }
      if (p.durationMinutes !== undefined) { fields.push(`duration_minutes = $${idx++}`); values.push(p.durationMinutes != null ? Number(p.durationMinutes) : null); }
      if (p.leadId !== undefined) { fields.push(`lead_id = $${idx++}`); values.push(UUID_FILTER(p.leadId)); }
      if (p.opportunityId !== undefined) { fields.push(`opportunity_id = $${idx++}`); values.push(UUID_FILTER(p.opportunityId)); }
      if (p.customerId !== undefined) { fields.push(`customer_id = $${idx++}`); values.push(UUID_FILTER(p.customerId)); }
      if (p.assignedTo !== undefined) { fields.push(`assigned_to = $${idx++}`); values.push(UUID_FILTER(p.assignedTo)); }
      fields.push(`updated_by = $${idx++}`); values.push(session.user.id);
      fields.push(`updated_at = NOW()`);
      const whereIdx = idx; values.push(String(p.id));
      const cidIdx = idx + 1; values.push(session.user.companyId);
      const sql = `UPDATE activities SET ${fields.join(', ')} WHERE id = $${whereIdx}::uuid AND company_id = $${cidIdx}::uuid`;
      return { sql, params: values };
    },
  });

  // crm.deleteActivity
  registerRpc('crm.deleteActivity', {
    permission: 'crm.delete',
    paramCount: 2,
    compose: (p, session) => ({
      sql: 'DELETE FROM activities WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // ── manufacturing (Phase 4 slice 8) ─────────────────────────────────────
  // All manufacturing queries derive `company_id` + audit `user_id` from the
  // authenticated session. Paginated queries use the `($N::type IS NULL OR
  // col = $N)` pattern so the SQL statement is fixed; omitted filters are
  // normalised to NULL so the `IS NULL` branch fires.
  const WO_STATUSES = new Set(['planned', 'in_progress', 'completed', 'cancelled']);

  // manufacturing.getBoms
  registerRpc('manufacturing.getBoms', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT b.*, COALESCE(p.name_ar, p.name_en) AS product_name
              FROM boms b LEFT JOIN products p ON b.product_id = p.id
             WHERE b.company_id = $1
               AND ($2::uuid IS NULL OR (b.created_by = $2 OR b.created_by IS NULL))
             ORDER BY b.version DESC`,
      params: [session.user.companyId, UUID_FILTER(p.ownedByUserId)],
    }),
  });

  // manufacturing.getBomsPaginated — COUNT(*) OVER() for total, filters via NULL
  registerRpc('manufacturing.getBomsPaginated', {
    paramCount: 5,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                  FROM (SELECT COUNT(*)::int AS total_count
                          FROM boms b LEFT JOIN products p ON b.product_id = p.id
                         WHERE b.company_id = $1
                 AND ($2::text IS NULL OR p.name_ar ILIKE $2 OR b.version ILIKE $2)
                 AND ($3::boolean IS NULL OR b.is_active = $3)) c
                  LEFT JOIN LATERAL (
                    SELECT * FROM (
                      SELECT b.*, COALESCE(p.name_ar, p.name_en) AS product_name,
                     (SELECT COUNT(*)::int FROM bom_lines bl WHERE bl.bom_id = b.id) AS lines_count
                        FROM boms b LEFT JOIN products p ON b.product_id = p.id
                       WHERE b.company_id = $1
                 AND ($2::text IS NULL OR p.name_ar ILIKE $2 OR b.version ILIKE $2)
                 AND ($3::boolean IS NULL OR b.is_active = $3)
                      ORDER BY b.version DESC
                      LIMIT $4 OFFSET $5
                    ) _p
                  ) pg ON true`,
        params: [
          session.user.companyId,
          TEXT_FILTER(p.search),
          p.isActive === undefined ? null : Boolean(p.isActive),
          limit,
          offset,
        ],
      };
    },
  });

  // manufacturing.getBomById — lines embedded via json_agg (one round-trip)
  registerRpc('manufacturing.getBomById', {
    paramCount: 2,
    validate: (p) => { if (!p.id) throw new Error('id required'); },
    compose: (p, session) => ({
      sql: `SELECT b.*, COALESCE(p.name_ar, p.name_en) AS product_name,
                    COALESCE(json_agg(json_build_object(
                      'id', bl.id, 'bom_id', bl.bom_id, 'material_id', bl.material_id,
                      'material_name', COALESCE(bp.name_ar, bp.name_en),
                       'material_code', bp.code, 'material_unit', bp.unit, 'quantity', bl.quantity,
                      'unit_cost', bl.unit_cost, 'total_cost', bl.total_cost
                    )) FILTER (WHERE bl.id IS NOT NULL), '[]'::json) AS lines
             FROM boms b
             LEFT JOIN products p ON b.product_id = p.id
             LEFT JOIN bom_lines bl ON bl.bom_id = b.id
             LEFT JOIN products bp ON bl.material_id = bp.id
            WHERE b.id = $1::uuid AND b.company_id = $2::uuid
            GROUP BY b.id, p.name_ar
            LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // manufacturing.createBom — CTE inserts the BOM then its lines; the parent
  // id is composed in the main process from the structured payload.
  registerRpc('manufacturing.createBom', {
    paramCount: null,
    validate: async (p, session) => {
      if (!p.productId || !p.version) throw new Error('productId and version required');
      await assertCompanyReferences('products', [p.productId], session.user.companyId, 'Product not found in company');
      await assertCompanyReferences('products', (Array.isArray(p.lines) ? p.lines : []).map((line) => line.materialId), session.user.companyId, 'Material not found in company');
    },
    compose: (p, session) => {
      const lines = Array.isArray(p.lines) ? p.lines : [];
      const params = [
        session.user.companyId,
        p.productId,
        String(p.version),
        p.isActive !== false,
        p.outputQuantity != null ? Number(p.outputQuantity) : 1,
        p.totalCost != null ? Number(p.totalCost) : null,
        p.notes || null,
        session.user.id,
      ];
      let sql = `WITH bom AS (
        INSERT INTO boms (company_id, product_id, version, is_active, output_quantity, total_cost, notes, created_by)
        VALUES ($1::uuid, $2::uuid, $3, $4, $5::numeric, $6::numeric, $7, $8::uuid) RETURNING id
      )`;
      if (lines.length > 0) {
        const rowValues = [];
        let idx = 9;
        for (const line of lines) {
          const qty = Number(line.quantity || 0);
          const uc = line.unitCost != null ? Number(line.unitCost) : 0;
          rowValues.push(`($${idx}::uuid, $${idx + 1}::numeric, $${idx + 2}::numeric, $${idx + 3}::numeric)`);
          params.push(line.materialId, qty, uc, qty * uc);
          idx += 4;
        }
        sql += `, lines AS (
          INSERT INTO bom_lines (bom_id, material_id, quantity, unit_cost, total_cost)
          SELECT bom.id, v.material_id, v.quantity, v.unit_cost, v.total_cost
          FROM bom JOIN (VALUES ${rowValues.join(', ')}) v(material_id, quantity, unit_cost, total_cost) ON true
        )`;
      }
      sql += ' SELECT id FROM bom';
      return { sql, params };
    },
  });

  // manufacturing.deleteBom — bom_lines cascade from boms, so one DELETE suffices
  registerRpc('manufacturing.deleteBom', {
    permission: 'manufacturing.delete',
    paramCount: 2,
    compose: (p, session) => ({
      sql: 'DELETE FROM boms WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // ── Work Orders ──

  // manufacturing.getWorkOrders
  registerRpc('manufacturing.getWorkOrders', {
    paramCount: 3,
    compose: (p, session) => ({
      sql: `SELECT w.*, p.name_ar AS product_name, e.full_name AS supervisor_name
              FROM work_orders w
              LEFT JOIN products p ON w.product_id = p.id
              LEFT JOIN employees e ON w.supervisor_id = e.id
             WHERE w.company_id = $1
               AND ($2::uuid IS NULL OR (w.created_by = $2 OR w.created_by IS NULL)) AND ($3::boolean IS TRUE OR w.deleted_at IS NULL)
             ORDER BY w.order_number DESC`,
      params: [session.user.companyId, UUID_FILTER(p.ownedByUserId), p.includeDeleted === true],
    }),
  });

  // manufacturing.getWorkOrdersPaginated
  registerRpc('manufacturing.getWorkOrdersPaginated', {
    paramCount: 6,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      // Phase-44: appended $6 (no renumbering) — server-side order-number
      // search for AI/resolver WO- lookups beyond the newest window.
      const orderSearch = typeof p.orderNumber === 'string' && p.orderNumber ? `%${p.orderNumber}%` : null;
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                  FROM (SELECT COUNT(*)::int AS total_count
                          FROM work_orders w
                LEFT JOIN products p ON w.product_id = p.id
                LEFT JOIN employees e ON w.supervisor_id = e.id
                         WHERE w.company_id = $1
                 AND ($2::text IS NULL OR w.status = $2) AND ($5::boolean IS TRUE OR w.deleted_at IS NULL) AND ($6::text IS NULL OR w.order_number ILIKE $6)) c
                  LEFT JOIN LATERAL (
                    SELECT * FROM (
                      SELECT w.*, p.name_ar AS product_name, e.full_name AS supervisor_name
                        FROM work_orders w
                LEFT JOIN products p ON w.product_id = p.id
                LEFT JOIN employees e ON w.supervisor_id = e.id
                       WHERE w.company_id = $1
                 AND ($2::text IS NULL OR w.status = $2) AND ($5::boolean IS TRUE OR w.deleted_at IS NULL) AND ($6::text IS NULL OR w.order_number ILIKE $6)
                      ORDER BY w.order_number DESC
                      LIMIT $3 OFFSET $4
                    ) _p
                  ) pg ON true`,
        params: [session.user.companyId, typeof p.status === 'string' && p.status ? p.status : null, limit, offset, p.includeDeleted === true, orderSearch],
      };
    },
  });

  // manufacturing.getWorkOrderById — consumptions embedded via json_agg
  registerRpc('manufacturing.getWorkOrderById', {
    paramCount: 2,
    validate: (p) => { if (!p.id) throw new Error('id required'); },
    compose: (p, session) => ({
      sql: `SELECT w.*, p.name_ar AS product_name, e.full_name AS supervisor_name,
                    COALESCE(json_agg(json_build_object(
                      'id', c.id, 'work_order_id', c.work_order_id, 'material_id', c.material_id,
                      'material_name', cp.name_ar, 'planned_quantity', c.planned_quantity,
                      'actual_quantity', c.actual_quantity, 'unit_cost', c.unit_cost,
                      'actual_unit_cost', c.actual_unit_cost
                    )) FILTER (WHERE c.id IS NOT NULL), '[]'::json) AS lines
             FROM work_orders w
             LEFT JOIN products p ON w.product_id = p.id
             LEFT JOIN employees e ON w.supervisor_id = e.id
             LEFT JOIN work_order_consumptions c ON c.work_order_id = w.id
             LEFT JOIN products cp ON c.material_id = cp.id
            WHERE w.id = $1::uuid AND w.company_id = $2::uuid
            GROUP BY w.id, p.name_ar, e.full_name
            LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // manufacturing.createWorkOrder — CTE inserts the order then consumptions.
  // batchNumber is generated in the API layer (shared by screens + AI agent).
  registerRpc('manufacturing.createWorkOrder', {
    paramCount: null,
    validate: async (p, session) => {
      if (!p.orderNumber || !p.productId) throw new Error('orderNumber and productId required');
      if (p.status !== undefined && p.status !== 'planned') throw new Error('Work orders must be created as planned');
      await assertCompanyReferences('products', [p.productId], session.user.companyId, 'Product not found in company');
      if (p.bomId) await assertCompanyReferences('boms', [p.bomId], session.user.companyId, 'BOM not found in company');
      if (p.supervisorId) await assertCompanyReferences('employees', [p.supervisorId], session.user.companyId, 'Supervisor not found in company');
      await assertCompanyReferences('products', (Array.isArray(p.lines) ? p.lines : []).map((line) => line.materialId), session.user.companyId, 'Material not found in company');
    },
    compose: (p, session) => {
      const lines = Array.isArray(p.lines) ? p.lines : [];
      const params = [
        session.user.companyId,
        String(p.orderNumber),
        p.productId,
        UUID_FILTER(p.bomId),
        Number(p.quantity || 0),
        'planned',
        p.plannedStartDate || null,
        p.plannedEndDate || null,
        p.totalCost != null ? Number(p.totalCost) : null,
        p.batchNumber || null,
        UUID_FILTER(p.supervisorId),
        JSON.stringify(Array.isArray(p.productionCosts) ? p.productionCosts : []),
        p.notes || null,
        session.user.id,
      ];
      let sql = `WITH wo AS (
        INSERT INTO work_orders (company_id, order_number, product_id, bom_id, quantity, status, planned_start_date, planned_end_date, total_cost, batch_number, supervisor_id, production_costs, notes, created_by)
        VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::numeric, $6, $7::date, $8::date, $9::numeric, $10, $11::uuid, $12::jsonb, $13, $14::uuid) RETURNING id
      )`;
      if (lines.length > 0) {
        const rowValues = [];
        let idx = 15;
        for (const line of lines) {
          rowValues.push(`($${idx}::uuid, $${idx + 1}::numeric, $${idx + 2}::numeric)`);
          params.push(line.materialId, Number(line.plannedQuantity || 0), line.unitCost != null ? Number(line.unitCost) : null);
          idx += 3;
        }
        sql += `, cons AS (
          INSERT INTO work_order_consumptions (work_order_id, material_id, planned_quantity, unit_cost)
          SELECT wo.id, v.material_id, v.planned_quantity, v.unit_cost
          FROM wo JOIN (VALUES ${rowValues.join(', ')}) v(material_id, planned_quantity, unit_cost) ON true
        )`;
      }
      sql += ' SELECT id FROM wo';
      return { sql, params };
    },
  });

  // manufacturing.deleteWorkOrder — soft delete (0018): only orders that
  // never touched the floor (planned) or were already cancelled can be
  // deleted; in_progress orders issued materials and completed orders
  // received stock + posted GL, so they are corrected via cancel/reversal,
  // never deleted. Consumptions stay attached for the audit review.
  registerRpc('manufacturing.deleteWorkOrder', {
    permission: 'manufacturing.delete',
    paramCount: 4,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
      if (!p.reason || String(p.reason).trim().length < 3) throw new Error('Deletion reason is required');
    },
    compose: (p, session) => ({
      sql: `UPDATE work_orders SET deleted_at = NOW(), deleted_by = $4::uuid, deleted_reason = $3, updated_by = $4::uuid, updated_at = NOW()
             WHERE id = $1::uuid AND company_id = $2::uuid AND deleted_at IS NULL
               AND status IN ('planned', 'cancelled')
             RETURNING id`,
      params: [String(p.id), session.user.companyId, String(p.reason).trim(), session.user.id],
    }),
  });

  // manufacturing.updateWorkOrderStatus was REMOVED from the RPC surface:
  // start/complete/cancel run through the renderer-side unified flow
  // (manufacturingApi.updateWorkOrderStatus → startWorkOrder / completeWorkOrder
  // / cancelWorkOrder) which handles stock upserts, WIP + GL posting and cost
  // rollup atomically via runTransaction. The old branching-CTE handler here
  // duplicated that logic and drifted (it wrote stock_movements without ever
  // updating stock quantities) — a single source of truth lives in the API.

  // manufacturing.batchUpdateConsumptions — single UPDATE joined to a VALUES
  // list, scoped to the session's company via the parent work order.
  registerRpc('manufacturing.batchUpdateConsumptions', {
    paramCount: null,
    validate: (p) => { if (!Array.isArray(p.consumptions) || p.consumptions.length === 0) throw new Error('consumptions required'); },
    compose: (p, session) => {
      const rowValues = [];
      const params = [];
      let idx = 1;
      for (const c of p.consumptions) {
        rowValues.push(`($${idx}::uuid, $${idx + 1}::numeric, $${idx + 2}::numeric)`);
        params.push(String(c.id), Number(c.actualQuantity || 0), Number(c.actualUnitCost || 0));
        idx += 3;
      }
      params.push(session.user.companyId);
      return {
        sql: `UPDATE work_order_consumptions AS woc
              SET actual_quantity = v.actual_quantity, actual_unit_cost = v.actual_unit_cost
              FROM (VALUES ${rowValues.join(', ')}) v(id, actual_quantity, actual_unit_cost)
              WHERE woc.id = v.id AND woc.work_order_id IN (SELECT id FROM work_orders WHERE company_id = $${idx}::uuid)`,
        params,
      };
    },
  });

  // manufacturing.updateConsumption — dynamic SET for actual quantity / cost
  registerRpc('manufacturing.updateConsumption', {
    paramCount: null,
    validate: (p) => { if (!p.id) throw new Error('id required'); },
    compose: (p, session) => {
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.actualQuantity !== undefined) { fields.push(`actual_quantity = $${idx++}`); values.push(Number(p.actualQuantity)); }
      if (p.actualUnitCost !== undefined) { fields.push(`actual_unit_cost = $${idx++}`); values.push(Number(p.actualUnitCost)); }
      if (fields.length === 0) {
        return { sql: 'SELECT 1 FROM work_orders WHERE id = $1::uuid AND company_id = $2::uuid', params: [String(p.id), session.user.companyId] };
      }
      values.push(String(p.id));
      values.push(session.user.companyId);
      return {
        sql: `UPDATE work_order_consumptions SET ${fields.join(', ')}
              WHERE id = $${idx}::uuid AND work_order_id IN (SELECT id FROM work_orders WHERE company_id = $${idx + 1}::uuid)`,
        params: values,
      };
    },
  });

  // manufacturing.getManufacturingKpis — aggregate in one statement
  registerRpc('manufacturing.getManufacturingKpis', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT COUNT(*)::int AS total,
                   COUNT(*) FILTER (WHERE status = 'in_progress' OR status = 'planned')::int AS active,
                   COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
                   COALESCE(SUM(total_cost) FILTER (WHERE status = 'completed'), 0) AS total_cost
              FROM work_orders WHERE company_id = $1::uuid AND deleted_at IS NULL`,
      params: [session.user.companyId],
    }),
  });

  // manufacturing.updateBom — dynamic header SET + optional lines rebuild. The
  // two concerns must be atomic, so this runs as an explicit transaction with
  // SQL composed in the main process (renderer sends only the payload).
  ipcMain.handle('db:rpc:manufacturing.updateBom', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'manufacturing.edit')) return { success: false, error: 'Permission denied' };
    const p = payload.data || {};
    if (!p.id) return { success: false, error: 'id required' };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const targetSql = `SELECT id FROM boms WHERE id = $1::uuid AND company_id = $2::uuid FOR UPDATE`;
      assertSqlAuthorized(session, targetSql, [String(p.id), session.user.companyId]);
      const target = await execQuery(client, targetSql, [String(p.id), session.user.companyId]);
      if (!target.rows?.length) {
        await client.query('ROLLBACK');
        return { success: false, error: 'BOM not found' };
      }
      if (p.productId) await assertCompanyReferences('products', [p.productId], session.user.companyId, 'Product not found in company');
      await assertCompanyReferences('products', (Array.isArray(p.lines) ? p.lines : []).map((line) => line.materialId), session.user.companyId, 'Material not found in company');
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.productId !== undefined) { fields.push(`product_id = $${idx++}`); values.push(UUID_FILTER(p.productId)); }
      if (p.version !== undefined) { fields.push(`version = $${idx++}`); values.push(p.version); }
      if (p.isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(Boolean(p.isActive)); }
      if (p.outputQuantity !== undefined) { fields.push(`output_quantity = $${idx++}`); values.push(Number(p.outputQuantity) || 1); }
      if (p.totalCost !== undefined) { fields.push(`total_cost = $${idx++}`); values.push(p.totalCost != null ? Number(p.totalCost) : null); }
      if (p.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(p.notes || null); }
      fields.push(`updated_by = $${idx++}`); values.push(session.user.id);
      fields.push(`updated_at = NOW()`);
      const whereIdx = idx; values.push(String(p.id));
      const cidIdx = idx + 1; values.push(session.user.companyId);
      const headerSql = `UPDATE boms SET ${fields.join(', ')} WHERE id = $${whereIdx}::uuid AND company_id = $${cidIdx}::uuid`;
      assertSqlAuthorized(session, headerSql, values);
      await execQuery(client, headerSql, values);

      if (Array.isArray(p.lines)) {
        const delSql = `DELETE FROM bom_lines WHERE bom_id = $1::uuid
                         AND EXISTS (SELECT 1 FROM boms WHERE id = $1::uuid AND company_id = $2::uuid)`;
        assertSqlAuthorized(session, delSql, [String(p.id), session.user.companyId]);
        await execQuery(client, delSql, [String(p.id), session.user.companyId]);
        if (p.lines.length > 0) {
          const rowValues = [];
          const lineParams = [];
          let li = 1;
          for (const line of p.lines) {
            const qty = Number(line.quantity || 0);
            const uc = line.unitCost != null ? Number(line.unitCost) : 0;
            rowValues.push(`($${li}::uuid, $${li + 1}::uuid, $${li + 2}::numeric, $${li + 3}::numeric, $${li + 4}::numeric)`);
            lineParams.push(String(p.id), line.materialId, qty, uc, qty * uc);
            li += 5;
          }
          const insSql = `INSERT INTO bom_lines (bom_id, material_id, quantity, unit_cost, total_cost) VALUES ${rowValues.join(', ')}`;
          assertSqlAuthorized(session, insSql, lineParams);
          await execQuery(client, insSql, lineParams);
        }
      }
      await client.query('COMMIT');
      return { success: true };
    } catch (err) {
      await client.query('ROLLBACK');
      return { success: false, error: err.message };
    } finally {
      client.release();
    }
  });

  // manufacturing.updateWorkOrder — dynamic header SET + optional consumptions
  // rebuild, run atomically in a transaction (same pattern as updateBom).
  ipcMain.handle('db:rpc:manufacturing.updateWorkOrder', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'manufacturing.edit')) return { success: false, error: 'Permission denied' };
    const p = payload.data || {};
    if (!p.id) return { success: false, error: 'id required' };
    if (p.status !== undefined && p.status !== 'planned') return { success: false, error: 'Use the work-order lifecycle method to change status' };
    if (['producedQuantity', 'actualStartDate', 'actualEndDate', 'totalCost'].some((key) => p[key] !== undefined)) {
      return { success: false, error: 'Use the work-order lifecycle method to change production results' };
    }
    if (Array.isArray(p.lines) && p.lines.some((line) => line.actualQuantity !== undefined || line.actualUnitCost !== undefined)) {
      return { success: false, error: 'Use the work-order lifecycle method to change actual consumption' };
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const targetSql = `SELECT status FROM work_orders WHERE id = $1::uuid AND company_id = $2::uuid FOR UPDATE`;
      assertSqlAuthorized(session, targetSql, [String(p.id), session.user.companyId]);
      const target = await execQuery(client, targetSql, [String(p.id), session.user.companyId]);
      if (!target.rows?.length) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Work order not found' };
      }
      if (String(target.rows[0].status) !== 'planned') {
        await client.query('ROLLBACK');
        return { success: false, error: 'Only planned work orders can be edited here' };
      }
      if (p.productId) await assertCompanyReferences('products', [p.productId], session.user.companyId, 'Product not found in company');
      if (p.bomId) await assertCompanyReferences('boms', [p.bomId], session.user.companyId, 'BOM not found in company');
      if (p.supervisorId) await assertCompanyReferences('employees', [p.supervisorId], session.user.companyId, 'Supervisor not found in company');
      await assertCompanyReferences('products', (Array.isArray(p.lines) ? p.lines : []).map((line) => line.materialId), session.user.companyId, 'Material not found in company');
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.orderNumber !== undefined) { fields.push(`order_number = $${idx++}`); values.push(p.orderNumber); }
      if (p.productId !== undefined) { fields.push(`product_id = $${idx++}`); values.push(UUID_FILTER(p.productId)); }
      if (p.bomId !== undefined) { fields.push(`bom_id = $${idx++}`); values.push(UUID_FILTER(p.bomId)); }
      if (p.quantity !== undefined) { fields.push(`quantity = $${idx++}`); values.push(Number(p.quantity)); }
      if (p.plannedStartDate !== undefined) { fields.push(`planned_start_date = $${idx++}`); values.push(p.plannedStartDate || null); }
      if (p.plannedEndDate !== undefined) { fields.push(`planned_end_date = $${idx++}`); values.push(p.plannedEndDate || null); }
      if (p.batchNumber !== undefined) { fields.push(`batch_number = $${idx++}`); values.push(p.batchNumber || null); }
      if (p.supervisorId !== undefined) { fields.push(`supervisor_id = $${idx++}`); values.push(UUID_FILTER(p.supervisorId)); }
      if (p.productionCosts !== undefined) { fields.push(`production_costs = $${idx++}::jsonb`); values.push(JSON.stringify(Array.isArray(p.productionCosts) ? p.productionCosts : [])); }
      if (p.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(p.notes || null); }
      fields.push(`updated_by = $${idx++}`); values.push(session.user.id);
      fields.push(`updated_at = NOW()`);
      const whereIdx = idx; values.push(String(p.id));
      const cidIdx = idx + 1; values.push(session.user.companyId);
      const headerSql = `UPDATE work_orders SET ${fields.join(', ')} WHERE id = $${whereIdx}::uuid AND company_id = $${cidIdx}::uuid`;
      assertSqlAuthorized(session, headerSql, values);
      await execQuery(client, headerSql, values);

      if (Array.isArray(p.lines)) {
        const delSql = `DELETE FROM work_order_consumptions WHERE work_order_id = $1::uuid
                         AND EXISTS (SELECT 1 FROM work_orders WHERE id = $1::uuid AND company_id = $2::uuid)`;
        assertSqlAuthorized(session, delSql, [String(p.id), session.user.companyId]);
        await execQuery(client, delSql, [String(p.id), session.user.companyId]);
        if (p.lines.length > 0) {
          const rowValues = [];
          const lineParams = [];
          let li = 1;
          for (const line of p.lines) {
            rowValues.push(`($${li}::uuid, $${li + 1}::uuid, $${li + 2}::numeric, $${li + 3}::numeric, $${li + 4}::numeric, $${li + 5}::numeric)`);
            lineParams.push(
              String(p.id),
              line.materialId,
              Number(line.plannedQuantity || 0),
              line.actualQuantity != null ? Number(line.actualQuantity) : null,
              line.unitCost != null ? Number(line.unitCost) : null,
              line.actualUnitCost != null ? Number(line.actualUnitCost) : null
            );
            li += 6;
          }
          const insSql = `INSERT INTO work_order_consumptions (work_order_id, material_id, planned_quantity, actual_quantity, unit_cost, actual_unit_cost) VALUES ${rowValues.join(', ')}`;
          assertSqlAuthorized(session, insSql, lineParams);
          await execQuery(client, insSql, lineParams);
        }
      }
      await client.query('COMMIT');
      return { success: true };
    } catch (err) {
      await client.query('ROLLBACK');
      return { success: false, error: err.message };
    } finally {
      client.release();
    }
  });

  // ── hr (Phase 4 slice 9) ──────────────────────────────────────────────────
  // All HR queries derive `company_id` + audit `user_id` from the session.
  // NOTE: the live schema (base + migrations) has NO `updated_at` column on
  // `attendance`, `leaves` or `payroll_runs` — handlers deliberately omit it
  // (the legacy direct-SQL path set it and would have crashed).

  const LEAVE_STATUSES = new Set(['pending', 'approved', 'rejected', 'cancelled']);
  const EOS_STATUSES = new Set(['draft', 'approved', 'paid']);

  // hr.getEmployees — 1 param (session companyId)
  registerRpc('hr.getEmployees', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT e.*, d.name AS department_name
              FROM employees e LEFT JOIN departments d ON e.department_id = d.id
             WHERE e.company_id = $1::uuid
             ORDER BY e.full_name`,
      params: [session.user.companyId],
    }),
  });

  // hr.getEmployeesPaginated — 6 params (company, isActive, departmentId, search, limit, offset)
  registerRpc('hr.getEmployeesPaginated', {
    paramCount: 6,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                  FROM (SELECT COUNT(*)::int AS total_count
                          FROM employees e LEFT JOIN departments d ON e.department_id = d.id
                         WHERE e.company_id = $1::uuid
                 AND ($2::boolean IS NULL OR e.is_active = $2)
                 AND ($3::uuid IS NULL OR e.department_id = $3)
                 AND ($4::text IS NULL OR e.full_name ILIKE $4 OR e.employee_number ILIKE $4 OR e.email ILIKE $4)) c
                  LEFT JOIN LATERAL (
                    SELECT * FROM (
                      SELECT e.*, d.name AS department_name
                        FROM employees e LEFT JOIN departments d ON e.department_id = d.id
                       WHERE e.company_id = $1::uuid
                 AND ($2::boolean IS NULL OR e.is_active = $2)
                 AND ($3::uuid IS NULL OR e.department_id = $3)
                 AND ($4::text IS NULL OR e.full_name ILIKE $4 OR e.employee_number ILIKE $4 OR e.email ILIKE $4)
                      ORDER BY e.full_name
                      LIMIT $5 OFFSET $6
                    ) _p
                  ) pg ON true`,
        params: [
          session.user.companyId,
          p.isActive === undefined ? null : Boolean(p.isActive),
          UUID_FILTER(p.departmentId),
          TEXT_FILTER(p.search),
          limit,
          offset,
        ],
      };
    },
  });

  // hr.getEmployeeById
  registerRpc('hr.getEmployeeById', {
    paramCount: 2,
    validate: (p) => { if (!p.id) throw new Error('id required'); },
    compose: (p, session) => ({
      sql: `SELECT e.*, d.name AS department_name
              FROM employees e LEFT JOIN departments d ON e.department_id = d.id
             WHERE e.id = $1::uuid AND e.company_id = $2::uuid
             LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // hr.createEmployee — 16 params (session-derived companyId + createdBy).
  // The renderer still resolves `employeeNumber` upfront via the guarded
  // document_sequences flow, so it is required here.
  registerRpc('hr.createEmployee', {
    paramCount: 17,
    validate: async (p, session) => {
      if (!p.employeeNumber || !p.fullName) throw new Error('employeeNumber and fullName required');
      if (!p.hireDate) throw new Error('hireDate required');
      if (p.departmentId) await assertCompanyReferences('departments', [p.departmentId], session.user.companyId, 'Department not found in company');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO employees (company_id, employee_number, full_name, national_id, phone, email, address, department_id, position, grade, hire_date, termination_date, base_salary, is_active, photo_url, attachments, created_by, updated_by)
            VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid, $9, $10, $11::date, $12::date, $13::numeric, $14, $15, $16::jsonb, $17::uuid, $17::uuid)
            RETURNING id`,
      params: [
        session.user.companyId,
        String(p.employeeNumber),
        String(p.fullName),
        p.nationalId || null,
        p.phone || null,
        p.email || null,
        p.address || null,
        UUID_FILTER(p.departmentId),
        p.position || null,
        p.grade || null,
        String(p.hireDate),
        p.terminationDate || null,
        Number(p.baseSalary || 0),
        p.isActive !== false,
        p.photoUrl || null,
        p.attachments ? (typeof p.attachments === 'string' ? p.attachments : JSON.stringify(p.attachments)) : null,
        session.user.id,
      ],
    }),
  });

  // hr.updateEmployee — dynamic SET (`paramCount: null`). `updated_at`/
  // `updated_by` always applied (employees has both columns).
  registerRpc('hr.updateEmployee', {
    paramCount: null,
    validate: async (p, session) => {
      if (!p.id) throw new Error('id required');
      if (p.departmentId) await assertCompanyReferences('departments', [p.departmentId], session.user.companyId, 'Department not found in company');
    },
    compose: (p, session) => {
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.employeeNumber !== undefined) { fields.push(`employee_number = $${idx++}`); values.push(p.employeeNumber); }
      if (p.fullName !== undefined) { fields.push(`full_name = $${idx++}`); values.push(p.fullName); }
      if (p.nationalId !== undefined) { fields.push(`national_id = $${idx++}`); values.push(p.nationalId || null); }
      if (p.phone !== undefined) { fields.push(`phone = $${idx++}`); values.push(p.phone || null); }
      if (p.email !== undefined) { fields.push(`email = $${idx++}`); values.push(p.email || null); }
      if (p.address !== undefined) { fields.push(`address = $${idx++}`); values.push(p.address || null); }
      if (p.departmentId !== undefined) { fields.push(`department_id = $${idx++}`); values.push(UUID_FILTER(p.departmentId)); }
      if (p.position !== undefined) { fields.push(`position = $${idx++}`); values.push(p.position || null); }
      if (p.grade !== undefined) { fields.push(`grade = $${idx++}`); values.push(p.grade || null); }
      if (p.hireDate !== undefined) { fields.push(`hire_date = $${idx++}`); values.push(p.hireDate || null); }
      if (p.terminationDate !== undefined) { fields.push(`termination_date = $${idx++}`); values.push(p.terminationDate || null); }
      if (p.baseSalary !== undefined) { fields.push(`base_salary = $${idx++}`); values.push(Number(p.baseSalary || 0)); }
      if (p.isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(Boolean(p.isActive)); }
      if (p.photoUrl !== undefined) { fields.push(`photo_url = $${idx++}`); values.push(p.photoUrl || null); }
      if (p.attachments !== undefined) {
        fields.push(`attachments = $${idx++}`);
        values.push(p.attachments ? (typeof p.attachments === 'string' ? p.attachments : JSON.stringify(p.attachments)) : null);
      }
      fields.push(`updated_by = $${idx++}`); values.push(session.user.id);
      fields.push(`updated_at = NOW()`);
      const whereIdx = idx; values.push(String(p.id));
      const cidIdx = idx + 1; values.push(session.user.companyId);
      const sql = `UPDATE employees SET ${fields.join(', ')} WHERE id = $${whereIdx}::uuid AND company_id = $${cidIdx}::uuid`;
      return { sql, params: values };
    },
  });

  // hr.deleteEmployee
  registerRpc('hr.deleteEmployee', {
    permission: 'hr.delete',
    paramCount: 2,
    compose: (p, session) => ({
      sql: 'DELETE FROM employees WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // hr.getAttendance — month/year via EXTRACT
  registerRpc('hr.getAttendance', {
    paramCount: 3,
    compose: (p, session) => ({
      sql: `SELECT a.*, e.full_name AS employee_name
              FROM attendance a JOIN employees e ON a.employee_id = e.id
             WHERE a.company_id = $1::uuid
               AND EXTRACT(MONTH FROM a.date) = $2
               AND EXTRACT(YEAR FROM a.date) = $3
             ORDER BY a.date DESC`,
      params: [session.user.companyId, Number(p.month), Number(p.year)],
    }),
  });

  // Phase-52: paginated attendance across all months (window + server
  // search) — same total_count LEFT JOIN LATERAL shape as the other paged reads.
  registerRpc('hr.getAttendancePaginated', {
    paramCount: 6,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      const status = typeof p.status === 'string' && p.status ? p.status : null;
      const employeeId = UUID_FILTER(p.employeeId);
      const search = TEXT_FILTER(p.search);
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                  FROM (SELECT COUNT(*)::int AS total_count
                          FROM attendance a JOIN employees e ON a.employee_id = e.id
                         WHERE a.company_id = $1::uuid
                  AND ($2::text IS NULL OR a.status = $2)
                  AND ($3::uuid IS NULL OR a.employee_id = $3)
                  AND ($4::text IS NULL OR e.full_name ILIKE $4 OR a.status ILIKE $4 OR a.date::text ILIKE $4)) c
                  LEFT JOIN LATERAL (
                    SELECT * FROM (
                      SELECT a.*, e.full_name AS employee_name
                        FROM attendance a JOIN employees e ON a.employee_id = e.id
                       WHERE a.company_id = $1::uuid
                  AND ($2::text IS NULL OR a.status = $2)
                  AND ($3::uuid IS NULL OR a.employee_id = $3)
                  AND ($4::text IS NULL OR e.full_name ILIKE $4 OR a.status ILIKE $4 OR a.date::text ILIKE $4)
                      ORDER BY a.date DESC
                      LIMIT $5 OFFSET $6
                    ) _p
                  ) pg ON true`,
        params: [session.user.companyId, status, employeeId, search, limit, offset],
      };
    },
  });

  // hr.saveAttendance — fetch-then-upsert inside one transaction. `attendance`
  // has no UNIQUE(employee_id, date) constraint, so ON CONFLICT is not usable;
  // we pre-fetch existing ids for the session's company then UPDATE/INSERT.
  ipcMain.handle('db:rpc:hr.saveAttendance', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'hr.edit')) return { success: false, error: 'Permission denied' };
    const records = Array.isArray(payload.data?.records) ? payload.data.records : [];
    if (records.length === 0) return { success: true };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const employeeIds = [...new Set(records.map((record) => String(record.employeeId || '')).filter(Boolean))];
      if (employeeIds.length === 0) {
        await client.query('ROLLBACK');
        return { success: false, error: 'employeeId required' };
      }
      const employeeSql = `SELECT id FROM employees WHERE company_id = $1::uuid AND id = ANY($2::uuid[])`;
      assertSqlAuthorized(session, employeeSql, [session.user.companyId, employeeIds]);
      const employeeResult = await execQuery(client, employeeSql, [session.user.companyId, employeeIds]);
      if ((employeeResult.rows || []).length !== employeeIds.length) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Employee not found in company' };
      }
      const tuples = records.map((_r, i) => `($${i * 2 + 1}::uuid, $${i * 2 + 2}::date)`).join(', ');
      const tupleParams = records.flatMap((r) => [String(r.employeeId), String(r.date)]);
      tupleParams.push(session.user.companyId);
      const lookupSql = `SELECT employee_id, date::text AS day, id FROM attendance
                          WHERE company_id = $${records.length * 2 + 1}::uuid AND (employee_id, date) IN (VALUES ${tuples})`;
      assertSqlAuthorized(session, lookupSql, tupleParams);
      const existingRes = await execQuery(client, lookupSql, tupleParams);
      const existingMap = new Map();
      for (const row of existingRes.rows || []) {
        existingMap.set(`${row.employee_id}:${String(row.day).slice(0, 10)}`, String(row.id));
      }
      for (const rec of records) {
        const key = `${rec.employeeId}:${String(rec.date).slice(0, 10)}`;
        const existingId = existingMap.get(key);
        if (existingId) {
          const sql = `UPDATE attendance SET check_in = $1::timestamptz, check_out = $2::timestamptz, overtime_hours = $3, status = $4, notes = $5, updated_by = $6
                       WHERE id = $7::uuid AND company_id = $8::uuid`;
          const params = [
            rec.checkIn || null, rec.checkOut || null,
            rec.overtimeHours != null ? Number(rec.overtimeHours) : null,
            rec.status || 'present', rec.notes || null,
            session.user.id, existingId, session.user.companyId,
          ];
          assertSqlAuthorized(session, sql, params);
          await execQuery(client, sql, params);
        } else {
          const sql = `INSERT INTO attendance (company_id, employee_id, date, check_in, check_out, overtime_hours, status, notes, created_by, updated_by)
                       VALUES ($1::uuid, $2::uuid, $3::date, $4::timestamptz, $5::timestamptz, $6, $7, $8, $9::uuid, $9::uuid)`;
          const params = [
            session.user.companyId, String(rec.employeeId), String(rec.date),
            rec.checkIn || null, rec.checkOut || null,
            rec.overtimeHours != null ? Number(rec.overtimeHours) : null,
            rec.status || 'present', rec.notes || null, session.user.id,
          ];
          assertSqlAuthorized(session, sql, params);
          await execQuery(client, sql, params);
        }
      }
      await client.query('COMMIT');
      return { success: true };
    } catch (err) {
      await client.query('ROLLBACK');
      return { success: false, error: err.message };
    } finally {
      client.release();
    }
  });

  // hr.getPayrollRuns — lines embedded via json_agg (one round-trip)
  registerRpc('hr.getPayrollRuns', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT pr.*, COALESCE(json_agg(json_build_object(
              'id', pl.id, 'payroll_run_id', pl.payroll_run_id, 'employee_id', pl.employee_id,
              'employee_name', e.full_name, 'base_salary', pl.base_salary, 'allowances', pl.allowances,
              'deductions', pl.deductions, 'overtime', pl.overtime, 'net_salary', pl.net_salary
            )) FILTER (WHERE pl.id IS NOT NULL), '[]'::json) AS lines
             FROM payroll_runs pr
             LEFT JOIN payroll_lines pl ON pl.payroll_run_id = pr.id
             LEFT JOIN employees e ON pl.employee_id = e.id
            WHERE pr.company_id = $1::uuid
            GROUP BY pr.id
            ORDER BY pr.year DESC, pr.month DESC`,
      params: [session.user.companyId],
    }),
  });

  // hr.getPayrollRunsPaginated — status filter via NULL branch + json_agg lines
  registerRpc('hr.getPayrollRunsPaginated', {
    paramCount: 6,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      // Phase-47: appended $5/$6 (no renumbering) — month/year equality.
      const month = Number.isFinite(Number(p.month)) && p.month !== null && p.month !== undefined ? Math.trunc(Number(p.month)) : null;
      const year = Number.isFinite(Number(p.year)) && p.year !== null && p.year !== undefined ? Math.trunc(Number(p.year)) : null;
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                  FROM (SELECT COUNT(*)::int AS total_count
                          FROM payroll_runs pr
                         WHERE pr.company_id = $1::uuid
                  AND ($2::text IS NULL OR pr.status = $2) AND ($5::int IS NULL OR pr.month = $5) AND ($6::int IS NULL OR pr.year = $6)) c
                  LEFT JOIN LATERAL (
                    SELECT * FROM (
                      SELECT pr.*, COALESCE(json_agg(json_build_object(
                  'id', pl.id, 'payroll_run_id', pl.payroll_run_id, 'employee_id', pl.employee_id,
                  'employee_name', e.full_name, 'base_salary', pl.base_salary, 'allowances', pl.allowances,
                  'deductions', pl.deductions, 'overtime', pl.overtime, 'net_salary', pl.net_salary
                )) FILTER (WHERE pl.id IS NOT NULL), '[]'::json) AS lines
                        FROM payroll_runs pr
                        LEFT JOIN payroll_lines pl ON pl.payroll_run_id = pr.id
                        LEFT JOIN employees e ON pl.employee_id = e.id
                       WHERE pr.company_id = $1::uuid
                  AND ($2::text IS NULL OR pr.status = $2) AND ($5::int IS NULL OR pr.month = $5) AND ($6::int IS NULL OR pr.year = $6)
                       GROUP BY pr.id
                       ORDER BY pr.year DESC, pr.month DESC
                       LIMIT $3 OFFSET $4
                    ) _p
                  ) pg ON true`,
        params: [session.user.companyId, typeof p.status === 'string' && p.status ? p.status : null, limit, offset, month, year],
      };
    },
  });

  // hr.createPayrollRun — CTE inserts the run then its lines. `run_number` is
  // resolved upstream via the guarded document_sequences flow.
  registerRpc('hr.createPayrollRun', {
    paramCount: null,
    validate: async (p, session) => {
      if (!Number.isFinite(Number(p.month)) || !Number.isFinite(Number(p.year))) throw new Error('month and year required');
      if (!Array.isArray(p.lines) || p.lines.length === 0) throw new Error('lines required');
      await assertCompanyReferences('employees', p.lines.map((line) => line.employeeId), session.user.companyId, 'Employee not found in company');
    },
    compose: (p, session) => {
      const lines = Array.isArray(p.lines) ? p.lines : [];
      // Always born a draft — 'posted' exists only after the gross-up JE is
      // booked by postPayrollRun. A payload asking for 'posted' here would
      // create a paid-looking run with no journal entry behind it.
      const status = 'draft';
      const params = [
        session.user.companyId,
        Number(p.month),
        Number(p.year),
        Number(p.totalAmount || 0),
        status,
        p.runNumber || null,
        p.notes || null,
        session.user.id,
      ];
      const rowValues = [];
      let idx = 9;
      for (const line of lines) {
        rowValues.push(`($${idx}::uuid, $${idx + 1}::numeric, $${idx + 2}::numeric, $${idx + 3}::numeric, $${idx + 4}::numeric, $${idx + 5}::numeric)`);
        params.push(
          String(line.employeeId),
          Number(line.baseSalary || 0),
          line.allowances != null ? Number(line.allowances) : 0,
          line.deductions != null ? Number(line.deductions) : 0,
          line.overtime != null ? Number(line.overtime) : 0,
          Number(line.netSalary || 0)
        );
        idx += 6;
      }
      const sql = `WITH run AS (
        INSERT INTO payroll_runs (company_id, month, year, total_amount, status, run_number, notes, created_by, updated_by)
        VALUES ($1::uuid, $2, $3, $4::numeric, $5, $6, $7, $8::uuid, $8::uuid) RETURNING id
      ), ins AS (
        INSERT INTO payroll_lines (payroll_run_id, employee_id, base_salary, allowances, deductions, overtime, net_salary)
        SELECT run.id, v.employee_id, v.base_salary, v.allowances, v.deductions, v.overtime, v.net_salary
        FROM run JOIN (VALUES ${rowValues.join(', ')}) v(employee_id, base_salary, allowances, deductions, overtime, net_salary) ON true
      ) SELECT id FROM run`;
      return { sql, params };
    },
  });

  // Phase-74: hr.postPayrollRun — the retired flip-only channel (which
  // refused every call because a status flip without a journal would
  // create a posted run with no GL) is REPLACED by a real posting
  // handler: gross-up JE from the renderer's structured spec + the
  // draft-guarded status flip in ONE main-process transaction. If the
  // flip matches no row (run posted concurrently), the JE rolls back
  // with it. Period gates stay renderer-side in hrApi.postPayrollRun
  // (tax + fiscal asserts run before this call, as on the unified
  // runTransaction path). `payroll_runs` has no updated_at column.
  ipcMain.handle('db:rpc:hr.postPayrollRun', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload?.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'hr.edit')) return { success: false, error: 'Permission denied' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const companyId = session.user.companyId;
    let client;
    let began = false;
    try {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      const spec = p.je && typeof p.je === 'object' ? p.je : null;
      if (!spec) throw new Error('je spec required');
      const dayReP = /^\d{4}-\d{2}-\d{2}$/;
      if (!dayReP.test(String(spec.date || ''))) throw new Error('je.date must be YYYY-MM-DD');
      if (!Number.isFinite(Number(spec.totalAmount))) throw new Error('je.totalAmount must be a finite number');
      const entries = Array.isArray(spec.entries) ? spec.entries : [];
      if (entries.length === 0 || entries.length > 1000) throw new Error('je entries out of range');
      let dr = 0;
      let cr = 0;
      for (const e of entries) {
        if (!UUID_RE.test(String(e?.accountId || ''))) throw new Error('je entry accountId must be a uuid');
        const d = Number(e.debit);
        const c = Number(e.credit);
        if (!Number.isFinite(d) || !Number.isFinite(c) || d < 0 || c < 0) throw new Error('je entry amounts must be non-negative finite numbers');
        dr += d;
        cr += c;
      }
      if (Math.abs(dr - cr) > 0.01 || dr === 0) throw new Error('je is not balanced');

      client = await pool.connect();
      await client.query('BEGIN');
      began = true;
      const run = async (sql, params) => {
        if (!isSqlAllowed(sql)) throw new Error('SQL operation not permitted');
        assertSqlAuthorized(session, sql, params, { rawSql: true });
        return execQuery(client, sql, params);
      };
      const rows = entries.map((_, idx) => {
        const base = 9 + idx * 6;
        return `((SELECT id FROM new_tx), $${base}::uuid, $${base + 1}::numeric, $${base + 2}::numeric, $${base + 3}, $6::uuid, $${base + 4}, $${base + 5}::uuid)`;
      }).join(', ');
      await run(
        `WITH new_tx AS (
           INSERT INTO transactions (company_id, date, reference, description, total_amount, status, source_type, source_id)
           VALUES ($1::uuid, $2::timestamptz, $3, $4, $5::numeric, 'posted', $7, $8::uuid)
           RETURNING id
         )
         INSERT INTO journal_entries (transaction_id, account_id, debit, credit, memo, company_id, party_type, party_id)
         VALUES ${rows}`,
        [companyId, String(spec.date), spec.reference ?? null, spec.description ?? null,
          Number(spec.totalAmount) || 0, companyId, spec.sourceType ?? null, spec.sourceId ?? null,
          ...entries.flatMap((e) => [String(e.accountId), Number(e.debit) || 0, Number(e.credit) || 0, e.memo ?? null, ...partyPairOf(e)])],
      );
      const flip = await run(
        `UPDATE payroll_runs SET status = 'posted', updated_by = $3::uuid
          WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft'
          RETURNING id`,
        [String(p.id), companyId, session.user.id],
      );
      if (!flip.rows?.length) {
        await client.query('ROLLBACK');
        began = false;
        return { success: false, error: 'لا يمكن ترحيل مسير غير مسودة (أو مرحَّل مسبقاً).' };
      }
      await client.query('COMMIT');
      began = false;
      return { success: true, rows: [{ id: String(p.id) }], rowCount: 1 };
    } catch (err) {
      if (began) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client?.release();
    }
  });

  // hr.deletePayrollRun — draft-only delete (lines cascade via FK). Posted
  // runs are financial history and can never be removed.
  registerRpc('hr.deletePayrollRun', {
    permission: 'hr.delete',
    paramCount: 2,
    compose: (p, session) => ({
      sql: `DELETE FROM payroll_runs
             WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft'
            RETURNING id`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // hr.getLeaves
  registerRpc('hr.getLeaveById', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT * FROM leaves WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('hr.getLeaves', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT l.*, e.full_name AS employee_name
              FROM leaves l JOIN employees e ON l.employee_id = e.id
             WHERE l.company_id = $1::uuid
             ORDER BY l.created_at DESC`,
      params: [session.user.companyId],
    }),
  });

  // hr.getLeavesPaginated
  registerRpc('hr.getLeavesPaginated', {
    paramCount: 5,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      // Phase-47: appended $5 (no renumbering) — server search pass.
      const search = TEXT_FILTER(p.search);
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                  FROM (SELECT COUNT(*)::int AS total_count
                          FROM leaves l JOIN employees e ON l.employee_id = e.id
                         WHERE l.company_id = $1::uuid
                 AND ($2::text IS NULL OR l.status = $2) AND ($5::text IS NULL OR e.full_name ILIKE $5 OR l.type ILIKE $5 OR l.status ILIKE $5 OR l.start_date::text ILIKE $5)) c
                  LEFT JOIN LATERAL (
                    SELECT * FROM (
                      SELECT l.*, e.full_name AS employee_name
                        FROM leaves l JOIN employees e ON l.employee_id = e.id
                       WHERE l.company_id = $1::uuid
                 AND ($2::text IS NULL OR l.status = $2) AND ($5::text IS NULL OR e.full_name ILIKE $5 OR l.type ILIKE $5 OR l.status ILIKE $5 OR l.start_date::text ILIKE $5)
                      ORDER BY l.created_at DESC
                      LIMIT $3 OFFSET $4
                    ) _p
                  ) pg ON true`,
        params: [session.user.companyId, typeof p.status === 'string' && p.status ? p.status : null, limit, offset, search],
      };
    },
  });

  // hr.createLeave — 10 params
  registerRpc('hr.createLeave', {
    paramCount: 10,
    validate: async (p, session) => {
      if (!p.employeeId || !p.startDate || !p.endDate) throw new Error('employeeId, startDate and endDate required');
      await assertCompanyReferences('employees', [p.employeeId], session.user.companyId, 'Employee not found in company');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO leaves (company_id, employee_id, type, start_date, end_date, days, status, reason, created_by, updated_by)
            VALUES ($1::uuid, $2::uuid, $3, $4::date, $5::date, $6::numeric, $7, $8, $9::uuid, $9::uuid)
            RETURNING id`,
      params: [
        session.user.companyId,
        String(p.employeeId),
        String(p.leaveType || 'annual'),
        String(p.startDate),
        String(p.endDate),
        Number(p.days || 0),
        // Always born pending — approval (with its balance enforcement) is a
        // separate audited transition, never a creation-time status.
        'pending',
        p.reason || null,
        session.user.id,
      ],
    }),
  });

  // hr.updateLeaveStatus — `leaves` has no updated_at column; omitted.
  // `approved_by` is the SESSION user, not a payload field. It used to be
  // accepted from the renderer and only checked for company membership, so any
  // hr.edit holder could approve a leave and stamp it as someone who never saw
  // it — and an approval is a certification with a financial consequence (the
  // leave balance feeds the IAS 19 end-of-service provision). Delegation, if
  // ever needed, is a separate audited action, not a free-text identity.
  registerRpc('hr.updateLeaveStatus', {
    // 6 = the composed params (paramCount counts what compose() produces, not
    // the caller slots). The caller supplies only id + status.
    paramCount: 6,
    // The renderer enforces the state machine + leave balance BEFORE calling
    // this channel, but the renderer is the untrusted side of the boundary —
    // a direct IPC caller could otherwise approve a leave with no balance
    // check (or resurrect a rejected one). Both rules are re-enforced here
    // against the session company, mirroring hrApi.updateLeaveStatus
    // (per-calendar-year portions, pending+approved usage).
    validate: async (p, session) => {
      if (!p.id || !LEAVE_STATUSES.has(p.status)) throw new Error('id and valid status required');
      const leaveRes = await pool.query(
        'SELECT employee_id, type, start_date, end_date, status FROM leaves WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1',
        [String(p.id), session.user.companyId],
      );
      const leave = leaveRes.rows?.[0];
      if (!leave) throw new Error('Leave not found in company');
      const from = String(leave.status);
      if (from === p.status) return;
      const allowed = { pending: ['approved', 'rejected', 'cancelled'], approved: ['cancelled'], rejected: [], cancelled: [] };
      if (!(allowed[from] || []).includes(p.status)) {
        throw new Error(`Cannot move leave from "${from}" to "${p.status}"`);
      }
      if (p.status !== 'approved') return;
      const fmtDate = (v) => {
        const d = v instanceof Date ? v : new Date(v);
        if (isNaN(d.getTime())) return '';
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      };
      const start = fmtDate(leave.start_date);
      const end = fmtDate(leave.end_date);
      const settingsRes = await pool.query(
        "SELECT key, value FROM settings WHERE company_id = $1::uuid AND key LIKE 'hr.%'",
        [session.user.companyId],
      );
      const setting = new Map((settingsRes.rows || []).map((r) => [r.key, r.value]));
      const numSetting = (key, fallback) => {
        const n = Number(setting.get(key));
        return Number.isFinite(n) && setting.get(key) !== undefined ? n : fallback;
      };
      const entitledByType = {
        annual: numSetting('hr.leave.annualDays', 21),
        sick: numSetting('hr.leave.sickDays', 30),
        emergency: numSetting('hr.leave.emergencyDays', 30),
      };
      const entitled = entitledByType[String(leave.type)];
      if (entitled === undefined) return; // unpaid (uncapped) or legacy type
      for (let y = Number(start.slice(0, 4)); y <= Number(end.slice(0, 4)); y++) {
        const yearStart = `${y}-01-01`;
        const yearEnd = `${y}-12-31`;
        const s = start > yearStart ? start : yearStart;
        const e = end < yearEnd ? end : yearEnd;
        const daysInYear = Math.round((new Date(`${e}T00:00:00`) - new Date(`${s}T00:00:00`)) / 86400000) + 1;
        if (daysInYear <= 0) continue;
        const usedRes = await pool.query(
          `SELECT COALESCE(SUM(LEAST(end_date, $5::date) - GREATEST(start_date, $4::date) + 1), 0) AS total FROM leaves
            WHERE company_id = $1::uuid AND employee_id = $2::uuid AND type = $3
              AND status IN ('pending', 'approved')
              AND start_date <= $5::date AND end_date >= $4::date`,
          [session.user.companyId, String(leave.employee_id), String(leave.type), yearStart, yearEnd],
        );
        const usedOther = Math.max(0, Number(usedRes.rows?.[0]?.total || 0) - daysInYear);
        const remaining = Math.max(0, entitled - usedOther);
        if (daysInYear > remaining) {
          throw new Error(`Insufficient leave balance for ${y}: requested ${daysInYear} day(s), remaining ${remaining} of ${entitled}`);
        }
      }
    },
    compose: (p, session) => ({
      // approved_at is stamped on approval and PRESERVED afterwards
      // (COALESCE keeps the existing value when $3 is null on
      // reject/cancel) — cancelling must not erase who approved, or when.
      sql: `UPDATE leaves SET status = $1, approved_by = $2::uuid, approved_at = COALESCE($3::timestamptz, approved_at), updated_by = $4::uuid
            WHERE id = $5::uuid AND company_id = $6::uuid RETURNING id`,
      params: [
        p.status,
        session.user.id,
        p.status === 'approved' ? new Date().toISOString() : null,
        session.user.id,
        String(p.id),
        session.user.companyId,
      ],
    }),
  });

  // hr.deleteLeave
  registerRpc('hr.deleteLeave', {
    permission: 'hr.delete',
    paramCount: 2,
    compose: (p, session) => ({
      sql: 'DELETE FROM leaves WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // hr.getEndOfServices
  registerRpc('hr.getEndOfServices', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT eos.*, emp.full_name AS employee_name
              FROM end_of_service eos JOIN employees emp ON eos.employee_id = emp.id
             WHERE eos.company_id = $1::uuid
             ORDER BY eos.created_at DESC`,
      params: [session.user.companyId],
    }),
  });

  // hr.getEndOfServicesPaginated
  registerRpc('hr.getEndOfServicesPaginated', {
    paramCount: 5,
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = Math.max(0, (Number(p.page) || 1) - 1) * limit;
      // Phase-47: appended $5 (no renumbering) — server search pass.
      const search = TEXT_FILTER(p.search);
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                  FROM (SELECT COUNT(*)::int AS total_count
                          FROM end_of_service eos JOIN employees emp ON eos.employee_id = emp.id
                         WHERE eos.company_id = $1::uuid
                 AND ($2::text IS NULL OR eos.status = $2) AND ($5::text IS NULL OR emp.full_name ILIKE $5 OR eos.status ILIKE $5)) c
                  LEFT JOIN LATERAL (
                    SELECT * FROM (
                      SELECT eos.*, emp.full_name AS employee_name
                        FROM end_of_service eos JOIN employees emp ON eos.employee_id = emp.id
                       WHERE eos.company_id = $1::uuid
                 AND ($2::text IS NULL OR eos.status = $2) AND ($5::text IS NULL OR emp.full_name ILIKE $5 OR eos.status ILIKE $5)
                      ORDER BY eos.created_at DESC
                      LIMIT $3 OFFSET $4
                    ) _p
                  ) pg ON true`,
        params: [session.user.companyId, typeof p.status === 'string' && p.status ? p.status : null, limit, offset, search],
      };
    },
  });

  // hr.createEndOfService — 11 params
  registerRpc('hr.createEndOfService', {
    paramCount: 11,
    validate: async (p, session) => {
      if (!p.employeeId || !p.terminationDate) throw new Error('employeeId and terminationDate required');
      await assertCompanyReferences('employees', [p.employeeId], session.user.companyId, 'Employee not found in company');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO end_of_service (company_id, employee_id, termination_date, service_years, last_salary, eos_amount, reason, status, notes, created_by, updated_by)
            VALUES ($1::uuid, $2::uuid, $3::date, $4::numeric, $5::numeric, $6::numeric, $7, $8, $9, $10::uuid, $10::uuid)
            RETURNING id`,
      params: [
        session.user.companyId,
        String(p.employeeId),
        String(p.terminationDate),
        Number(p.serviceYears || 0),
        Number(p.lastSalary || 0),
        Number(p.eosAmount || 0),
        String(p.reason),
        // Always born a draft — approval books the accrual JE (renderer
        // path) and must go through that transition, never creation.
        'draft',
        p.notes || null,
        session.user.id,
      ],
    }),
  });

  // hr.updateEndOfServiceStatus — end_of_service HAS updated_at; kept.
  // 'approved' is REFUSED here: approval books the accrual JE (and closes
  // the employee card) in hrApi.updateEndOfServiceStatus's atomic
  // transaction. A bare status flip through this channel would approve
  // with no journal. Cancellation remains available.
  registerRpc('hr.updateEndOfServiceStatus', {
    paramCount: 4,
    validate: async (p, session) => {
      if (!p.id || !EOS_STATUSES.has(p.status)) throw new Error('id and valid status required');
      if (p.status === 'approved') throw new Error('EOS approval must go through the posting service (hrApi.updateEndOfServiceStatus) which books the accrual journal atomically — this channel cannot approve without a journal');
      const row = await pool.query('SELECT status, termination_date FROM end_of_service WHERE id = $1::uuid AND company_id = $2::uuid', [String(p.id), session.user.companyId]);
      if (!row.rows?.[0]) throw new Error('End-of-service record not found in company');
      const current = String(row.rows[0].status);
      if (current === 'approved' && p.status !== 'cancelled') throw new Error('Approved end-of-service records cannot be edited');
      if (current !== 'draft' && p.status !== 'cancelled') throw new Error('Invalid end-of-service status transition');
      if (p.status === 'approved') await assertPostingPeriodsOpen(session, row.rows[0].termination_date);
    },
    compose: (p, session) => ({
      sql: `UPDATE end_of_service SET status = $1, updated_by = $2::uuid, updated_at = NOW()
            WHERE id = $3::uuid AND company_id = $4::uuid RETURNING id`,
      params: [p.status, session.user.id, String(p.id), session.user.companyId],
    }),
  });

  // hr.deleteEndOfService
  registerRpc('hr.deleteEndOfService', {
    permission: 'hr.delete',
    paramCount: 2,
    compose: (p, session) => ({
      sql: 'DELETE FROM end_of_service WHERE id = $1::uuid AND company_id = $2::uuid',
      params: [String(p.id), session.user.companyId],
    }),
  });

  // hr.getHrKpis — company-wide aggregates in one statement. Every figure is
  // over the FULL tables (pages must not derive KPIs from their current
  // 25-row page). Aliases mirror the renderer mapping in hr/api.ts.
  // Phase-70: HR module-helper reads (policy settings, active payroll
  // components, used-leave days, period unpaid/absent days, period
  // overtime, default-account resolution) — the shared loaders behind
  // leave/payroll/EOS flows. Fixed slots; company from the session.
  registerRpc('hr.getHrPolicySettings', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT key, value FROM settings WHERE company_id = $1::uuid AND key LIKE 'hr.%'`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('hr.getActivePayrollComponents', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT code, name_ar, type, calculation_method, default_amount
              FROM payroll_components
             WHERE company_id = $1::uuid AND is_active = true
             ORDER BY type, code`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('hr.getUsedLeaveDays', {
    paramCount: 5,
    validate: (p) => {
      if (!UUID_RE.test(String(p.employeeId || ''))) throw new Error('employeeId must be a uuid');
      if (!p.leaveType || typeof p.leaveType !== 'string') throw new Error('leaveType required');
      const y = Number(p.year);
      if (!Number.isInteger(y) || y < 1900 || y > 2999) throw new Error('year must be a 4-digit year');
    },
    compose: (p, session) => ({
      sql: `SELECT COALESCE(SUM(LEAST(end_date, $5::date) - GREATEST(start_date, $4::date) + 1), 0) AS total FROM leaves
             WHERE company_id = $1::uuid AND employee_id = $2::uuid AND type = $3
               AND status IN ('pending', 'approved')
               AND start_date <= $5::date AND end_date >= $4::date`,
      params: [session.user.companyId, String(p.employeeId), String(p.leaveType), `${Number(p.year)}-01-01`, `${Number(p.year)}-12-31`],
    }),
  });

  registerRpc('hr.getPeriodUnpaidDays', {
    paramCount: 4,
    validate: (p) => {
      const ids = Array.isArray(p.employeeIds) ? p.employeeIds : null;
      if (!ids || ids.length > 10000 || ids.some((id) => !UUID_RE.test(String(id)))) throw new Error('employeeIds must be uuids');
      const dayRe = /^\d{4}-\d{2}-\d{2}$/;
      if (!dayRe.test(String(p.start || '')) || !dayRe.test(String(p.end || ''))) throw new Error('start/end must be YYYY-MM-DD');
    },
    compose: (p, session) => {
      const ids = Array.isArray(p.employeeIds) ? p.employeeIds.map(String) : [];
      return {
      sql: `SELECT employee_id, SUM(total) AS total FROM (
              SELECT employee_id, COALESCE(SUM(LEAST(end_date, $4::date) - GREATEST(start_date, $3::date) + 1), 0) AS total
                FROM leaves
               WHERE company_id = $1::uuid AND employee_id = ANY($2::uuid[]) AND type = 'unpaid' AND status = 'approved'
                 AND start_date <= $4::date AND end_date >= $3::date
               GROUP BY 1
              UNION ALL
              SELECT employee_id, COUNT(*)::int AS total
                FROM attendance
               WHERE company_id = $1::uuid AND employee_id = ANY($2::uuid[]) AND status = 'absent'
                 AND date >= $3::date AND date <= $4::date
               GROUP BY 1
            ) s GROUP BY employee_id`,
      params: [session.user.companyId, ids, String(p.start), String(p.end)],
      };
    },
  });

  registerRpc('hr.getPeriodOvertime', {
    paramCount: 4,
    validate: (p) => {
      const ids = Array.isArray(p.employeeIds) ? p.employeeIds : null;
      if (!ids || ids.length > 10000 || ids.some((id) => !UUID_RE.test(String(id)))) throw new Error('employeeIds must be uuids');
      const m = Number(p.month);
      const y = Number(p.year);
      if (!Number.isInteger(m) || m < 1 || m > 12) throw new Error('month must be 1..12');
      if (!Number.isInteger(y) || y < 1900 || y > 2999) throw new Error('year must be a 4-digit year');
    },
    compose: (p, session) => {
      const ids = Array.isArray(p.employeeIds) ? p.employeeIds.map(String) : [];
      return {
      sql: `SELECT employee_id, COALESCE(SUM(overtime_hours), 0) AS total FROM attendance
             WHERE company_id = $1::uuid AND employee_id = ANY($2::uuid[])
               AND EXTRACT(MONTH FROM date) = $3 AND EXTRACT(YEAR FROM date) = $4
             GROUP BY employee_id`,
      params: [session.user.companyId, ids, Number(p.month), Number(p.year)],
      };
    },
  });

  registerRpc('hr.resolveHrAccount', {
    paramCount: 3,
    validate: (p) => {
      if (!p.functionKey || typeof p.functionKey !== 'string') throw new Error('functionKey required');
      if (!p.fallbackCode || typeof p.fallbackCode !== 'string') throw new Error('fallbackCode required');
    },
    compose: (p, session) => ({
      sql: `SELECT account_id AS id FROM default_accounts WHERE company_id = $1::uuid AND function_key = $2
            UNION ALL
            SELECT id FROM accounts WHERE company_id = $1::uuid AND code = $3
            LIMIT 1`,
      params: [session.user.companyId, String(p.functionKey), String(p.fallbackCode)],
    }),
  });

  // Phase-71: delete-guard pre-reads for the three remaining divergent
  // HR deletes (employee history probe, payroll-run status, EOS status)
  // — the writes already ran typed channels; only these reads were raw.
  registerRpc('hr.getEmployeeHistoryRel', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT 'payroll_lines' AS rel FROM payroll_lines pl JOIN employees e ON pl.employee_id = e.id WHERE e.id = $1::uuid AND e.company_id = $2::uuid
            UNION ALL SELECT 'leaves' FROM leaves l JOIN employees e ON l.employee_id = e.id WHERE e.id = $1::uuid AND e.company_id = $2::uuid
            UNION ALL SELECT 'attendance' FROM attendance a JOIN employees e ON a.employee_id = e.id WHERE e.id = $1::uuid AND e.company_id = $2::uuid
            UNION ALL SELECT 'end_of_service' FROM end_of_service eos JOIN employees e ON eos.employee_id = e.id WHERE e.id = $1::uuid AND e.company_id = $2::uuid
            LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('hr.getPayrollRunById', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT * FROM payroll_runs WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('hr.getEndOfServiceById', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT * FROM end_of_service WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // Phase-72: payroll/leave creation pre-reads (period duplicate probe,
  // employees-by-ids fetch, active-employee list for preview, leave
  // overlap probe). Writes already ran typed channels in the renderer.
  registerRpc('hr.getPayrollRunByPeriod', {
    paramCount: 3,
    validate: (p) => {
      const m = Number(p.month);
      const y = Number(p.year);
      if (!Number.isInteger(m) || m < 1 || m > 12) throw new Error('month must be 1..12');
      if (!Number.isInteger(y) || y < 1900 || y > 2999) throw new Error('year must be a 4-digit year');
    },
    compose: (p, session) => ({
      sql: `SELECT id FROM payroll_runs WHERE company_id = $1::uuid AND month = $2 AND year = $3 AND status IN ('draft', 'posted') LIMIT 1`,
      params: [session.user.companyId, Number(p.month), Number(p.year)],
    }),
  });

  registerRpc('hr.getEmployeesByIds', {
    paramCount: 2,
    validate: (p) => {
      const ids = Array.isArray(p.employeeIds) ? p.employeeIds : null;
      if (!ids || ids.length > 10000 || ids.some((id) => !UUID_RE.test(String(id)))) throw new Error('employeeIds must be uuids');
    },
    compose: (p, session) => {
      const ids = p.employeeIds.map(String);
      return {
        sql: `SELECT id, full_name, base_salary, hire_date, termination_date, is_active FROM employees WHERE company_id = $1::uuid AND id = ANY($2::uuid[])`,
        params: [session.user.companyId, ids],
      };
    },
  });

  registerRpc('hr.getActiveEmployeesForPayroll', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT id, full_name, base_salary, hire_date, termination_date FROM employees WHERE company_id = $1::uuid AND is_active = true ORDER BY full_name`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('hr.getOverlappingLeave', {
    paramCount: 4,
    validate: (p) => {
      if (!UUID_RE.test(String(p.employeeId || ''))) throw new Error('employeeId must be a uuid');
      const dayRe = /^\d{4}-\d{2}-\d{2}$/;
      if (!dayRe.test(String(p.start || '')) || !dayRe.test(String(p.end || ''))) throw new Error('start/end must be YYYY-MM-DD');
    },
    compose: (p, session) => ({
      sql: `SELECT id, start_date, end_date FROM leaves
             WHERE company_id = $1::uuid AND employee_id = $2::uuid
               AND status IN ('pending', 'approved')
               AND daterange(start_date, end_date, '[]') && daterange($3::date, $4::date, '[]')
             LIMIT 1`,
      params: [session.user.companyId, String(p.employeeId), String(p.start), String(p.end)],
    }),
  });

  // Phase-73: EOS/provision guard reads (live-EOS probe, cash-box GL
  // account, active-employee salaries, 21504 provision balance).
  registerRpc('hr.getLiveEndOfService', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.employeeId || ''))) throw new Error('employeeId must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT status FROM end_of_service
             WHERE company_id = $1::uuid AND employee_id = $2::uuid AND status IN ('draft', 'approved', 'paid')
             LIMIT 1`,
      params: [session.user.companyId, String(p.employeeId)],
    }),
  });

  registerRpc('hr.getCashBoxAccount', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.cashBoxId || ''))) throw new Error('cashBoxId must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT account_id FROM cash_boxes WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
      params: [String(p.cashBoxId), session.user.companyId],
    }),
  });

  registerRpc('hr.getActiveEmployeeSalaries', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT id, base_salary FROM employees WHERE company_id = $1::uuid AND is_active = true`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('hr.getLeaveProvisionBalance', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT COALESCE(SUM(je.debit - je.credit), 0) AS bal
              FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id
              JOIN accounts a ON a.id = je.account_id
             WHERE je.company_id = $1::uuid AND t.status = 'posted' AND a.code = '21504'`,
      params: [session.user.companyId],
    }),
  });

  // Phase-74: payroll-run totals read for postPayrollRun (gross-up JE
  // inputs recomputed from stored lines, exactly as the renderer read).
  registerRpc('hr.getPayrollRunTotals', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT pr.run_number, pr.status, pr.month, pr.year,
                   COALESCE(SUM(pl.base_salary + pl.allowances + pl.overtime), 0) AS gross,
                   COALESCE(SUM(pl.deductions), 0) AS deductions,
                   COALESCE(SUM(pl.net_salary), 0) AS net
              FROM payroll_runs pr
              JOIN payroll_lines pl ON pl.payroll_run_id = pr.id
             WHERE pr.id = $1::uuid AND company_id = $2::uuid
             GROUP BY pr.run_number, pr.status, pr.month, pr.year`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // Phase-75: manufacturing account-resolver reads (by-code lookup,
  // default_accounts→code UNION resolution, product-type inventory
  // account) — the shared helpers behind work-order costing.
  registerRpc('manufacturing.getAccountByCode', {
    paramCount: 2,
    validate: (p) => { if (!p.code || typeof p.code !== 'string') throw new Error('code required'); },
    compose: (p, session) => ({
      sql: `SELECT id FROM accounts WHERE company_id = $1::uuid AND code = $2 LIMIT 1`,
      params: [session.user.companyId, String(p.code)],
    }),
  });

  registerRpc('manufacturing.resolveAccount', {
    paramCount: 3,
    validate: (p) => {
      if (!p.functionKey || typeof p.functionKey !== 'string') throw new Error('functionKey required');
      if (typeof p.fallbackCode !== 'string') throw new Error('fallbackCode must be a string');
    },
    compose: (p, session) => ({
      sql: `SELECT account_id AS id FROM default_accounts WHERE company_id = $1::uuid AND function_key = $2
            UNION ALL
            SELECT id FROM accounts WHERE company_id = $1::uuid AND code = $3
            LIMIT 1`,
      params: [session.user.companyId, String(p.functionKey), String(p.fallbackCode)],
    }),
  });

  registerRpc('manufacturing.getProductTypeInventoryAccount', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.productId || ''))) throw new Error('productId must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT pt.default_inventory_account_id
              FROM products p
              LEFT JOIN product_types pt ON pt.id = p.product_type_id
             WHERE p.id = $1::uuid AND p.company_id = $2::uuid LIMIT 1`,
      params: [String(p.productId), session.user.companyId],
    }),
  });

  // Phase-76: manufacturing lifecycle pre-reads (BOM availability lines,
  // work-order consumptions, cost inputs, batch-number probes).
  registerRpc('manufacturing.getBomAvailabilityLines', {
    paramCount: 3,
    validate: (p) => {
      if (!UUID_RE.test(String(p.bomId || ''))) throw new Error('bomId must be a uuid');
      if (!Number.isFinite(Number(p.batches)) || Number(p.batches) < 0) throw new Error('batches must be a non-negative number');
    },
    compose: (p, session) => ({
      sql: `SELECT l.material_id,
                   p.name_ar AS material_name,
                   l.quantity AS per_batch,
                   l.quantity * $3::numeric AS required,
                   COALESCE(SUM(s.quantity), 0) AS available
              FROM bom_lines l
              LEFT JOIN products p ON p.id = l.material_id
              LEFT JOIN stock s ON s.product_id = l.material_id AND s.company_id = $1::uuid
             WHERE l.bom_id = $2::uuid
             GROUP BY l.material_id, p.name_ar, l.quantity`,
      params: [session.user.companyId, String(p.bomId), Number(p.batches)],
    }),
  });

  registerRpc('manufacturing.getWorkOrderConsumptions', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT c.material_id, c.planned_quantity, c.unit_cost
              FROM work_order_consumptions c
              JOIN work_orders w ON w.id = c.work_order_id
             WHERE c.work_order_id = $1::uuid AND w.company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('manufacturing.getWorkOrderCostInputs', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT c.material_id, c.planned_quantity, c.unit_cost, w.production_costs, w.status
              FROM work_orders w
              JOIN work_order_consumptions c ON c.work_order_id = w.id
             WHERE w.id = $1::uuid AND w.company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('manufacturing.countWorkOrderBatches', {
    paramCount: 2,
    validate: (p) => { if (!p.prefix || typeof p.prefix !== 'string') throw new Error('prefix required'); },
    compose: (p, session) => ({
      sql: `SELECT COUNT(*)::int AS n FROM work_orders WHERE company_id = $1::uuid AND batch_number LIKE $2`,
      params: [session.user.companyId, String(p.prefix)],
    }),
  });

  registerRpc('manufacturing.workOrderBatchExists', {
    paramCount: 2,
    validate: (p) => { if (!p.batchNumber || typeof p.batchNumber !== 'string') throw new Error('batchNumber required'); },
    compose: (p, session) => ({
      sql: `SELECT 1 FROM work_orders WHERE company_id = $1::uuid AND batch_number = $2 LIMIT 1`,
      params: [session.user.companyId, String(p.batchNumber)],
    }),
  });

  // Phase-77: startWorkOrder reads (consumptions with available stock,
  // first warehouse, per-material issue warehouse resolution).
  registerRpc('manufacturing.getStartConsumptions', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT c.material_id, c.planned_quantity, c.unit_cost,
                   COALESCE(SUM(s.quantity), 0) AS available
              FROM work_order_consumptions c
              LEFT JOIN stock s ON s.product_id = c.material_id AND s.company_id = $2::uuid
             WHERE c.work_order_id = $1::uuid
             GROUP BY c.material_id, c.planned_quantity, c.unit_cost`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('manufacturing.getFirstWarehouse', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT id FROM warehouses WHERE company_id = $1 ORDER BY created_at ASC LIMIT 1`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('manufacturing.resolveIssueWarehouse', {
    paramCount: 4,
    validate: (p) => {
      if (!UUID_RE.test(String(p.materialId || ''))) throw new Error('materialId must be a uuid');
      if (p.preferredWarehouseId !== undefined && p.preferredWarehouseId !== null && !UUID_RE.test(String(p.preferredWarehouseId))) {
        throw new Error('preferredWarehouseId must be a uuid');
      }
      if (!Number.isFinite(Number(p.quantity))) throw new Error('quantity must be a finite number');
    },
    compose: (p, session) => ({
      sql: `SELECT COALESCE(
               (SELECT warehouse_id FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid AND warehouse_id = $3::uuid AND quantity >= $4::numeric LIMIT 1),
               (SELECT st.warehouse_id FROM stock st WHERE st.company_id = $1::uuid AND st.product_id = $2::uuid ORDER BY st.quantity DESC LIMIT 1)
             ) AS warehouse_id`,
      params: [session.user.companyId, String(p.materialId), p.preferredWarehouseId ? String(p.preferredWarehouseId) : null, Number(p.quantity)],
    }),
  });

  // Phase-78: completeWorkOrder reads (completion snapshot, GL account
  // balance probe, completion consumptions, product stock+cost).
  registerRpc('manufacturing.getWorkOrderForCompletion', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT w.status, w.quantity, w.produced_quantity, w.output_warehouse_id, w.bom_id, w.product_id,
                   w.order_number, w.production_costs, w.wip_materials_cost,
                   COALESCE(b.output_quantity, 1) AS bom_output_quantity
              FROM work_orders w
              LEFT JOIN boms b ON b.id = w.bom_id
             WHERE w.id = $1::uuid AND w.company_id = $2::uuid AND w.deleted_at IS NULL LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('manufacturing.getAccountBalance', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.accountId || ''))) throw new Error('accountId must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT COALESCE(SUM(debit - credit), 0) AS bal FROM journal_entries WHERE company_id = $1::uuid AND account_id = $2::uuid`,
      params: [session.user.companyId, String(p.accountId)],
    }),
  });

  registerRpc('manufacturing.getCompletionConsumptions', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT c.id, c.material_id, c.planned_quantity, c.actual_quantity, c.unit_cost, c.actual_unit_cost
              FROM work_order_consumptions c
              JOIN work_orders w ON w.id = c.work_order_id
             WHERE c.work_order_id = $1::uuid AND w.company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('manufacturing.getProductStockAndCost', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.productId || ''))) throw new Error('productId must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT (SELECT COALESCE(SUM(quantity), 0) FROM stock WHERE company_id = $1::uuid AND product_id = $2::uuid) AS q,
                   (SELECT cost_price FROM products WHERE id = $2::uuid AND company_id = $1::uuid) AS cost_price`,
      params: [session.user.companyId, String(p.productId)],
    }),
  });

  // Phase-79: richest-stock warehouse probe for cancelWorkOrder returns.
  registerRpc('manufacturing.getRichestStockWarehouse', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.materialId || ''))) throw new Error('materialId must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT st.warehouse_id FROM stock st WHERE st.company_id = $1::uuid AND st.product_id = $2::uuid ORDER BY st.quantity DESC LIMIT 1`,
      params: [session.user.companyId, String(p.materialId)],
    }),
  });

  // Phase-80: inventory select-list/KPI reads + simple writes behind
  // the remaining raw renderer paths.
  registerRpc('inventory.getProductsForSelect', {
    paramCount: 5,
    validate: (p) => {
      if (p.productTypeId && !UUID_RE.test(String(p.productTypeId))) throw new Error('productTypeId must be a uuid');
    },
    compose: (p, session) => {
      const limit = Math.max(1, Math.min(100, Number(p.limit) || 25));
      const search = typeof p.search === 'string' && p.search.trim() ? `%${p.search.trim()}%` : null;
      return {
        sql: `SELECT p.id, p.company_id, p.code, p.name_ar, p.name_en, p.barcode, p.sku, p.unit,
                     p.product_type_id, p.category_id, p.is_active, p.sale_price, p.cost_price, p.standard_cost
                FROM products p
               WHERE p.company_id = $1::uuid
                 AND ($2::boolean IS NULL OR p.is_active = $2)
                 AND ($3::uuid IS NULL OR p.product_type_id = $3)
                 AND ($4::text IS NULL OR (p.name_ar ILIKE $4 OR p.name_en ILIKE $4 OR p.code ILIKE $4 OR p.barcode ILIKE $4 OR p.sku ILIKE $4))
               ORDER BY p.code, p.name_ar
               LIMIT $5`,
        params: [session.user.companyId, p.isActive === undefined || p.isActive === null ? null : p.isActive === true, p.productTypeId ? String(p.productTypeId) : null, search, limit],
      };
    },
  });

  registerRpc('inventory.setProductStandardCost', {
    paramCount: 3,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!Number.isFinite(Number(p.standardCost))) throw new Error('standardCost must be a finite number');
    },
    compose: (p, session) => ({
      sql: `UPDATE products SET standard_cost = $3::numeric, updated_at = NOW() WHERE id = $2::uuid AND company_id = $1::uuid`,
      params: [session.user.companyId, String(p.id), Number(p.standardCost)],
    }),
  });

  registerRpc('inventory.createWarehouse', {
    paramCount: 6,
    validate: (p) => {
      if (!p.name || typeof p.name !== 'string') throw new Error('name required');
      if (p.branchId && !UUID_RE.test(String(p.branchId))) throw new Error('branchId must be a uuid');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO warehouses (company_id, name, code, branch_id, is_active, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
      params: [session.user.companyId, p.name, p.code ?? null, p.branchId ?? null, p.isActive ?? true, session.user.id],
    }),
  });

  registerRpc('inventory.getProductStock', {
    paramCount: 3,
    validate: (p) => {
      if (!UUID_RE.test(String(p.productId || ''))) throw new Error('productId must be a uuid');
      if (p.warehouseId && !UUID_RE.test(String(p.warehouseId))) throw new Error('warehouseId must be a uuid');
    },
    compose: (p, session) => ({
      sql: `SELECT * FROM stock WHERE product_id = $2::uuid AND company_id = $1::uuid AND ($3::uuid IS NULL OR warehouse_id = $3)`,
      params: [session.user.companyId, String(p.productId), p.warehouseId ? String(p.warehouseId) : null],
    }),
  });

  registerRpc('inventory.createProductCategory', {
    paramCount: 3,
    validate: (p) => {
      if (!p.name || typeof p.name !== 'string') throw new Error('name required');
      if (p.parentId && !UUID_RE.test(String(p.parentId))) throw new Error('parentId must be a uuid');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO product_categories (company_id, name, parent_id) VALUES ($1, $2, $3) RETURNING id`,
      params: [session.user.companyId, p.name, p.parentId ?? null],
    }),
  });

  registerRpc('inventory.updateProductCategory', {
    paramCount: null,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (p.parentId !== undefined && p.parentId !== null && !UUID_RE.test(String(p.parentId))) throw new Error('parentId must be a uuid');
    },
    compose: (p, session) => {
      const values = [session.user.companyId, String(p.id)];
      const fields = [];
      let idx = 3;
      if (p.name !== undefined) { fields.push(`name = $${idx++}`); values.push(p.name); }
      if (p.parentId !== undefined) { fields.push(`parent_id = $${idx++}`); values.push(p.parentId); }
      return {
        sql: `UPDATE product_categories SET ${fields.join(', ')} WHERE id = $2 AND company_id = $1`,
        params: values,
      };
    },
  });

  registerRpc('inventory.getInventoryKpisAggregates', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT COALESCE((SELECT SUM(s.quantity * p.cost_price) FROM stock s JOIN products p ON s.product_id = p.id WHERE p.company_id = $1::uuid AND p.is_active = true), 0) AS stock_value,
                   (SELECT COUNT(*)::int FROM stock s JOIN products p ON s.product_id = p.id WHERE p.company_id = $1::uuid AND p.is_active = true AND s.min_stock_alert IS NOT NULL AND s.quantity <= s.min_stock_alert) AS low_stock_items,
                   (SELECT COUNT(*)::int FROM warehouses WHERE company_id = $1::uuid) AS warehouse_count,
                   (SELECT COUNT(*)::int FROM stock_movements WHERE company_id = $1::uuid) AS stock_movements_count`,
      params: [session.user.companyId],
    }),
  });

  // Phase-81: stock-transfer lines read (company-scoped via EXISTS).
  registerRpc('inventory.getStockTransferLines', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.transferId || ''))) throw new Error('transferId must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT wl.id, wl.product_id, wl.quantity, p.name_ar AS product_name, p.code AS product_code
              FROM warehouse_transfer_lines wl
              LEFT JOIN products p ON p.id = wl.product_id
             WHERE wl.transfer_id = $1
               AND EXISTS (SELECT 1 FROM warehouse_transfers wt WHERE wt.id = wl.transfer_id AND wt.company_id = $2)
             ORDER BY p.name_ar`,
      params: [String(p.transferId), session.user.companyId],
    }),
  });

  // Phase-82: stock-adjustment posting reads (header snapshot + lines).
  registerRpc('inventory.getStockAdjustmentForPosting', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT sa.product_id, sa.warehouse_id, sa.system_qty, sa.actual_qty, sa.difference, sa.reason, sa.date, sa.unit_cost, p.name_ar AS product_name, p.cost_price
              FROM stock_adjustments sa LEFT JOIN products p ON p.id = sa.product_id
             WHERE sa.id = $1 AND sa.company_id = $2 AND sa.status IN ('draft','approved')`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('inventory.getStockAdjustmentLinesForPosting', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT sal.product_id, sal.warehouse_id, sal.system_qty, sal.actual_qty, sal.difference, sal.unit_cost, sal.reason, p.name_ar AS product_name, p.cost_price
              FROM stock_adjustment_lines sal LEFT JOIN products p ON p.id = sal.product_id
             WHERE sal.adjustment_id = $1::uuid AND sal.company_id = $2::uuid
             ORDER BY sal.created_at`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // Phase-83: purchases posting/conversion reads + OCC dynamic updates.
  registerRpc('purchases.getInvoiceLinesForPosting', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT pil.product_id, COALESCE(NULLIF(pil.base_quantity, 0), pil.quantity) AS bq, pil.line_total
              FROM purchase_invoice_lines pil
              JOIN purchase_invoices pi ON pi.id = pil.invoice_id
             WHERE pil.invoice_id = $1 AND pi.company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // purchases.updateOrder / purchases.updateReturn run as hand-rolled
  // transaction handlers (see below, next to purchases.updateInvoice) so the
  // header and its child lines are replaced atomically.

  registerRpc('purchases.claimOrderForConversion', {
    paramCount: 4,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (p.updatedBy !== undefined && p.updatedBy !== null && !UUID_RE.test(String(p.updatedBy))) throw new Error('updatedBy must be a uuid');
      if (!Array.isArray(p.statuses) || p.statuses.length === 0 || p.statuses.some((s) => typeof s !== 'string')) throw new Error('statuses must be a non-empty string array');
      // The claim's from-statuses are caller-controlled: whitelist them so a
      // direct RPC caller cannot re-claim an already-invoiced/cancelled order
      // by passing ['invoiced'] (mutual exclusion must not be caller-chosen).
      const CONVERTIBLE = ['draft', 'sent', 'partially_received', 'received'];
      if (p.statuses.some((s) => !CONVERTIBLE.includes(s))) throw new Error('statuses must be a subset of draft/sent/partially_received/received');
    },
    compose: (p, session) => ({
      sql: `UPDATE purchase_orders SET status = 'invoiced', updated_by = $3::uuid, updated_at = NOW()
             WHERE id = $1::uuid AND company_id = $2::uuid AND status = ANY($4::text[])
             RETURNING id`,
      params: [String(p.id), session.user.companyId, session.user.id, p.statuses],
    }),
  });

  registerRpc('purchases.releaseOrderClaim', {
    paramCount: 4,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (!p.previousStatus || typeof p.previousStatus !== 'string') throw new Error('previousStatus required');
      if (!['draft', 'sent', 'partially_received', 'received'].includes(p.previousStatus)) throw new Error('previousStatus must be a convertible order status');
    },
    compose: (p, session) => ({
      sql: `UPDATE purchase_orders SET status = $3, updated_by = $4::uuid, updated_at = NOW()
             WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'invoiced'
               AND NOT EXISTS (SELECT 1 FROM purchase_invoices WHERE purchase_order_id = $1::uuid AND company_id = $2::uuid)
             RETURNING id`,
      params: [String(p.id), session.user.companyId, String(p.previousStatus), session.user.id],
    }),
  });

  // Phase-84: purchase-return posting reads (draft snapshot + lines).
  registerRpc('purchases.getReturnForPosting', {
    paramCount: 3,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT pr.supplier_id, pr.total_amount, pr.subtotal, pr.vat_amount, pr.invoice_id, pr.return_number, pr.date, pr.payment_type, pr.cash_box_id, pr.currency_code, pr.exchange_rate, pr.base_currency_amount, s.name as supplier_name FROM purchase_returns pr LEFT JOIN suppliers s ON pr.supplier_id = s.id WHERE pr.id = $1::uuid AND pr.company_id = $2::uuid AND pr.status = $3 AND pr.deleted_at IS NULL`,
      params: [String(p.id), session.user.companyId, 'draft'],
    }),
  });

  registerRpc('purchases.getReturnLinesForPosting', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT prl.product_id, COALESCE(NULLIF(prl.base_quantity, 0), prl.quantity) AS bq
              FROM purchase_return_lines prl
              JOIN purchase_returns pr ON pr.id = prl.return_id
             WHERE prl.return_id = $1 AND pr.company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // Phase-86: sales posting reads (invoice draft snapshot, invoice
  // lines, return draft snapshot, return lines, source-invoice head).
  registerRpc('sales.getInvoiceForPostingSnapshot', {
    paramCount: 3,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT customer_id, total_amount, paid_amount, subtotal, discount_amount, vat_amount, invoice_number, date, payment_type, cash_box_id, base_currency_amount, exchange_rate FROM sales_invoices WHERE id = $1::uuid AND company_id = $2::uuid AND status = $3 AND deleted_at IS NULL`,
      params: [String(p.id), session.user.companyId, 'draft'],
    }),
  });

  registerRpc('sales.getInvoiceLinesForPosting', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT product_id, COALESCE(NULLIF(base_quantity, 0), quantity) AS bq, line_total
              FROM sales_invoice_lines
             WHERE invoice_id = $1
               AND EXISTS (SELECT 1 FROM sales_invoices WHERE id = invoice_id AND company_id = $2::uuid)`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('sales.getReturnForPostingSnapshot', {
    paramCount: 3,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT sr.customer_id, sr.total_amount, sr.subtotal, sr.vat_amount, sr.invoice_id, sr.return_number, sr.date, c.name as customer_name FROM sales_returns sr LEFT JOIN customers c ON sr.customer_id = c.id WHERE sr.id = $1::uuid AND sr.company_id = $2::uuid AND sr.status = $3 AND sr.deleted_at IS NULL`,
      params: [String(p.id), session.user.companyId, 'draft'],
    }),
  });

  registerRpc('sales.getReturnLinesForPosting', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT srl.product_id, COALESCE(NULLIF(srl.base_quantity, 0), srl.quantity) AS bq
              FROM sales_return_lines srl
              JOIN sales_returns sr ON sr.id = srl.return_id
             WHERE srl.return_id = $1 AND sr.company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  // Phase-87: CRM aggregates for reports & dashboard.
  registerRpc('crm.getLeadConversionStats', {
    paramCount: null,
    compose: (p, session) => {
      const conditions = ['company_id = $1::uuid'];
      const params = [session.user.companyId];
      if (p.fromDate) { params.push(String(p.fromDate)); conditions.push(`created_at >= $${params.length}::date`); }
      if (p.toDate) { params.push(String(p.toDate)); conditions.push(`created_at < ($${params.length}::date + INTERVAL '1 day')`); }
      return {
        sql: `SELECT status, source, COUNT(*)::int AS count FROM leads WHERE ${conditions.join(' AND ')} GROUP BY status, source`,
        params,
      };
    },
  });

  registerRpc('crm.getPipelineStats', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT o.stage, o.probability, o.value, c.name AS customer_name, u.full_name AS assigned_name
              FROM opportunities o
              LEFT JOIN customers c ON o.customer_id = c.id
              LEFT JOIN users u ON o.assigned_to = u.id
             WHERE o.company_id = $1::uuid AND o.stage NOT IN ('won', 'lost')`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('crm.getCrmDashboardKpis', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT
           (SELECT COUNT(*)::int FROM leads WHERE company_id = $1::uuid) AS leads_total,
           (SELECT COUNT(*)::int FROM leads WHERE company_id = $1::uuid AND status = 'converted') AS leads_converted,
           (SELECT COUNT(*)::int FROM opportunities WHERE company_id = $1::uuid AND stage NOT IN ('won','lost')) AS open_opportunities,
           (SELECT COALESCE(AVG(probability), 0)::float8 FROM opportunities WHERE company_id = $1::uuid AND stage NOT IN ('won','lost')) AS avg_probability,
           (SELECT COALESCE(SUM(value), 0)::float8 FROM opportunities WHERE company_id = $1::uuid AND stage NOT IN ('won','lost')) AS pipeline_value,
           (SELECT COUNT(*)::int FROM opportunities WHERE company_id = $1::uuid AND stage = 'won') AS won_count,
           (SELECT COUNT(*)::int FROM opportunities WHERE company_id = $1::uuid AND stage = 'lost') AS lost_count,
           (SELECT COALESCE(AVG(value), 0)::float8 FROM opportunities WHERE company_id = $1::uuid AND stage = 'won') AS avg_won_value,
           (SELECT COUNT(*)::int FROM tasks WHERE company_id = $1::uuid AND status = 'pending' AND due_date < CURRENT_DATE) AS overdue_tasks`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('crm.getOpportunityStageBreakdown', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT stage, COALESCE(SUM(value), 0) AS value, COUNT(*)::int AS cnt
              FROM opportunities
             WHERE company_id = $1::uuid
             GROUP BY stage
             ORDER BY MIN(CASE stage WHEN 'new' THEN 1 WHEN 'qualified' THEN 2 WHEN 'proposal' THEN 3 WHEN 'negotiation' THEN 4 WHEN 'won' THEN 5 WHEN 'lost' THEN 6 ELSE 7 END)`,
      params: [session.user.companyId],
    }),
  });

  // Phase-87: CRM page KPIs (whole-company aggregates).
  // Phase-87: CRM lead exact-duplicate probe (normalized name OR phone).
  // The normalized form travels from the renderer (shared normalizeArabic
  // util) — it is a value, never SQL.
  registerRpc('crm.findExactLeadDuplicate', {
    paramCount: 4,
    validate: (p) => {
      if (!p.name || typeof p.name !== 'string') throw new Error('name required');
      if (p.phone !== undefined && p.phone !== null && typeof p.phone !== 'string') throw new Error('phone must be a string');
    },
    compose: (p, session) => ({
      sql: `SELECT id, name FROM leads
              WHERE company_id = $1::uuid
                AND (LOWER(name) = LOWER($2) OR ($3::text IS NOT NULL AND phone = $4))
                AND status <> 'converted'
              LIMIT 1`,
      params: [session.user.companyId, String(p.name), p.phone ?? null, p.phone ?? null],
    }),
  });

  registerRpc('crm.getLeadKpis', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'new')::int AS new_leads,
                COUNT(*) FILTER (WHERE status = 'contacted')::int AS contacted,
                COUNT(*) FILTER (WHERE status = 'qualified')::int AS qualified,
                COUNT(*) FILTER (WHERE status = 'converted')::int AS converted,
                COUNT(*) FILTER (WHERE status = 'lost')::int AS lost,
                COALESCE(SUM(estimated_value) FILTER (WHERE status <> 'converted' AND status <> 'lost'), 0)::float8 AS pipeline_value
           FROM leads WHERE company_id = $1::uuid`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('crm.getOpportunityKpis', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE stage NOT IN ('won', 'lost'))::int AS open_count,
                COUNT(*) FILTER (WHERE stage = 'won')::int AS won,
                COUNT(*) FILTER (WHERE stage = 'lost')::int AS lost,
                COALESCE(SUM(value) FILTER (WHERE stage NOT IN ('won', 'lost')), 0)::float8 AS pipeline_value,
                COALESCE(SUM(value * probability / 100.0) FILTER (WHERE stage NOT IN ('won', 'lost')), 0)::float8 AS weighted_value,
                COALESCE(SUM(value) FILTER (WHERE stage = 'won'), 0)::float8 AS won_value
           FROM opportunities WHERE company_id = $1::uuid`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('crm.getTaskKpis', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
                COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
                COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
                COUNT(*) FILTER (WHERE status = 'pending' AND due_date < CURRENT_DATE)::int AS overdue
           FROM tasks WHERE company_id = $1::uuid`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('crm.getActivityKpis', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE type = 'call')::int AS calls,
                COUNT(*) FILTER (WHERE type = 'meeting')::int AS meetings,
                COALESCE(SUM(duration_minutes), 0)::int AS total_minutes
           FROM activities WHERE company_id = $1::uuid`,
      params: [session.user.companyId],
    }),
  });

  // Phase-90: POS shift snapshots for close/checkout guards.
  registerRpc('pos.getShiftForClose', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT id, status, cash_box_id, expected_amount, difference FROM pos_shifts WHERE id = $1::uuid AND company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId],
    }),
  });

  registerRpc('pos.getOpenShiftForCheckout', {
    paramCount: 3,
    validate: (p) => { if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT id, cash_box_id, status, user_id FROM pos_shifts WHERE id = $1::uuid AND company_id = $2::uuid AND status = $3`,
      params: [String(p.id), session.user.companyId, 'open'],
    }),
  });

  // Phase-91: valuation reads (settings method, product costs, FIFO
  // layers, stock balances, richest warehouse, opening layers).
  registerRpc('valuation.getMethod', {
    paramCount: 2,
    compose: (p, session) => ({
      sql: `SELECT value FROM settings WHERE company_id = $1 AND key = $2 LIMIT 1`,
      params: [session.user.companyId, String(p.key || 'inventory.valuation_method')],
    }),
  });

  registerRpc('valuation.setMethod', {
    paramCount: 3,
    validate: (p) => {
      if (!p.key || typeof p.key !== 'string') throw new Error('key required');
      if (!p.value || typeof p.value !== 'string') throw new Error('value required');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO settings (company_id, key, value, category)
            VALUES ($1::uuid, $2, $3, 'inventory')
            ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      params: [session.user.companyId, String(p.key), String(p.value)],
    }),
  });

  registerRpc('valuation.getProductCosts', {
    paramCount: null,
    validate: (p) => {
      const ids = Array.isArray(p.productIds) ? p.productIds : null;
      if (!ids || ids.length > 10000 || ids.some((id) => !UUID_RE.test(String(id)))) throw new Error('productIds must be uuids');
    },
    compose: (p, session) => {
      const ids = p.productIds.map(String);
      const placeholders = ids.map((_, i) => `$${i + 2}::uuid`).join(', ');
      return {
        sql: `SELECT id, COALESCE(cost_price, 0) AS cost_price, standard_cost, COALESCE(name_ar, '') AS name_ar
                FROM products WHERE company_id = $1 AND id IN (${placeholders})`,
        params: [session.user.companyId, ...ids],
      };
    },
  });

  registerRpc('valuation.getOldestLayerCosts', {
    paramCount: null,
    validate: (p) => {
      const ids = Array.isArray(p.productIds) ? p.productIds : null;
      if (!ids || ids.length > 10000 || ids.some((id) => !UUID_RE.test(String(id)))) throw new Error('productIds must be uuids');
    },
    compose: (p, session) => {
      const ids = p.productIds.map(String);
      const placeholders = ids.map((_, i) => `$${i + 2}::uuid`).join(', ');
      return {
        sql: `SELECT DISTINCT ON (product_id) product_id, unit_cost
                FROM inventory_layers
               WHERE company_id = $1 AND product_id IN (${placeholders}) AND qty_remaining > 0
               ORDER BY product_id, received_date ASC, created_at ASC`,
        params: [session.user.companyId, ...ids],
      };
    },
  });

  registerRpc('valuation.getOpenLayers', {
    paramCount: null,
    validate: (p) => {
      const ids = Array.isArray(p.productIds) ? p.productIds : null;
      if (!ids || ids.length > 10000 || ids.some((id) => !UUID_RE.test(String(id)))) throw new Error('productIds must be uuids');
    },
    compose: (p, session) => {
      const ids = p.productIds.map(String);
      const placeholders = ids.map((_, i) => `$${i + 2}::uuid`).join(', ');
      return {
        sql: `SELECT id, product_id, qty_remaining, unit_cost
                FROM inventory_layers
               WHERE company_id = $1 AND product_id IN (${placeholders}) AND qty_remaining > 0
               ORDER BY product_id, received_date ASC, created_at ASC`,
        params: [session.user.companyId, ...ids],
      };
    },
  });

  registerRpc('valuation.getFirstWarehouse', {
    paramCount: 1,
    compose: (p, session) => ({
      sql: `SELECT id FROM warehouses WHERE company_id = $1 ORDER BY created_at LIMIT 1`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('valuation.getRichestWarehouse', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.productId || ''))) throw new Error('productId must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT COALESCE(
               (SELECT warehouse_id FROM stock WHERE product_id = $2::uuid AND company_id = $1::uuid ORDER BY quantity DESC LIMIT 1),
               (SELECT id FROM warehouses WHERE company_id = $1::uuid ORDER BY created_at LIMIT 1)
             ) AS warehouse_id`,
      params: [session.user.companyId, String(p.productId)],
    }),
  });

  registerRpc('valuation.getStockBalances', {
    paramCount: null,
    validate: (p) => {
      const ids = Array.isArray(p.productIds) ? p.productIds : null;
      if (!ids || ids.length > 10000 || ids.some((id) => !UUID_RE.test(String(id)))) throw new Error('productIds must be uuids');
    },
    compose: (p, session) => {
      const ids = p.productIds.map(String);
      const placeholders = ids.map((_, i) => `$${i + 2}::uuid`).join(', ');
      return {
        sql: `SELECT product_id, COALESCE(SUM(quantity), 0) AS q FROM stock
               WHERE company_id = $1 AND product_id IN (${placeholders}) GROUP BY product_id`,
        params: [session.user.companyId, ...ids],
      };
    },
  });

  registerRpc('valuation.ensureOpeningLayers', {
    paramCount: 2,
    validate: (p) => { if (!p.asOfDate || typeof p.asOfDate !== 'string') throw new Error('asOfDate required'); },
    compose: (p, session) => ({
      sql: `INSERT INTO inventory_layers (company_id, product_id, warehouse_id, qty_remaining, unit_cost, received_date, source_ref)
            SELECT s.company_id, s.product_id, s.warehouse_id, s.quantity, COALESCE(NULLIF(p.cost_price, 0), 0), $2::date, 'OPENING-METHOD-CHANGE'
              FROM stock s
              JOIN products p ON p.id = s.product_id
             WHERE s.company_id = $1::uuid AND s.quantity > 0
               AND NOT EXISTS (
                 SELECT 1 FROM inventory_layers l
                  WHERE l.company_id = s.company_id AND l.product_id = s.product_id
               )
            RETURNING id`,
      params: [session.user.companyId, String(p.asOfDate)],
    }),
  });

  registerRpc('hr.getHrKpis', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT (SELECT COUNT(*) FROM employees WHERE company_id = $1::uuid)::int AS total_employees,
                   (SELECT COUNT(*) FROM employees WHERE company_id = $1::uuid AND is_active = true)::int AS active_employees,
                   (SELECT COUNT(*) FROM employees WHERE company_id = $1::uuid AND is_active = false)::int AS inactive_employees,
                   (SELECT COALESCE(SUM(base_salary), 0) FROM employees WHERE company_id = $1::uuid AND is_active = true) AS active_payroll_mass,
                   (SELECT COUNT(*) FROM leaves WHERE company_id = $1::uuid AND status = 'pending')::int AS pending_leaves,
                   (SELECT COUNT(*) FROM leaves WHERE company_id = $1::uuid AND status = 'approved')::int AS approved_leaves,
                   (SELECT COUNT(*) FROM leaves WHERE company_id = $1::uuid AND status = 'rejected')::int AS rejected_leaves,
                   (SELECT COUNT(*) FROM payroll_runs WHERE company_id = $1::uuid AND status = 'draft')::int AS payroll_drafts,
                   (SELECT COUNT(*) FROM payroll_runs WHERE company_id = $1::uuid AND status = 'posted')::int AS payroll_posted,
                   (SELECT COUNT(*) FROM end_of_service WHERE company_id = $1::uuid AND status = 'draft')::int AS eos_drafts,
                   (SELECT COUNT(*) FROM end_of_service WHERE company_id = $1::uuid AND status = 'approved')::int AS eos_approved,
                   (SELECT COALESCE(SUM(eos_amount), 0) FROM end_of_service WHERE company_id = $1::uuid AND status IN ('draft', 'approved', 'paid')) AS eos_liability,
                   (SELECT COALESCE(SUM(pl.net_salary), 0)
                      FROM payroll_lines pl
                      JOIN payroll_runs pr ON pl.payroll_run_id = pr.id
                      JOIN employees e ON pl.employee_id = e.id
                     WHERE pr.company_id = $1::uuid AND e.company_id = $1::uuid AND pr.status = 'posted') AS total_payroll`,
      params: [session.user.companyId],
    }),
  });

  // ── hr.departments + hr.payroll-components (Phase 0 tranche 9) ───────────
  // Reference CRUD that Phase 74 added straight to `adapter.query`, so unlike
  // the rest of hr it had no channel and its SQL text crossed the process
  // boundary on the desktop. Lifted, not retyped: the statements below are the
  // renderer ones with the company parameter replaced by the session company.
  //
  // `affects_gross_salary` / `affects_tax` / `affects_social_insurance` are
  // DERIVED from the type in both implementations and are not payload fields —
  // a payload that could set them would let a caller mark a deduction as part
  // of gross salary and change every payroll total downstream.
  const PAYROLL_COMPONENT_TYPES = new Set(['earning', 'deduction', 'tax', 'insurance', 'net']);
  const PAYROLL_COMPONENT_METHODS = new Set(['fixed', 'percentage', 'formula']);

  registerRpc('hr.getDepartments', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: `SELECT d.id, d.company_id, d.name, d.manager_id, mu.full_name AS manager_name,
                   (SELECT COUNT(*)::int FROM employees e WHERE e.department_id = d.id AND e.company_id = d.company_id) AS employee_count
              FROM departments d
              LEFT JOIN users mu ON d.manager_id = mu.id
             WHERE d.company_id = $1::uuid
             ORDER BY d.name`,
      params: [session.user.companyId],
    }),
  });

  registerRpc('hr.createDepartment', {
    paramCount: 4,
    validate: (p) => {
      if (!String(p.name || '').trim()) throw new Error('اسم القسم مطلوب.');
    },
    compose: (p, session) => ({
      sql: `INSERT INTO departments (company_id, name, manager_id, created_by, updated_by)
            VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $4::uuid) RETURNING id`,
      params: [
        session.user.companyId,
        String(p.name).trim(),
        UUID_FILTER(p.managerId),
        session.user.id,
      ],
    }),
  });

  // Partial update. The renderer sends only the keys the form changed; the
  // COLUMN list is decided here, so the caller cannot name one — a payload
  // naming `company_id` or `created_by` has no effect because neither string
  // appears in this file.
  registerRpc('hr.updateDepartment', {
    paramCount: null, // dynamic: the SET clause length follows the payload
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (p.name === undefined && p.managerId === undefined) throw new Error('nothing to update');
      if (p.name !== undefined && !String(p.name).trim()) throw new Error('اسم القسم مطلوب.');
    },
    compose: (p, session) => {
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.name !== undefined) { fields.push(`name = $${idx++}`); values.push(String(p.name).trim()); }
      if (p.managerId !== undefined) { fields.push(`manager_id = $${idx++}::uuid`); values.push(p.managerId || null); }
      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(session.user.id);
      const whereIdx = idx;
      values.push(String(p.id));
      values.push(session.user.companyId);
      const sql = `UPDATE departments SET ${fields.join(', ')} WHERE id = $${whereIdx}::uuid AND company_id = $${whereIdx + 1}::uuid`;
      return { sql, params: values };
    },
  });

  // The guard asks whether employees still point here, so it is a fact from the
  // database and belongs in this process rather than in the renderer — a second
  // copy of the same rule is not defence in depth, it is a second thing to
  // drift. One statement, so the count and the delete cannot interleave and see
  // different snapshots. Message text lifted from the renderer, unparenthesised,
  // because `(` and `)` look directional inside a pattern.
  registerRpc('hr.deleteDepartment', {
    paramCount: 2,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      // `HAVING count(*) > 0` is load-bearing. A bare aggregate always returns
      // exactly one row — even when the count is zero — so `NOT EXISTS (SELECT 1
      // FROM refs)` is then ALWAYS false and the delete never fires: verified on
      // PGlite, an empty department came back deleted=0 with the row still
      // there. HAVING turns "no references" into zero rows, which is what
      // NOT EXISTS is asking. This is the shape inventory.deleteWarehouse uses,
      // and the reason it was worth copying rather than writing.
      sql: `WITH refs AS (
              SELECT count(*)::int AS linked FROM employees
               WHERE department_id = $1::uuid AND company_id = $2::uuid
              HAVING count(*) > 0
            ), del AS (
              DELETE FROM departments d
               WHERE d.id = $1::uuid AND d.company_id = $2::uuid
                 AND NOT EXISTS (SELECT 1 FROM refs)
              RETURNING d.id
            )
            SELECT COALESCE((SELECT linked FROM refs), 0) AS linked,
                   (SELECT count(*) FROM del) AS deleted`,
      params: [String(p.id), session.user.companyId],
    }),
    mapResult: (rows) => {
      const r = rows && rows[0];
      if (r && Number(r.deleted) === 0) {
        const linked = Number(r.linked || 0);
        if (linked > 0) {
          throw new Error(`لا يمكن حذف القسم لوجود ${linked} موظف مرتبط به — انقل الموظفين إلى قسم آخر أولاً.`);
        }
        // linked = 0 AND deleted = 0 means there was no such department. The
        // renderer returned success for this case, because DELETE of a missing
        // row is not an error in PostgreSQL; saying so out loud is the honest
        // answer, and it is the only way a caller learns the id was wrong.
        throw new Error('القسم غير موجود.');
      }
      return rows;
    },
  });

  registerRpc('hr.getPayrollComponentsList', {
    paramCount: 1,
    compose: (_p, session) => ({
      sql: 'SELECT * FROM payroll_components WHERE company_id = $1::uuid ORDER BY type, name_ar',
      params: [session.user.companyId],
    }),
  });

  registerRpc('hr.createPayrollComponent', {
    // 12 = company + nameAr + nameEn + code + type + method + defaultAmount +
    // the three derived affect_* flags + isActive + the session user (which
    // fills both audit columns, so it is passed once and bound twice).
    paramCount: 12,
    validate: (p) => {
      if (!String(p.nameAr || '').trim()) throw new Error('اسم المكوّن بالعربية مطلوب.');
      if (!PAYROLL_COMPONENT_TYPES.has(p.type)) throw new Error('نوع المكوّن غير صالح (earning/deduction/tax/insurance/net).');
      if (p.calculationMethod !== undefined && !PAYROLL_COMPONENT_METHODS.has(p.calculationMethod)) {
        throw new Error('طريقة الحساب غير صالحة.');
      }
    },
    compose: (p, session) => {
      const type = String(p.type);
      return {
        sql: `INSERT INTO payroll_components (company_id, name_ar, name_en, code, type, calculation_method, default_amount, affects_gross_salary, affects_tax, affects_social_insurance, is_active, created_by, updated_by)
              VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::uuid, $12::uuid) RETURNING id`,
        params: [
          session.user.companyId,
          String(p.nameAr).trim(),
          p.nameEn || null,
          p.code || null,
          type,
          PAYROLL_COMPONENT_METHODS.has(p.calculationMethod) ? p.calculationMethod : 'fixed',
          p.defaultAmount == null ? 0 : Number(p.defaultAmount),
          type === 'earning',
          type === 'tax',
          type === 'insurance',
          p.isActive === undefined ? true : Boolean(p.isActive),
          session.user.id,
        ],
      };
    },
  });

  // Partial update, same shape as hr.updateDepartment. `type` is re-validated
  // here because it decides the three derived affect_* columns below.
  registerRpc('hr.updatePayrollComponent', {
    paramCount: null, // dynamic: the SET clause length follows the payload
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
      if (p.type !== undefined && !PAYROLL_COMPONENT_TYPES.has(p.type)) throw new Error('نوع المكوّن غير صالح.');
      if (p.calculationMethod !== undefined && !PAYROLL_COMPONENT_METHODS.has(p.calculationMethod)) {
        throw new Error('طريقة الحساب غير صالحة.');
      }
    },
    compose: (p, session) => {
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.nameAr !== undefined) { fields.push(`name_ar = $${idx++}`); values.push(String(p.nameAr).trim()); }
      if (p.nameEn !== undefined) { fields.push(`name_en = $${idx++}`); values.push(p.nameEn || null); }
      if (p.code !== undefined) { fields.push(`code = $${idx++}`); values.push(p.code || null); }
      if (p.type !== undefined) { fields.push(`type = $${idx++}`); values.push(p.type); }
      if (p.calculationMethod !== undefined) { fields.push(`calculation_method = $${idx++}`); values.push(p.calculationMethod); }
      if (p.defaultAmount !== undefined) { fields.push(`default_amount = $${idx++}`); values.push(p.defaultAmount); }
      if (p.isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(p.isActive); }
      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(session.user.id);
      fields.push('updated_at = NOW()');
      const whereIdx = idx;
      values.push(String(p.id));
      values.push(session.user.companyId);
      const sql = `UPDATE payroll_components SET ${fields.join(', ')} WHERE id = $${whereIdx}::uuid AND company_id = $${whereIdx + 1}::uuid`;
      return { sql, params: values };
    },
  });

  /**
   * Soft delete only — components may be referenced by past payroll runs, so a
   * hard delete would rewrite history. Deactivation keeps the rows addressable.
   */
  registerRpc('hr.deactivatePayrollComponent', {
    paramCount: 3,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => ({
      sql: `UPDATE payroll_components SET is_active = false, updated_by = $3::uuid, updated_at = NOW()
             WHERE id = $1::uuid AND company_id = $2::uuid`,
      params: [String(p.id), session.user.companyId, session.user.id],
    }),
  });

  // ── sales (Phase 4 slice 10) ──────────────────────────────────────────────
  // All sales queries derive `company_id` and audit `user_id` from the
  // authenticated session (never from the renderer payload). create* use CTEs
  // with VALUES joins so header + lines insert atomically; update* run as
  // transactions (dynamic header SET + optional line rebuild); delete* / post*
  // use guarded CTEs so rows only change when the business rules allow it.

  // sales.getCustomers — computed balance so list/KPIs always match the statement
  // Reference data: visible to everyone who works with sales/POS documents
  // (the balance JOINs span accounting/POS tables — endpoint gate replaces
  // per-table demands so a sales rep isn't locked out of the picker).
  registerRpc('sales.getCustomers', {
    anyOf: ['sales.view', 'sales.own', 'sales.create', 'pos.view', 'pos.own', 'pos.create', 'reports.view'],
    skipTablePermissions: true,
    compose: (p, session) => ({
      sql: `SELECT c.*,
                (COALESCE(c.opening_balance,0)
                 + COALESCE((SELECT SUM(COALESCE(i.base_currency_amount, i.total_amount)) FROM sales_invoices i WHERE i.customer_id = c.id AND i.company_id = c.company_id AND i.status <> 'cancelled' AND i.deleted_at IS NULL AND COALESCE(i.payment_type, 'credit') <> 'cash'),0)
                 - COALESCE((SELECT SUM(COALESCE(rv.base_currency_amount, rv.amount)) FROM receipt_vouchers rv WHERE rv.customer_id = c.id AND rv.company_id = c.company_id AND rv.status = 'posted' AND rv.deleted_at IS NULL),0)
                 - COALESCE((SELECT SUM(pp.amount) FROM pos_payments pp JOIN sales_invoices i ON i.id = pp.invoice_id AND COALESCE(i.payment_type, 'credit') <> 'cash' WHERE pp.company_id = c.company_id AND pp.method = 'cash' AND i.customer_id = c.id AND i.company_id = c.company_id),0)
                 - COALESCE((SELECT SUM(total_amount) FROM sales_returns sr WHERE sr.customer_id = c.id AND sr.company_id = c.company_id AND sr.status = 'posted' AND sr.deleted_at IS NULL),0)
                ) AS computed_balance
         FROM customers c WHERE c.company_id = $1::uuid ORDER BY c.name ASC`,
      params: [session.user.companyId],
    }),
    paramCount: 1,
  });

  // sales.getCustomersPaginated — computed balance so list/KPIs always match the statement
  registerRpc('sales.getCustomersPaginated', {
    anyOf: ['sales.view', 'sales.own', 'sales.create', 'pos.view', 'pos.own', 'pos.create', 'reports.view'],
    skipTablePermissions: true,
    compose: (p, session) => {
      const page = Math.max(1, Number(p.page) || 1);
      const pageSize = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = (page - 1) * pageSize;
      const isActive = p.isActive === undefined || p.isActive === null ? null : (p.isActive === true || p.isActive === 'true');
      return {
        sql: `SELECT c.*, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count,
                             COUNT(*) FILTER (WHERE cb.is_active)::int AS agg_active_count,
                             COALESCE(SUM(cb.bal), 0) AS agg_total_balance,
                             COALESCE(SUM(GREATEST(cb.bal, 0)), 0) AS agg_receivable_total,
                             COALESCE(SUM(ABS(LEAST(cb.bal, 0))), 0) AS agg_credit_total
                        FROM (SELECT c.is_active, (COALESCE(c.opening_balance,0)
                 + COALESCE((SELECT SUM(COALESCE(i.base_currency_amount, i.total_amount)) FROM sales_invoices i WHERE i.customer_id = c.id AND i.company_id = c.company_id AND i.status <> 'cancelled' AND i.deleted_at IS NULL AND COALESCE(i.payment_type, 'credit') <> 'cash'),0)
                 - COALESCE((SELECT SUM(COALESCE(rv.base_currency_amount, rv.amount)) FROM receipt_vouchers rv WHERE rv.customer_id = c.id AND rv.company_id = c.company_id AND rv.status = 'posted' AND rv.deleted_at IS NULL),0)
                 - COALESCE((SELECT SUM(pp.amount) FROM pos_payments pp JOIN sales_invoices i ON i.id = pp.invoice_id AND COALESCE(i.payment_type, 'credit') <> 'cash' WHERE pp.company_id = c.company_id AND pp.method = 'cash' AND i.customer_id = c.id AND i.company_id = c.company_id),0)
                 - COALESCE((SELECT SUM(total_amount) FROM sales_returns sr WHERE sr.customer_id = c.id AND sr.company_id = c.company_id AND sr.status = 'posted' AND sr.deleted_at IS NULL),0)
                ) AS bal FROM customers c
                       WHERE c.company_id = $1::uuid AND ($2::boolean IS NULL OR c.is_active = $2) AND ($3::text IS NULL OR c.name ILIKE $3 OR c.phone ILIKE $3 OR c.code ILIKE $3)) cb) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT c.*, (COALESCE(c.opening_balance,0)
                 + COALESCE((SELECT SUM(COALESCE(i.base_currency_amount, i.total_amount)) FROM sales_invoices i WHERE i.customer_id = c.id AND i.company_id = c.company_id AND i.status <> 'cancelled' AND i.deleted_at IS NULL AND COALESCE(i.payment_type, 'credit') <> 'cash'),0)
                 - COALESCE((SELECT SUM(COALESCE(rv.base_currency_amount, rv.amount)) FROM receipt_vouchers rv WHERE rv.customer_id = c.id AND rv.company_id = c.company_id AND rv.status = 'posted' AND rv.deleted_at IS NULL),0)
                 - COALESCE((SELECT SUM(pp.amount) FROM pos_payments pp JOIN sales_invoices i ON i.id = pp.invoice_id AND COALESCE(i.payment_type, 'credit') <> 'cash' WHERE pp.company_id = c.company_id AND pp.method = 'cash' AND i.customer_id = c.id AND i.company_id = c.company_id),0)
                 - COALESCE((SELECT SUM(total_amount) FROM sales_returns sr WHERE sr.customer_id = c.id AND sr.company_id = c.company_id AND sr.status = 'posted' AND sr.deleted_at IS NULL),0)
                ) AS computed_balance
                      FROM customers c
                     WHERE c.company_id = $1::uuid AND ($2::boolean IS NULL OR c.is_active = $2) AND ($3::text IS NULL OR c.name ILIKE $3 OR c.phone ILIKE $3 OR c.code ILIKE $3)
                    ORDER BY c.name ASC
                    LIMIT $4 OFFSET $5
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, isActive, TEXT_FILTER(p.search), pageSize, offset],
      };
    },
    paramCount: 5,
  });

  // sales.getCustomerById — computed balance
  registerRpc('sales.getCustomerById', {
    anyOf: ['sales.view', 'sales.own', 'sales.create', 'pos.view', 'pos.own', 'pos.create', 'reports.view'],
    skipTablePermissions: true,
    compose: (p, session) => ({
      sql: `SELECT c.*,
                (COALESCE(c.opening_balance,0)
                 + COALESCE((SELECT SUM(COALESCE(i.base_currency_amount, i.total_amount)) FROM sales_invoices i WHERE i.customer_id = c.id AND i.company_id = c.company_id AND i.status <> 'cancelled' AND i.deleted_at IS NULL AND COALESCE(i.payment_type, 'credit') <> 'cash'),0)
                 - COALESCE((SELECT SUM(COALESCE(rv.base_currency_amount, rv.amount)) FROM receipt_vouchers rv WHERE rv.customer_id = c.id AND rv.company_id = c.company_id AND rv.status = 'posted' AND rv.deleted_at IS NULL),0)
                 - COALESCE((SELECT SUM(pp.amount) FROM pos_payments pp JOIN sales_invoices i ON i.id = pp.invoice_id AND COALESCE(i.payment_type, 'credit') <> 'cash' WHERE pp.company_id = c.company_id AND pp.method = 'cash' AND i.customer_id = c.id AND i.company_id = c.company_id),0)
                 - COALESCE((SELECT SUM(total_amount) FROM sales_returns sr WHERE sr.customer_id = c.id AND sr.company_id = c.company_id AND sr.status = 'posted' AND sr.deleted_at IS NULL),0)
                ) AS computed_balance
         FROM customers c WHERE c.id = $1::uuid AND c.company_id = $2::uuid LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // sales.getLastPartyPrice — this customer's last transacted price for a
  // product (posted tier first, drafts second; see lastPartyPrice.ts).
  // Endpoint-gated reference read: any working sales/POS right may price.
  registerRpc('sales.getLastPartyPrice', {
    anyOf: ['sales.view', 'sales.own', 'sales.create', 'sales.edit', 'sales.post', 'pos.view', 'pos.own', 'pos.create', 'pos.post', 'reports.view'],
    skipTablePermissions: true,
    paramCount: 3,
    validate: (p) => {
      if (!p.customerId || !p.productId) throw new Error('customerId and productId required');
    },
    compose: (p, session) => ({
      sql: `SELECT l.unit_price, l.unit_factor, l.unit_id, l.currency_code, l.exchange_rate,
                   i.date::text AS doc_date, i.invoice_number AS doc_number,
                   (i.status = 'draft') AS is_draft
            FROM sales_invoice_lines l
            JOIN sales_invoices i ON i.id = l.invoice_id
            WHERE i.company_id = $1::uuid AND i.customer_id = $2::uuid AND l.product_id = $3::uuid
              AND i.status <> 'cancelled' AND i.deleted_at IS NULL
            ORDER BY CASE WHEN i.status = 'draft' THEN 1 ELSE 0 END, i.date DESC, i.created_at DESC
            LIMIT 20`,
      params: [session.user.companyId, String(p.customerId), String(p.productId)],
    }),
  });

  // sales.createCustomer
  registerRpc('sales.createCustomer', {
    compose: (p, session) => ({
      sql: `INSERT INTO customers (company_id, code, name, phone, email, address, tax_number, credit_limit, balance, is_active, created_by, updated_by) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::uuid, $12::uuid) RETURNING id`,
      params: [session.user.companyId, String(p.code || ''), String(p.name || ''), p.phone || null, p.email || null, p.address || null, p.taxNumber || null, Number(p.creditLimit) || 0, Number(p.balance) || 0, p.isActive !== false, session.user.id, session.user.id],
    }),
    paramCount: 12,
    validate: (p) => {
      if (!p.code) throw new Error('code required');
      if (!p.name) throw new Error('name required');
    },
  });

  // sales.updateCustomer
  registerRpc('sales.updateCustomer', {
    compose: (p, session) => {
      const cid = session.user.companyId;
      const uid = session.user.id;
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.code !== undefined) { fields.push(`code = $${idx++}`); values.push(p.code); }
      if (p.name !== undefined) { fields.push(`name = $${idx++}`); values.push(p.name); }
      if (p.phone !== undefined) { fields.push(`phone = $${idx++}`); values.push(p.phone || null); }
      if (p.email !== undefined) { fields.push(`email = $${idx++}`); values.push(p.email || null); }
      if (p.address !== undefined) { fields.push(`address = $${idx++}`); values.push(p.address || null); }
      if (p.taxNumber !== undefined) { fields.push(`tax_number = $${idx++}`); values.push(p.taxNumber || null); }
      if (p.creditLimit !== undefined) { fields.push(`credit_limit = $${idx++}::numeric`); values.push(Number(p.creditLimit) || 0); }
      if (p.balance !== undefined) { fields.push(`balance = $${idx++}::numeric`); values.push(Number(p.balance) || 0); }
      if (p.isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(p.isActive === true || p.isActive === 'true'); }
      fields.push(`updated_by = $${idx++}::uuid`, `updated_at = NOW()`);
      values.push(uid);
      values.push(String(p.id), cid);
      return {
        sql: `UPDATE customers SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid`,
        params: values,
      };
    },
    paramCount: null,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // sales.deleteCustomer — guard + delete in ONE main-process statement.
  // The renderer's five-table reference probe cannot cross the raw-SQL tenant
  // gate on desktop: unqualified `company_id = $2` predicates cannot be attributed
  // to a table when several tenant tables appear in one statement, so the
  // probe was rejected with "Cross-company access denied" and NO customer could
  // be deleted — not even one with zero documents. The database fact is decided
  // here instead, from one snapshot, exactly like inventory.deleteWarehouse /
  // inventory.deleteProduct. The renderer keeps its probe only for PGlite.
  registerRpc('sales.deleteCustomer', {
    permission: 'sales.delete',
    paramCount: 3,
    validate: (p) => {
      if (!UUID_RE.test(String(p.id || ''))) throw new Error('id must be a uuid');
    },
    compose: (p, session) => {
      const ownerId = isOwnOnly(session, 'sales') ? session.user.id : null;
      return {
        sql: `WITH refs AS (
                SELECT source, count(*)::int AS count FROM (
                  SELECT 'sales_invoices' AS source FROM sales_invoices si WHERE si.customer_id = $1::uuid AND si.company_id = $2::uuid
                  UNION ALL SELECT 'quotations' FROM quotations q WHERE q.customer_id = $1::uuid AND q.company_id = $2::uuid
                  UNION ALL SELECT 'sales_returns' FROM sales_returns sr WHERE sr.customer_id = $1::uuid AND sr.company_id = $2::uuid
                  UNION ALL SELECT 'receipt_vouchers' FROM receipt_vouchers rv WHERE rv.customer_id = $1::uuid AND rv.company_id = $2::uuid
                  UNION ALL SELECT 'pos_payments' FROM pos_payments pp JOIN sales_invoices si2 ON si2.id = pp.invoice_id AND si2.company_id = $2::uuid WHERE si2.customer_id = $1::uuid AND pp.company_id = $2::uuid
                ) t GROUP BY source HAVING count(*) > 0 ORDER BY source
              ), check_row AS (
                SELECT id FROM customers WHERE id = $1::uuid AND company_id = $2::uuid AND ($3::uuid IS NULL OR created_by = $3::uuid)
              ), del AS (
                DELETE FROM customers c
                 WHERE c.id = $1::uuid AND c.company_id = $2::uuid
                   AND ($3::uuid IS NULL OR c.created_by = $3::uuid)
                   AND NOT EXISTS (SELECT 1 FROM refs)
                RETURNING c.id
              )
              SELECT (SELECT COALESCE(json_agg(json_build_object('source', source, 'count', count) ORDER BY source), '[]'::json) FROM refs) AS refs,
                     (SELECT count(*) FROM check_row)::int AS found,
                     (SELECT count(*) FROM del)::int AS deleted`,
        params: [String(p.id), session.user.companyId, ownerId],
      };
    },
    mapResult: (rows) => {
      const r = rows && rows[0];
      if (r && Number(r.deleted) === 0) {
        if (Number(r.found) === 0) throw new Error('العميل غير موجود');
        const list = Array.isArray(r.refs)
          ? r.refs.map((x) => `${x.source}: ${x.count}`).join('، ')
          : '';
        throw new Error(`لا يمكن حذف العميل لوجود مستندات مسجّلة باسمه (${list}). عطّل العميل بدلاً من حذفه.`);
      }
      return rows;
    },
  });

  // sales.getCustomerStatement — opening + invoices - receipts - returns
  registerRpc('sales.getCustomerStatement', {
    compose: (p, session) => ({
      sql: `WITH entries AS (SELECT COALESCE(c.opening_date, DATE '1900-01-01') AS date, 'رصيد افتتاحي'::varchar AS document_type, 'OPENING'::varchar AS document_number, CASE WHEN c.opening_balance >= 0 THEN c.opening_balance ELSE 0 END AS debit, CASE WHEN c.opening_balance < 0 THEN -c.opening_balance ELSE 0 END AS credit, NULL::text AS notes, 0 AS sort_type FROM customers c WHERE c.id = $1::uuid AND c.company_id = $2::uuid AND c.opening_balance <> 0 UNION ALL SELECT date, 'فاتورة'::varchar as document_type, invoice_number as document_number, total_amount as debit, CASE WHEN COALESCE(payment_type, 'credit') = 'cash' THEN COALESCE(paid_amount, 0) ELSE 0 END as credit, notes, 1 as sort_type FROM sales_invoices WHERE customer_id = $1::uuid AND company_id = $2::uuid AND status <> 'cancelled' AND deleted_at IS NULL UNION ALL SELECT i.date, 'نقدية نقطة بيع'::varchar as document_type, i.invoice_number as document_number, 0::numeric as debit, pp.amount as credit, NULL::text as notes, 4 as sort_type FROM pos_payments pp JOIN sales_invoices i ON i.id = pp.invoice_id AND COALESCE(i.payment_type, 'credit') <> 'cash' WHERE pp.company_id = $2 AND pp.method = 'cash' AND i.customer_id = $1::uuid AND i.company_id = $2::uuid UNION ALL SELECT date, 'مردود'::varchar as document_type, return_number as document_number, 0::numeric as debit, total_amount as credit, reason as notes, 2 as sort_type FROM sales_returns WHERE customer_id = $1::uuid AND company_id = $2::uuid AND status = 'posted' UNION ALL SELECT date, 'سند قبض'::varchar as document_type, voucher_number as document_number, 0::numeric as debit, amount as credit, notes, 3 as sort_type FROM receipt_vouchers WHERE customer_id = $1::uuid AND company_id = $2::uuid AND status = 'posted' UNION ALL SELECT t.date, 'قيد يومي'::varchar as document_type, COALESCE(NULLIF(t.reference,''),'JE') as document_number, je.debit, je.credit, t.description as notes, 5 as sort_type FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id JOIN accounts a ON a.id = je.account_id AND a.company_id = $2::uuid AND a.type IN ('asset','liability') WHERE je.party_type = 'customer' AND je.party_id = $1::uuid AND je.company_id = $2::uuid AND t.company_id = $2::uuid AND t.status = 'posted' AND t.deleted_at IS NULL AND (t.source_type IS NULL OR t.source_type = 'manual_journal') AND (je.debit <> 0 OR je.credit <> 0)) SELECT date, document_type, document_number, debit, credit, SUM(debit - credit) OVER (ORDER BY date, sort_type, document_number) as balance, notes FROM entries ORDER BY date, sort_type, document_number`,
      params: [String(p.customerId), session.user.companyId],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.customerId) throw new Error('customerId required');
    },
  });

  // sales.getCustomerArAging — opening + invoices - receipts - returns
  registerRpc('sales.getCustomerArAging', {
    compose: (p, session) => ({
      sql: `SELECT c.id as customer_id, c.name as customer_name, (COALESCE(i.base_currency_amount, i.total_amount) - COALESCE(i.base_currency_paid, i.paid_amount, 0)) as due_amount, COALESCE(i.due_date, i.date) as aging_date FROM customers c JOIN sales_invoices i ON i.customer_id = c.id WHERE c.company_id = $1 AND i.company_id = $1 AND i.status IN ('posted', 'partially_paid', 'paid') AND COALESCE(i.payment_type, 'credit') <> 'cash' UNION ALL SELECT c.id as customer_id, c.name as customer_name, COALESCE(c.opening_balance, 0) as due_amount, COALESCE(c.opening_date, DATE '1900-01-01') as aging_date FROM customers c WHERE c.company_id = $1 AND COALESCE(c.opening_balance, 0) > 0 UNION ALL SELECT c.id as customer_id, c.name as customer_name, -GREATEST(COALESCE(rv.base_currency_amount, rv.amount, 0) - COALESCE(rv.base_currency_applied, rv.amount_applied, 0), 0) as due_amount, rv.date as aging_date FROM customers c JOIN receipt_vouchers rv ON rv.customer_id = c.id WHERE c.company_id = $1 AND rv.company_id = $1 AND rv.status = 'posted' UNION ALL SELECT c.id as customer_id, c.name as customer_name, -COALESCE(NULLIF(sr.base_currency_amount, 0), sr.total_amount, 0) as due_amount, sr.date as aging_date FROM customers c JOIN sales_returns sr ON sr.customer_id = c.id WHERE c.company_id = $1 AND sr.company_id = $1 AND sr.status = 'posted' UNION ALL SELECT c.id as customer_id, c.name as customer_name, (je.debit - je.credit) as due_amount, t.date as aging_date FROM customers c JOIN journal_entries je ON je.party_type = 'customer' AND je.party_id = c.id AND je.company_id = $1 JOIN transactions t ON t.id = je.transaction_id AND t.company_id = $1 AND t.status = 'posted' AND t.deleted_at IS NULL AND (t.source_type IS NULL OR t.source_type = 'manual_journal') JOIN accounts a ON a.id = je.account_id AND a.company_id = $1 AND a.type IN ('asset','liability') WHERE c.company_id = $1 AND (je.debit <> 0 OR je.credit <> 0)`,
      params: [session.user.companyId],
    }),
    paramCount: 1,
  });

  // sales.getInvoices
  registerRpc('sales.getInvoices', {
    compose: (p, session) => ({
      sql: `SELECT i.*, c.name as customer_name, c.phone as customer_phone, c.email as customer_email, c.address as customer_address, c.tax_number as customer_tax_number, c.balance as customer_balance, c.is_active as customer_is_active FROM sales_invoices i LEFT JOIN customers c ON i.customer_id = c.id WHERE i.company_id = $1 AND ($2::boolean IS TRUE OR i.deleted_at IS NULL) ORDER BY i.date DESC`,
      params: [session.user.companyId, p.includeDeleted === true],
    }),
    paramCount: 2,
  });

  // sales.getOutstandingInvoicesForCustomer
  registerRpc('sales.getOutstandingInvoicesForCustomer', {
    compose: (p, session) => ({
      sql: `SELECT i.*, c.name as customer_name FROM sales_invoices i LEFT JOIN customers c ON i.customer_id = c.id WHERE i.company_id = $1::uuid AND i.customer_id = $2::uuid AND i.status IN ('posted', 'partially_paid') AND (i.total_amount - COALESCE(i.paid_amount, 0)) > 0 ORDER BY i.date DESC`,
      params: [session.user.companyId, String(p.customerId)],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.customerId) throw new Error('customerId required');
    },
  });

  // sales.getPostedInvoicesWithLines
  registerRpc('sales.getPostedInvoicesWithLines', {
    compose: (p, session) => ({
      sql: `SELECT i.*, c.name as customer_name, COALESCE(json_agg(json_build_object('id', l.id, 'invoice_id', l.invoice_id, 'product_id', l.product_id, 'product_name', p.name_ar, 'product_code', p.code, 'barcode', p.barcode, 'sku', p.sku, 'unit', p.unit, 'quantity', l.quantity, 'unit_price', l.unit_price, 'line_total', l.line_total, 'unit_id', l.unit_id, 'unit_factor', l.unit_factor, 'base_quantity', l.base_quantity, 'currency_code', l.currency_code, 'exchange_rate', l.exchange_rate, 'base_currency_line_total', l.base_currency_line_total)) FILTER (WHERE l.id IS NOT NULL), '[]'::json) AS lines FROM sales_invoices i LEFT JOIN customers c ON i.customer_id = c.id LEFT JOIN sales_invoice_lines l ON l.invoice_id = i.id LEFT JOIN products p ON l.product_id = p.id WHERE i.company_id = $1::uuid AND i.status IN ('posted', 'partially_paid', 'paid') GROUP BY i.id, c.name ORDER BY i.date DESC`,
      params: [session.user.companyId],
    }),
    paramCount: 1,
  });

  // sales.getInvoicesPaginated
  registerRpc('sales.getInvoicesPaginated', {
    compose: (p, session) => {
      const page = Math.max(1, Number(p.page) || 1);
      const pageSize = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = (page - 1) * pageSize;
      return {
        // P2: server-side invoice_number search (ASCII codes — no Arabic
        // normalization trap). Mirrors the fallback API filter. `reference` is
        // included: the paper document number is what a reviewer searches for.
        sql: `SELECT c.*, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count,
                             COALESCE(SUM(CASE WHEN i.status <> 'cancelled' AND i.deleted_at IS NULL THEN i.total_amount ELSE 0 END), 0) AS agg_total_amount,
                             COALESCE(SUM(CASE WHEN i.status <> 'cancelled' AND i.deleted_at IS NULL THEN i.paid_amount ELSE 0 END), 0) AS agg_paid_amount,
                             COUNT(*) FILTER (WHERE i.status = 'draft' AND i.deleted_at IS NULL)::int AS agg_draft_count,
                             COUNT(*) FILTER (WHERE i.status NOT IN ('draft', 'cancelled') AND i.deleted_at IS NULL)::int AS agg_posted_count
                        FROM sales_invoices i LEFT JOIN customers c ON i.customer_id = c.id
                       WHERE i.company_id = $1::uuid AND ($2::text IS NULL OR i.status = $2) AND ($3::uuid IS NULL OR i.customer_id = $3) AND ($4::uuid IS NULL OR i.created_by = $4 OR i.created_by IS NULL) AND ($5::text IS NULL OR i.invoice_number ILIKE '%' || $5 || '%' OR i.reference ILIKE '%' || $5 || '%') AND ($8::boolean IS TRUE OR i.deleted_at IS NULL)) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT i.*, c.name as customer_name
                      FROM sales_invoices i LEFT JOIN customers c ON i.customer_id = c.id
                     WHERE i.company_id = $1::uuid AND ($2::text IS NULL OR i.status = $2) AND ($3::uuid IS NULL OR i.customer_id = $3) AND ($4::uuid IS NULL OR i.created_by = $4 OR i.created_by IS NULL) AND ($5::text IS NULL OR i.invoice_number ILIKE '%' || $5 || '%' OR i.reference ILIKE '%' || $5 || '%') AND ($8::boolean IS TRUE OR i.deleted_at IS NULL)
                    ORDER BY i.date DESC
                    LIMIT $6 OFFSET $7
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, p.status || null, UUID_FILTER(p.customerId), UUID_FILTER(p.createdBy), typeof p.invoiceNumber === 'string' && p.invoiceNumber ? p.invoiceNumber : null, pageSize, offset, p.includeDeleted === true],
      };
    },
    paramCount: 8,
  });

  // sales.getInvoiceById
  registerRpc('sales.getInvoiceById', {
    compose: (p, session) => ({
      sql: `SELECT i.*, c.name as customer_name, c.phone as customer_phone, c.email as customer_email, c.address as customer_address, c.tax_number as customer_tax_number, c.balance as customer_balance, c.is_active as customer_is_active, COALESCE(json_agg(json_build_object('id', l.id, 'invoice_id', l.invoice_id, 'product_id', l.product_id, 'product_name', p.name_ar, 'product_code', p.code, 'barcode', p.barcode, 'sku', p.sku, 'unit', p.unit, 'quantity', l.quantity, 'unit_price', l.unit_price, 'line_total', l.line_total, 'unit_id', l.unit_id, 'unit_factor', l.unit_factor, 'base_quantity', l.base_quantity, 'currency_code', l.currency_code, 'exchange_rate', l.exchange_rate, 'base_currency_line_total', l.base_currency_line_total)) FILTER (WHERE l.id IS NOT NULL), '[]'::json) AS lines FROM sales_invoices i LEFT JOIN customers c ON i.customer_id = c.id LEFT JOIN sales_invoice_lines l ON l.invoice_id = i.id LEFT JOIN products p ON l.product_id = p.id WHERE i.id = $1::uuid AND i.company_id = $2::uuid GROUP BY i.id, c.name, c.phone, c.email, c.address, c.tax_number, c.balance, c.is_active LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });// Multi-unit line snapshot (migration 0021): normalize the unit triple
  // for document line INSERTs. Factor defaults to 1; baseQuantity is
  // recomputed as qty × factor unless the caller already computed it.
  // unitId is a pure snapshot (no FK) — null means "base/legacy".
  function snapLineUnit(line) {
    const qty = Number(line.quantity) || 0;
    const factor = Number(line.unitFactor) > 0 ? Number(line.unitFactor) : 1;
    const rawBase = line.baseQuantity;
    const base = rawBase !== undefined && rawBase !== null && rawBase !== ''
      ? Number(rawBase) || qty * factor
      : qty * factor;
    const unitId = typeof line.unitId === 'string' && line.unitId ? line.unitId : null;
    return { unitId, unitFactor: factor, baseQuantity: base };
  }

  // sales.createInvoice
  registerRpc('sales.createInvoice', {
    compose: (p, session) => {
      const cid = session.user.companyId;
      const uid = session.user.id;
      const lr = Number(p.exchangeRate) > 0 ? Number(p.exchangeRate) : 1;
      const idemKey = p.idempotencyKey || null;
      const params = [cid, String(p.invoiceNumber || ''), String(p.customerId), p.date || null, p.dueDate || null, Number(p.subtotal) || 0, Number(p.discountAmount) || 0, Number(p.vatAmount) || 0, Number(p.totalAmount) || 0, Number(p.paidAmount) || 0, p.currencyCode || 'YER', lr, Number(p.baseCurrencyAmount) || Number(p.totalAmount) || 0, Number(p.baseCurrencyPaid) || 0, 'draft', p.paymentType || 'credit', p.cashBoxId || null, p.notes || null, uid, uid, p.reference || null, idemKey];
      // NOTE (2026-12-05): the whole `WITH … SELECT … LIMIT 1` must stay OPEN
      // until every CTE is chained. The previous version closed the statement
      // with `LIMIT 1` and then appended `,lines_ins AS (…)` after it, which
      // Postgres rejects ("LIMIT #,# syntax is not supported") — every invoice
      // with lines failed, i.e. every real invoice. The terminal SELECT is now
      // concatenated last, after the optional lines CTE.
      //
      // `ON CONFLICT` MUST carry the partial-index predicate
      // (`WHERE idempotency_key IS NOT NULL`) because 0012 created a PARTIAL
      // unique index; without the predicate Postgres cannot infer it and
      // raises 42P10 ("no unique or exclusion constraint matching the
      // ON CONFLICT specification") — this fired even for NULL keys.
      let sql = `WITH inv AS (
        INSERT INTO sales_invoices (company_id, invoice_number, customer_id, date, due_date, subtotal, discount_amount, vat_amount, total_amount, paid_amount, currency_code, exchange_rate, base_currency_amount, base_currency_paid, status, payment_type, cash_box_id, notes, created_by, updated_by, reference, idempotency_key)
        VALUES ($1::uuid, $2, $3::uuid, $4::date, $5::date, $6::numeric, $7::numeric, $8::numeric, $9::numeric, $10::numeric, $11::varchar, $12::numeric, $13::numeric, $14::numeric, $15::varchar, $16, $17::uuid, $18, $19::uuid, $20::uuid, $21, $22::varchar)
        ON CONFLICT (company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
        RETURNING id
      )`;
      if (Array.isArray(p.lines) && p.lines.length) {
        const lineValues = [];
        for (const line of p.lines) {
          const off = params.length;
          const lineRate = line.exchangeRate !== undefined && line.exchangeRate !== null ? Number(line.exchangeRate) : lr;
          const lineBaseTotal = line.baseCurrencyLineTotal !== undefined && line.baseCurrencyLineTotal !== null ? Number(line.baseCurrencyLineTotal) : (Number(line.lineTotal) || 0) * lineRate;
          const usnap = snapLineUnit(line);
          // 0007_remove_line_discount_vat: per-line discount/VAT columns were
          // dropped from sales_invoice_lines — discount/tax live at invoice
          // level only. Keep VALUES width in sync with the target column list.
          lineValues.push(`($${off + 1}::uuid, $${off + 2}::numeric, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::varchar, $${off + 6}::numeric, $${off + 7}::numeric, $${off + 8}::uuid, $${off + 9}::numeric, $${off + 10}::numeric)`);
          params.push(String(line.productId), Number(line.quantity) || 0, Number(line.unitPrice) || 0, Number(line.lineTotal) || 0, line.currencyCode || p.currencyCode || 'YER', lineRate, lineBaseTotal, usnap.unitId, usnap.unitFactor, usnap.baseQuantity);
        }
        // Sale-time cost snapshot (perpetual COGS, IAS 2): resolved live from
        // products inside the same statement — mirrors sales/api.ts fallback.
        sql += `,lines_ins AS (INSERT INTO sales_invoice_lines (invoice_id, product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_id, unit_factor, base_quantity, unit_cost) SELECT inv.id, v.product_id, v.quantity, v.unit_price, v.line_total, v.currency_code, v.exchange_rate, v.base_currency_line_total, v.unit_id, v.unit_factor, v.base_quantity, COALESCE(p.cost_price, 0) FROM inv JOIN (VALUES ${lineValues.join(', ')}) v(product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_id, unit_factor, base_quantity) ON true LEFT JOIN products p ON p.id = v.product_id AND p.company_id = $1::uuid)`;
      }
      // Terminal SELECT last — after every CTE, including the optional lines
      // CTE. `ins` re-reads `inv` (the INSERT's RETURNING); an idempotent retry
      // that hit ON CONFLICT DO NOTHING finds the existing row instead.
      sql += `
        ,ins AS (SELECT id FROM inv)
        SELECT id FROM ins
        UNION ALL
        SELECT id FROM sales_invoices WHERE idempotency_key = $22::varchar AND company_id = $1::uuid AND NOT EXISTS (SELECT 1 FROM ins)
        LIMIT 1`;
      return { sql, params };
    },
    paramCount: null,
    validate: async (p, session) => {
      if (!p.invoiceNumber) throw new Error('invoiceNumber required');
      if (!p.customerId) throw new Error('customerId required');
      if (p.status !== undefined && p.status !== 'draft') throw new Error('Invoices must be created as drafts');
      if (p.paidAmount !== undefined && p.totalAmount !== undefined && Number(p.paidAmount) > Number(p.totalAmount)) throw new Error('Paid amount cannot exceed total amount.');
      if (Number(p.paidAmount) > 0 && p.paymentType !== 'cash') throw new Error('Paid amount cannot be preset on a credit purchase — record it through a payment voucher after posting.');
      if (p.exchangeRate !== undefined && Number(p.exchangeRate) <= 0) throw new Error('Exchange rate must be positive.');
      await assertCompanyReferences('customers', [p.customerId], session.user.companyId, 'Customer not found in company');
      if (p.cashBoxId) await assertCompanyReferences('cash_boxes', [p.cashBoxId], session.user.companyId, 'Cash box not found in company');
      await assertCompanyReferences('products', (Array.isArray(p.lines) ? p.lines : []).map((line) => line.productId), session.user.companyId, 'Product not found in company');
    },
  });

  // sales.updateInvoice (transaction: dynamic header SET + guarded line rebuild)
  ipcMain.handle('db:rpc:sales.updateInvoice', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'sales.edit')) return { success: false, error: 'Permission denied' };
    const p = payload.data || {};
    if (!p.id) return { success: false, error: 'id required' };
    if (p.status !== undefined && p.status !== 'draft') return { success: false, error: 'Use the invoice posting method to change status' };
    if (p.exchangeRate !== undefined && (!Number.isFinite(Number(p.exchangeRate)) || Number(p.exchangeRate) <= 0)) return { success: false, error: 'Exchange rate must be positive' };
    if (p.paidAmount !== undefined && (!Number.isFinite(Number(p.paidAmount)) || Number(p.paidAmount) < 0)) return { success: false, error: 'Paid amount must be non-negative' };
    const cid = session.user.companyId;
    const uid = session.user.id;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const expectedVersion = p.expectedVersion !== undefined ? Number(p.expectedVersion) : null;
      const checkSql = `SELECT status, paid_amount, base_currency_paid, total_amount, created_by, doc_version FROM sales_invoices WHERE id = $1::uuid AND company_id = $2::uuid${expectedVersion !== null ? ' AND doc_version = $3::int' : ''} FOR UPDATE`;
      const checkParams = expectedVersion !== null ? [String(p.id), cid, expectedVersion] : [String(p.id), cid];
      assertSqlAuthorized(session, checkSql, checkParams);
      const check = await execQuery(client, checkSql, checkParams);
      if (!check.rows?.length) {
        // doc_version mismatch (or not found): distinguish via existence for a
        // precise client message.
        const exists = await execQuery(client, 'SELECT 1 AS found FROM sales_invoices WHERE id = $1::uuid AND company_id = $2::uuid', [String(p.id), cid]);
        await client.query('ROLLBACK');
        if (exists.rows?.length && expectedVersion !== null) {
          return { success: false, error: 'Document was modified by another user — reload the form' };
        }
        return { success: false, error: 'Invoice not found' };
      }
      if (!canAccessOwnedRow(session, 'sales', check.rows[0].created_by)) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Invoice not found' };
      }
      const status = String(check.rows[0].status || '');
      const currentPaid = Number(check.rows[0].paid_amount) || 0;
      const currentBasePaid = Number(check.rows[0].base_currency_paid) || 0;
      const currentTotal = Number(check.rows[0].total_amount) || 0;
      if (status !== 'draft') {
        await client.query('ROLLBACK');
        return { success: false, error: 'Only draft invoices can be updated' };
      }
      if (p.paidAmount !== undefined && Number(p.paidAmount) > (p.totalAmount !== undefined ? Number(p.totalAmount) : currentTotal)) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Paid amount cannot exceed total amount' };
      }
      if (p.paidAmount !== undefined && Number(p.paidAmount) !== currentPaid) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Use the payment workflow to change paid amount' };
      }
      if (p.baseCurrencyPaid !== undefined && Number(p.baseCurrencyPaid) !== currentBasePaid) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Use the payment workflow to change base paid amount' };
      }
      if (p.customerId !== undefined) {
        const customerSql = `SELECT id FROM customers WHERE id = $1::uuid AND company_id = $2::uuid`;
        assertSqlAuthorized(session, customerSql, [String(p.customerId), cid]);
        const customer = await execQuery(client, customerSql, [String(p.customerId), cid]);
        if (!customer.rows?.length) {
          await client.query('ROLLBACK');
          return { success: false, error: 'Customer not found in company' };
        }
      }
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.customerId !== undefined) { fields.push(`customer_id = $${idx++}::uuid`); values.push(p.customerId); }
      if (p.date !== undefined) { fields.push(`date = $${idx++}::date`); values.push(p.date); }
      if (p.dueDate !== undefined) { fields.push(`due_date = $${idx++}::date`); values.push(p.dueDate); }
      if (p.subtotal !== undefined) { fields.push(`subtotal = $${idx++}::numeric`); values.push(p.subtotal); }
      if (p.discountAmount !== undefined) { fields.push(`discount_amount = $${idx++}::numeric`); values.push(p.discountAmount); }
      if (p.vatAmount !== undefined) { fields.push(`vat_amount = $${idx++}::numeric`); values.push(p.vatAmount); }
      if (p.totalAmount !== undefined) { fields.push(`total_amount = $${idx++}::numeric`); values.push(p.totalAmount); }
      if (p.currencyCode !== undefined) { fields.push(`currency_code = $${idx++}::varchar`); values.push(p.currencyCode); }
      if (p.exchangeRate !== undefined) { fields.push(`exchange_rate = $${idx++}::numeric`); values.push(p.exchangeRate); }
      if (p.baseCurrencyAmount !== undefined) { fields.push(`base_currency_amount = $${idx++}::numeric`); values.push(p.baseCurrencyAmount); }
      if (p.paymentType !== undefined) { fields.push(`payment_type = $${idx++}`); values.push(p.paymentType); }
      if (p.cashBoxId !== undefined) { fields.push(`cash_box_id = $${idx++}::uuid`); values.push(p.cashBoxId || null); }
      if (p.reference !== undefined) { fields.push(`reference = $${idx++}`); values.push(p.reference || null); }
      if (p.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(p.notes); }
      fields.push(`updated_by = $${idx++}::uuid`, `updated_at = NOW()`);
      fields.push(`doc_version = doc_version + 1`);
      values.push(uid, String(p.id), cid);
      const updateSql = `UPDATE sales_invoices SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid`;
      assertSqlAuthorized(session, updateSql, values, { allowFinancialUpdate: true });
      await execQuery(client, updateSql, values);
      if (p.lines !== undefined) {
        if (!Array.isArray(p.lines) || p.lines.length === 0) {
          await client.query('ROLLBACK');
          return { success: false, error: 'At least one line is required.' };
        }
        const deleteSql = `DELETE FROM sales_invoice_lines WHERE invoice_id = $1::uuid AND $2::uuid = (SELECT company_id FROM sales_invoices WHERE id = $1)`;
        assertSqlAuthorized(session, deleteSql, [String(p.id), cid]);
        await execQuery(client, deleteSql, [String(p.id), cid]);
        const lr = Number(p.exchangeRate) > 0 ? Number(p.exchangeRate) : 1;
        const lineValues = [];
        const lineParams = [];
        for (const line of p.lines) {
          const off = lineParams.length;
          const lineRate = line.exchangeRate !== undefined && line.exchangeRate !== null ? Number(line.exchangeRate) : lr;
          const lineBaseTotal = line.baseCurrencyLineTotal !== undefined && line.baseCurrencyLineTotal !== null ? Number(line.baseCurrencyLineTotal) : (Number(line.lineTotal) || 0) * lineRate;
          const usnap = snapLineUnit(line);
          // 0007_remove_line_discount_vat: per-line discount/VAT columns were
          // dropped from sales_invoice_lines — discount/tax live at invoice
          // level only. Keep VALUES width in sync with the target column list.
          // Casts are mandatory: a bare $N inside INSERT … SELECT … FROM (VALUES …)
          // is typed as text by PostgreSQL, so numeric columns reject it
          // ("column \"quantity\" is of type numeric but expression is of type text").
          lineValues.push(`($${off + 1}::uuid, $${off + 2}::uuid, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::numeric, $${off + 6}::varchar, $${off + 7}::numeric, $${off + 8}::numeric, $${off + 9}::uuid, $${off + 10}::numeric, $${off + 11}::numeric)`);
          lineParams.push(String(p.id), String(line.productId), Number(line.quantity) || 0, Number(line.unitPrice) || 0, Number(line.lineTotal) || 0, line.currencyCode || p.currencyCode || 'YER', lineRate, lineBaseTotal, usnap.unitId, usnap.unitFactor, usnap.baseQuantity);
        }
        lineParams.push(cid);
        const insertSql = `INSERT INTO sales_invoice_lines (invoice_id, product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_id, unit_factor, base_quantity, unit_cost) SELECT v.*, COALESCE(p.cost_price, 0) FROM (VALUES ${lineValues.join(', ')}) v(invoice_id, product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_id, unit_factor, base_quantity) JOIN products p ON p.id = v.product_id AND p.company_id = $${lineParams.length}::uuid`;
        assertSqlAuthorized(session, insertSql, lineParams, { readOnlyTables: ['products'] });
        const inserted = await execQuery(client, insertSql, lineParams);
        if (Number(inserted.rowCount) !== p.lines.length) throw new Error('Product not found in company');
      }
      await client.query('COMMIT');
      return { success: true };
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (rbErr) { void rbErr; }
      return { success: false, error: e.message || String(e) };
    } finally {
      client.release();
    }
  });

  // sales.deleteInvoice (guarded CTE: draft + unpaid only; soft delete 0018)
  registerRpc('sales.deleteInvoice', {
    permission: 'sales.delete',
    compose: (p, session) => {
      const ownerId = isOwnOnly(session, 'sales') ? session.user.id : null;
      return {
        sql: `WITH check_row AS (SELECT status, paid_amount, created_by, deleted_at FROM sales_invoices WHERE id = $1::uuid AND company_id = $2::uuid AND ($3::uuid IS NULL OR created_by = $3::uuid)), del AS (UPDATE sales_invoices SET deleted_at = NOW(), deleted_by = $5::uuid, deleted_reason = $4, updated_by = $5::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft' AND paid_amount = 0 AND deleted_at IS NULL AND ($3::uuid IS NULL OR created_by = $3::uuid) RETURNING id) SELECT (SELECT status::text FROM check_row), (SELECT paid_amount::numeric FROM check_row), (SELECT deleted_at::text FROM check_row) AS deleted_at, (SELECT id::text AS id FROM del)`,
        params: [String(p.id), session.user.companyId, ownerId, String(p.reason).trim(), session.user.id],
      };
    },
    paramCount: 5,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
      if (!p.reason || String(p.reason).trim().length < 3) throw new Error('Deletion reason is required');
    },
  });

  // sales.postInvoice (atomic: status/paid flip + customer balance, cash-aware)
  registerRpc('sales.postInvoice', {
    permission: 'sales.post',
    compose: (p, session) => {
      const ownerId = isOwnOnly(session, 'sales') ? session.user.id : null;
      return {
        sql: `WITH upd AS (UPDATE sales_invoices SET status = CASE WHEN payment_type = 'cash' THEN 'paid' ELSE 'posted' END, paid_amount = CASE WHEN payment_type = 'cash' THEN total_amount ELSE paid_amount END, base_currency_paid = CASE WHEN payment_type = 'cash' THEN base_currency_amount ELSE base_currency_paid END, updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft' AND ($4::uuid IS NULL OR created_by = $4::uuid) RETURNING customer_id, total_amount, paid_amount, payment_type, subtotal, vat_amount, invoice_number, date), bal AS (UPDATE customers SET balance = balance + (SELECT total_amount - paid_amount FROM upd), updated_by = $3::uuid, updated_at = NOW() WHERE id = (SELECT customer_id FROM upd) AND company_id = $2::uuid AND (SELECT total_amount - paid_amount FROM upd) <> 0) SELECT customer_id, total_amount, paid_amount, payment_type, subtotal, vat_amount, invoice_number, date FROM upd`,
        params: [String(p.id), session.user.companyId, session.user.id, ownerId],
      };
    },
    paramCount: 4,
    validate: async () => {
      throw new Error('Partial sales posting RPC is disabled; use the unified posting transaction');
    },
  });

  // sales.getQuotations
  registerRpc('sales.getQuotations', {
    compose: (p, session) => ({
      sql: `SELECT q.*, c.name as customer_name FROM quotations q LEFT JOIN customers c ON q.customer_id = c.id WHERE q.company_id = $1 ORDER BY q.date DESC`,
      params: [session.user.companyId],
    }),
    paramCount: 1,
  });

  // sales.getQuotationsPaginated
  registerRpc('sales.getQuotationsPaginated', {
    compose: (p, session) => {
      const page = Math.max(1, Number(p.page) || 1);
      const pageSize = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = (page - 1) * pageSize;
      // Phase-43: appended $6 (no renumbering) — server-side quotation
      // number/reference search, mirroring sales.getInvoicesPaginated $5.
      const quotationNumber = typeof p.quotationNumber === 'string' && p.quotationNumber ? `%${p.quotationNumber}%` : null;
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count
                        FROM quotations q LEFT JOIN customers c ON q.customer_id = c.id
                       WHERE q.company_id = $1::uuid AND ($2::text IS NULL OR q.status = $2) AND ($3::uuid IS NULL OR q.customer_id = $3) AND ($6::text IS NULL OR q.quotation_number ILIKE $6 OR q.reference ILIKE $6)) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT q.*, c.name as customer_name
                      FROM quotations q LEFT JOIN customers c ON q.customer_id = c.id
                     WHERE q.company_id = $1::uuid AND ($2::text IS NULL OR q.status = $2) AND ($3::uuid IS NULL OR q.customer_id = $3) AND ($6::text IS NULL OR q.quotation_number ILIKE $6 OR q.reference ILIKE $6)
                    ORDER BY q.date DESC
                    LIMIT $4 OFFSET $5
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, p.status || null, UUID_FILTER(p.customerId), pageSize, offset, quotationNumber],
      };
    },
    paramCount: 6,
  });

  // sales.getQuotationById
  registerRpc('sales.getQuotationById', {
    compose: (p, session) => ({
      sql: `SELECT q.*, c.name as customer_name, COALESCE(json_agg(json_build_object('id', l.id, 'quotation_id', l.quotation_id, 'product_id', l.product_id, 'product_name', p.name_ar, 'product_code', p.code, 'barcode', p.barcode, 'sku', p.sku, 'unit', p.unit, 'quantity', l.quantity, 'unit_price', l.unit_price, 'discount_percent', l.discount_percent, 'line_total', l.line_total, 'unit_id', l.unit_id, 'unit_factor', l.unit_factor, 'base_quantity', l.base_quantity)) FILTER (WHERE l.id IS NOT NULL), '[]'::json) AS lines FROM quotations q LEFT JOIN customers c ON q.customer_id = c.id LEFT JOIN quotation_lines l ON l.quotation_id = q.id LEFT JOIN products p ON l.product_id = p.id WHERE q.id = $1::uuid AND q.company_id = $2::uuid GROUP BY q.id, c.name LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // sales.createQuotation
  registerRpc('sales.createQuotation', {
    compose: (p, session) => {
      const cid = session.user.companyId;
      const uid = session.user.id;
      const params = [cid, String(p.quotationNumber || ''), String(p.customerId), p.date || null, p.expiryDate || null, Number(p.totalAmount) || 0, 'draft', p.paymentType || 'credit', p.cashBoxId || null, p.notes || null, uid, uid, p.reference || null];
      let sql = `WITH quo AS (INSERT INTO quotations (company_id, quotation_number, customer_id, date, expiry_date, total_amount, status, payment_type, cash_box_id, notes, created_by, updated_by, reference) VALUES ($1::uuid, $2, $3::uuid, $4::date, $5::date, $6::numeric, $7::varchar, $8, $9::uuid, $10, $11::uuid, $12::uuid, $13) RETURNING id)`;
      if (Array.isArray(p.lines) && p.lines.length) {
        const lineValues = [];
        for (const line of p.lines) {
          const off = params.length;
          const usnap = snapLineUnit(line);
          lineValues.push(`($${off + 1}::uuid, $${off + 2}::numeric, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::numeric, $${off + 6}::uuid, $${off + 7}::numeric, $${off + 8}::numeric)`);
          params.push(String(line.productId), Number(line.quantity) || 0, Number(line.unitPrice) || 0, Number(line.discountPercent) || 0, Number(line.lineTotal) || 0, usnap.unitId, usnap.unitFactor, usnap.baseQuantity);
        }
        sql += `,lines_ins AS (INSERT INTO quotation_lines (quotation_id, product_id, quantity, unit_price, discount_percent, line_total, unit_id, unit_factor, base_quantity) SELECT quo.id, v.product_id, v.quantity, v.unit_price, v.discount_percent, v.line_total, v.unit_id, v.unit_factor, v.base_quantity FROM quo JOIN (VALUES ${lineValues.join(', ')}) v(product_id, quantity, unit_price, discount_percent, line_total, unit_id, unit_factor, base_quantity) ON true)`;
      }
      sql += ' SELECT id FROM quo';
      return { sql, params };
    },
    paramCount: null,
    validate: async (p, session) => {
      if (!p.quotationNumber) throw new Error('quotationNumber required');
      if (!p.customerId) throw new Error('customerId required');
      if (p.status !== undefined && p.status !== 'draft') throw new Error('Quotations must be created as drafts');
      await assertCompanyReferences('customers', [p.customerId], session.user.companyId, 'Customer not found in company');
      if (p.cashBoxId) await assertCompanyReferences('cash_boxes', [p.cashBoxId], session.user.companyId, 'Cash box not found in company');
      await assertCompanyReferences('products', (Array.isArray(p.lines) ? p.lines : []).map((line) => line.productId), session.user.companyId, 'Product not found in company');
    },
  });// sales.updateQuotation (transaction: dynamic header SET + line rebuild)
  ipcMain.handle('db:rpc:sales.updateQuotation', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'sales.edit')) return { success: false, error: 'Permission denied' };
    const p = payload.data || {};
    if (!p.id) return { success: false, error: 'id required' };
    if (p.status !== undefined && p.status !== 'draft') return { success: false, error: 'Use the quotation workflow to change status' };
    const cid = session.user.companyId;
    const uid = session.user.id;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const expectedVersion = p.expectedVersion !== undefined ? Number(p.expectedVersion) : null;
      const checkSql = `SELECT id, status, created_by, doc_version FROM quotations WHERE id = $1::uuid AND company_id = $2::uuid${expectedVersion !== null ? ' AND doc_version = $3::int' : ''} FOR UPDATE`;
      const checkParams = expectedVersion !== null ? [String(p.id), cid, expectedVersion] : [String(p.id), cid];
      assertSqlAuthorized(session, checkSql, checkParams);
      const check = await execQuery(client, checkSql, checkParams);
      if (!check.rows?.length) {
        const exists = await execQuery(client, 'SELECT 1 FROM quotations WHERE id = $1::uuid AND company_id = $2::uuid', [String(p.id), cid]);
        await client.query('ROLLBACK');
        if (exists.rows?.length && expectedVersion !== null) {
          return { success: false, error: 'Document was modified by another user — reload the form' };
        }
        return { success: false, error: 'Quotation not found' };
      }
      if (!canAccessOwnedRow(session, 'sales', check.rows[0].created_by)) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Quotation not found' };
      }
      if (String(check.rows[0].status || '') !== 'draft') {
        await client.query('ROLLBACK');
        return { success: false, error: 'Only draft quotations can be updated' };
      }
      if (p.customerId !== undefined) {
        const customerSql = `SELECT id FROM customers WHERE id = $1::uuid AND company_id = $2::uuid`;
        assertSqlAuthorized(session, customerSql, [String(p.customerId), cid]);
        const customer = await execQuery(client, customerSql, [String(p.customerId), cid]);
        if (!customer.rows?.length) {
          await client.query('ROLLBACK');
          return { success: false, error: 'Customer not found in company' };
        }
      }
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.customerId !== undefined) { fields.push(`customer_id = $${idx++}::uuid`); values.push(p.customerId); }
      if (p.date !== undefined) { fields.push(`date = $${idx++}::date`); values.push(p.date); }
      if (p.expiryDate !== undefined) { fields.push(`expiry_date = $${idx++}::date`); values.push(p.expiryDate); }
      if (p.totalAmount !== undefined) { fields.push(`total_amount = $${idx++}::numeric`); values.push(p.totalAmount); }
      if (p.paymentType !== undefined) { fields.push(`payment_type = $${idx++}`); values.push(p.paymentType); }
      if (p.cashBoxId !== undefined) { fields.push(`cash_box_id = $${idx++}::uuid`); values.push(p.cashBoxId || null); }
      if (p.reference !== undefined) { fields.push(`reference = $${idx++}`); values.push(p.reference || null); }
      if (p.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(p.notes); }
      fields.push(`doc_version = doc_version + 1`);
      fields.push(`updated_by = $${idx++}::uuid`, `updated_at = NOW()`);
      values.push(uid, String(p.id), cid);
       const updateSql = `UPDATE quotations SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid`;
       assertSqlAuthorized(session, updateSql, values);
      await execQuery(client, updateSql, values);
      if (p.lines !== undefined) {
        if (!Array.isArray(p.lines) || p.lines.length === 0) {
          await client.query('ROLLBACK');
          return { success: false, error: 'At least one line is required.' };
        }
        const deleteSql = `DELETE FROM quotation_lines WHERE quotation_id = $1::uuid AND $2::uuid = (SELECT company_id FROM quotations WHERE id = $1)`;
        assertSqlAuthorized(session, deleteSql, [String(p.id), cid]);
        await execQuery(client, deleteSql, [String(p.id), cid]);
        const lineValues = [];
        const lineParams = [];
        for (const line of p.lines) {
          const off = lineParams.length;
          const usnap = snapLineUnit(line);
          lineValues.push(`($${off + 1}::uuid, $${off + 2}::uuid, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::numeric, $${off + 6}::numeric, $${off + 7}::uuid, $${off + 8}::numeric, $${off + 9}::numeric)`);
          lineParams.push(String(p.id), String(line.productId), Number(line.quantity) || 0, Number(line.unitPrice) || 0, Number(line.discountPercent) || 0, Number(line.lineTotal) || 0, usnap.unitId, usnap.unitFactor, usnap.baseQuantity);
        }
        lineParams.push(cid);
        const insertSql = `INSERT INTO quotation_lines (quotation_id, product_id, quantity, unit_price, discount_percent, line_total, unit_id, unit_factor, base_quantity)
          SELECT v.* FROM (VALUES ${lineValues.join(', ')}) v(quotation_id, product_id, quantity, unit_price, discount_percent, line_total, unit_id, unit_factor, base_quantity)
          JOIN products p ON p.id = v.product_id AND p.company_id = $${lineParams.length}::uuid
          WHERE EXISTS (SELECT 1 FROM quotations q WHERE q.id = $1::uuid AND q.company_id = $${lineParams.length}::uuid)`;
        assertSqlAuthorized(session, insertSql, lineParams, { readOnlyTables: ['products'] });
        const inserted = await execQuery(client, insertSql, lineParams);
        if (Number(inserted.rowCount) !== p.lines.length) throw new Error('Product not found in company');
      }
      await client.query('COMMIT');
      return { success: true };
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (rbErr) { void rbErr; }
      return { success: false, error: e.message || String(e) };
    } finally {
      client.release();
    }
  });

  // sales.deleteQuotation (guarded CTE: not converted/accepted)
  registerRpc('sales.deleteQuotation', {
    permission: 'sales.delete',
    compose: (p, session) => {
      const ownerId = isOwnOnly(session, 'sales') ? session.user.id : null;
      return {
        sql: `WITH check_row AS (SELECT status, created_by FROM quotations WHERE id = $1::uuid AND company_id = $2::uuid AND ($3::uuid IS NULL OR created_by = $3::uuid)), del AS (DELETE FROM quotations WHERE id = $1::uuid AND company_id = $2::uuid AND status NOT IN ('converted', 'accepted') AND ($3::uuid IS NULL OR created_by = $3::uuid) RETURNING id) SELECT (SELECT status::text FROM check_row), (SELECT id::text AS id FROM del)`,
        params: [String(p.id), session.user.companyId, ownerId],
      };
    },
    paramCount: 3,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // sales.claimQuotation — the guarded, row-locked transition that a
  // quotation→invoice conversion claims BEFORE the invoice is created.
  //
  // Why this channel exists: `convertQuotationToInvoice` used to flip the
  // status through `sales.updateQuotation`, which REFUSES any status other
  // than 'draft' and only edits draft rows. So on Electron the flip always
  // failed — and the caller never checked the result, so it reported success
  // while the quotation stayed 'sent'. The same quotation could then be
  // converted again, producing duplicate invoices. Silent, and desktop-only.
  //
  // The conditional UPDATE is the mutual exclusion: zero rows means the
  // quotation was already converted (or is rejected/cancelled) and no invoice
  // may be created. `previous_status` comes back so the caller can restore
  // the original state if the invoice creation then fails.
  registerRpc('sales.claimQuotation', {
    permission: 'sales.edit',
    compose: (p, session) => {
      const ownerId = isOwnOnly(session, 'sales') ? session.user.id : null;
      return {
        sql: `WITH cur AS (
                SELECT id, status
                  FROM quotations
                 WHERE id = $1::uuid AND company_id = $2::uuid
                   AND status IN ('draft', 'sent', 'accepted')
                   AND ($3::uuid IS NULL OR created_by = $3::uuid)
                 FOR UPDATE
              ),
              upd AS (
                UPDATE quotations q
                   SET status = 'converted', updated_by = $4::uuid, updated_at = NOW()
                  FROM cur
                 WHERE q.id = cur.id AND q.company_id = $2::uuid
                RETURNING q.id, cur.status AS previous_status
              )
              SELECT (SELECT id::text FROM upd) AS id,
                     (SELECT status::text FROM cur) AS previous_status,
                     (SELECT quotation_number FROM quotations WHERE id = $1::uuid) AS quotation_number`,
        params: [String(p.id), session.user.companyId, ownerId, session.user.id],
      };
    },
    paramCount: 4,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
    mapResult: (rows) => {
      const r = rows && rows[0];
      if (!r || !r.id) {
        const status = r && r.previous_status ? r.previous_status : 'غير متاح';
        throw new Error(
          `تعذّر حجز عرض السعر للتحويل (الحالة: ${status}) — قد يكون محوّلاً مسبقاً أو مرفوضاً.`
        );
      }
      return rows;
    },
  });

  // sales.sendQuotation — the guarded draft→sent transition behind the
  // "Save & Send" action. `sales.updateQuotation` refuses any status but
  // 'draft' (it only edits draft rows), so routing the send through it left
  // the quotation in 'draft' while the UI reported success. Same shape as
  // claimQuotation: row-locked conditional UPDATE, zero rows means the row is
  // not a draft (or not found) and `current_status` tells the caller why.
  registerRpc('sales.sendQuotation', {
    permission: 'sales.edit',
    compose: (p, session) => {
      const ownerId = isOwnOnly(session, 'sales') ? session.user.id : null;
      return {
        sql: `WITH cur AS (
                SELECT id
                  FROM quotations
                 WHERE id = $1::uuid AND company_id = $2::uuid
                   AND status = 'draft'
                   AND ($3::uuid IS NULL OR created_by = $3::uuid)
                 FOR UPDATE
              ),
              upd AS (
                UPDATE quotations q
                   SET status = 'sent', updated_by = $4::uuid, updated_at = NOW()
                  FROM cur
                 WHERE q.id = cur.id AND q.company_id = $2::uuid
                RETURNING q.id
              )
              SELECT (SELECT id::text FROM upd) AS id,
                     (SELECT status::text FROM quotations WHERE id = $1::uuid AND company_id = $2::uuid) AS current_status`,
        params: [String(p.id), session.user.companyId, ownerId, session.user.id],
      };
    },
    paramCount: 4,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // sales.releaseQuotation — compensating action when the invoice creation that
  // followed a successful claim fails. NOT EXISTS keeps it from un-claiming a
  // quotation behind a real invoice (the create may have committed even if the
  // response was lost).
  registerRpc('sales.releaseQuotation', {
    permission: 'sales.edit',
    compose: (p, session) => ({
      sql: `UPDATE quotations
              SET status = $3, updated_by = $4::uuid, updated_at = NOW()
            WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'converted'
            RETURNING id`,
      params: [String(p.id), session.user.companyId, String(p.previousStatus || 'sent'), session.user.id],
    }),
    paramCount: 4,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
      if (!['draft', 'sent', 'accepted'].includes(String(p.previousStatus))) {
        throw new Error('previousStatus must be a convertible state');
      }
    },
  });

  // sales.getReturns
  registerRpc('sales.getReturns', {
    compose: (p, session) => ({
      sql: `SELECT r.*, c.name as customer_name, i.invoice_number as invoice_number_ref FROM sales_returns r LEFT JOIN customers c ON r.customer_id = c.id LEFT JOIN sales_invoices i ON r.invoice_id = i.id WHERE r.company_id = $1 AND ($2::boolean IS TRUE OR r.deleted_at IS NULL) ORDER BY r.date DESC`,
      params: [session.user.companyId, p.includeDeleted === true],
    }),
    paramCount: 2,
  });

  // sales.getReturnsPaginated
  registerRpc('sales.getReturnsPaginated', {
    compose: (p, session) => {
      const page = Math.max(1, Number(p.page) || 1);
      const pageSize = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = (page - 1) * pageSize;
      // Phase-45: appended $7 (no renumbering) — server return-number pass.
      const returnSearch = typeof p.returnNumber === 'string' && p.returnNumber ? `%${p.returnNumber}%` : null;
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count
                        FROM sales_returns r LEFT JOIN customers c ON r.customer_id = c.id LEFT JOIN sales_invoices i ON r.invoice_id = i.id
                       WHERE r.company_id = $1::uuid AND ($2::text IS NULL OR r.status = $2) AND ($3::uuid IS NULL OR r.customer_id = $3) AND ($6::boolean IS TRUE OR r.deleted_at IS NULL) AND ($7::text IS NULL OR r.return_number ILIKE $7 OR r.reference ILIKE $7)) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT r.*, c.name as customer_name, i.invoice_number as invoice_number_ref
                      FROM sales_returns r LEFT JOIN customers c ON r.customer_id = c.id LEFT JOIN sales_invoices i ON r.invoice_id = i.id
                     WHERE r.company_id = $1::uuid AND ($2::text IS NULL OR r.status = $2) AND ($3::uuid IS NULL OR r.customer_id = $3) AND ($6::boolean IS TRUE OR r.deleted_at IS NULL) AND ($7::text IS NULL OR r.return_number ILIKE $7 OR r.reference ILIKE $7)
                    ORDER BY r.date DESC
                    LIMIT $4 OFFSET $5
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, p.status || null, UUID_FILTER(p.customerId), pageSize, offset, p.includeDeleted === true, returnSearch],
      };
    },
    paramCount: 7,
  });

  // sales.getReturnById
  registerRpc('sales.getReturnById', {
    compose: (p, session) => ({
      sql: `SELECT r.*, c.name as customer_name, i.invoice_number as invoice_number_ref, COALESCE(json_agg(json_build_object('id', l.id, 'return_id', l.return_id, 'product_id', l.product_id, 'product_name', p.name_ar, 'product_code', p.code, 'barcode', p.barcode, 'sku', p.sku, 'unit', p.unit, 'quantity', l.quantity, 'unit_price', l.unit_price, 'line_total', l.line_total, 'unit_id', l.unit_id, 'unit_factor', l.unit_factor, 'base_quantity', l.base_quantity)) FILTER (WHERE l.id IS NOT NULL), '[]'::json) AS lines FROM sales_returns r LEFT JOIN customers c ON r.customer_id = c.id LEFT JOIN sales_invoices i ON r.invoice_id = i.id LEFT JOIN sales_return_lines l ON l.return_id = r.id LEFT JOIN products p ON l.product_id = p.id WHERE r.id = $1::uuid AND r.company_id = $2::uuid GROUP BY r.id, c.name, i.invoice_number LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // Phase-92: posted returned base quantities per product for an
  // invoice (reversal remainder computation).
  registerRpc('sales.getReturnedQuantities', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.invoiceId || ''))) throw new Error('invoiceId must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT srl.product_id, COALESCE(SUM(COALESCE(NULLIF(srl.base_quantity, 0), srl.quantity)), 0) AS qty
              FROM sales_return_lines srl
              JOIN sales_returns sr ON sr.id = srl.return_id
             WHERE sr.invoice_id = $1::uuid AND sr.company_id = $2::uuid AND sr.status = 'posted'
             GROUP BY srl.product_id`,
      params: [String(p.invoiceId), session.user.companyId],
    }),
  });

  // sales.createReturn
  registerRpc('sales.createReturn', {
    compose: (p, session) => {
      const cid = session.user.companyId;
      const uid = session.user.id;
      const srRate = Number(p.exchangeRate) > 0 ? Number(p.exchangeRate) : 1;
      const srBase = p.baseCurrencyAmount !== undefined ? Number(p.baseCurrencyAmount) : (Number(p.totalAmount) || 0) * srRate;
      const params = [cid, String(p.returnNumber || ''), p.invoiceId || null, String(p.customerId), p.date || null, Number(p.subtotal) || 0, Number(p.vatAmount) || 0, Number(p.totalAmount) || 0, p.reason || null, 'draft', p.paymentType || 'credit', p.cashBoxId || null, p.notes || null, uid, uid, p.reference || null, p.currencyCode || 'YER', srRate, srBase];
      let sql = `WITH ret AS (INSERT INTO sales_returns (company_id, return_number, invoice_id, customer_id, date, subtotal, vat_amount, total_amount, reason, status, payment_type, cash_box_id, notes, created_by, updated_by, reference, currency_code, exchange_rate, base_currency_amount) VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::date, $6::numeric, $7::numeric, $8::numeric, $9, $10::varchar, $11, $12::uuid, $13, $14::uuid, $15::uuid, $16, $17, $18::numeric, $19::numeric) RETURNING id)`;
      if (Array.isArray(p.lines) && p.lines.length) {
        const lineValues = [];
        for (const line of p.lines) {
          const off = params.length;
          const usnap = snapLineUnit(line);
          lineValues.push(`($${off + 1}::uuid, $${off + 2}::numeric, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::uuid, $${off + 6}::numeric, $${off + 7}::numeric)`);
          params.push(String(line.productId), Number(line.quantity) || 0, Number(line.unitPrice) || 0, Number(line.lineTotal) || 0, usnap.unitId, usnap.unitFactor, usnap.baseQuantity);
        }
        sql += `,lines_ins AS (INSERT INTO sales_return_lines (return_id, product_id, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity) SELECT ret.id, v.product_id, v.quantity, v.unit_price, v.line_total, v.unit_id, v.unit_factor, v.base_quantity FROM ret JOIN (VALUES ${lineValues.join(', ')}) v(product_id, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity) ON true)`;
      }
      sql += ' SELECT id FROM ret';
      return { sql, params };
    },
    paramCount: null,
    validate: async (p, session) => {
      if (!p.returnNumber) throw new Error('returnNumber required');
      if (!p.customerId) throw new Error('customerId required');
      if (p.status !== undefined && p.status !== 'draft') throw new Error('Returns must be created as drafts');
      await assertCompanyReferences('customers', [p.customerId], session.user.companyId, 'Customer not found in company');
      if (p.invoiceId) await assertCompanyReferences('sales_invoices', [p.invoiceId], session.user.companyId, 'Invoice not found in company');
      if (p.cashBoxId) await assertCompanyReferences('cash_boxes', [p.cashBoxId], session.user.companyId, 'Cash box not found in company');
      await assertCompanyReferences('products', (Array.isArray(p.lines) ? p.lines : []).map((line) => line.productId), session.user.companyId, 'Product not found in company');
    },
  });

  // sales.updateReturn (transaction: dynamic header SET + line rebuild)
  ipcMain.handle('db:rpc:sales.updateReturn', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'sales.edit')) return { success: false, error: 'Permission denied' };
    const p = payload.data || {};
    if (!p.id) return { success: false, error: 'id required' };
    if (p.status !== undefined && p.status !== 'draft') return { success: false, error: 'Use the return posting method to change status' };
    const cid = session.user.companyId;
    const uid = session.user.id;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const expectedVersion = p.expectedVersion !== undefined ? Number(p.expectedVersion) : null;
      const checkSql = `SELECT status, created_by, doc_version FROM sales_returns WHERE id = $1::uuid AND company_id = $2::uuid${expectedVersion !== null ? ' AND doc_version = $3::int' : ''} FOR UPDATE`;
      const checkParams = expectedVersion !== null ? [String(p.id), cid, expectedVersion] : [String(p.id), cid];
      assertSqlAuthorized(session, checkSql, checkParams);
      const check = await execQuery(client, checkSql, checkParams);
      if (!check.rows?.length) {
        const exists = await execQuery(client, 'SELECT 1 FROM sales_returns WHERE id = $1::uuid AND company_id = $2::uuid', [String(p.id), cid]);
        await client.query('ROLLBACK');
        if (exists.rows?.length && expectedVersion !== null) {
          return { success: false, error: 'Document was modified by another user — reload the form' };
        }
        return { success: false, error: 'Return not found' };
      }
      if (!canAccessOwnedRow(session, 'sales', check.rows[0].created_by)) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Return not found' };
      }
      if (String(check.rows[0].status || '') !== 'draft') {
        await client.query('ROLLBACK');
        return { success: false, error: 'Only draft returns can be updated' };
      }
      if (p.invoiceId) {
        const invoiceSql = `SELECT id FROM sales_invoices WHERE id = $1::uuid AND company_id = $2::uuid`;
        assertSqlAuthorized(session, invoiceSql, [String(p.invoiceId), cid]);
        const invoice = await execQuery(client, invoiceSql, [String(p.invoiceId), cid]);
        if (!invoice.rows?.length) {
          await client.query('ROLLBACK');
          return { success: false, error: 'Invoice not found in company' };
        }
      }
      if (p.customerId !== undefined) {
        const customerSql = `SELECT id FROM customers WHERE id = $1::uuid AND company_id = $2::uuid`;
        assertSqlAuthorized(session, customerSql, [String(p.customerId), cid]);
        const customer = await execQuery(client, customerSql, [String(p.customerId), cid]);
        if (!customer.rows?.length) {
          await client.query('ROLLBACK');
          return { success: false, error: 'Customer not found in company' };
        }
      }
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.invoiceId !== undefined) { fields.push(`invoice_id = $${idx++}::uuid`); values.push(p.invoiceId || null); }
      if (p.customerId !== undefined) { fields.push(`customer_id = $${idx++}::uuid`); values.push(p.customerId); }
      if (p.date !== undefined) { fields.push(`date = $${idx++}::date`); values.push(p.date); }
      if (p.subtotal !== undefined) { fields.push(`subtotal = $${idx++}::numeric`); values.push(p.subtotal); }
      if (p.vatAmount !== undefined) { fields.push(`vat_amount = $${idx++}::numeric`); values.push(p.vatAmount); }
      if (p.totalAmount !== undefined) { fields.push(`total_amount = $${idx++}::numeric`); values.push(p.totalAmount); }
      if (p.reason !== undefined) { fields.push(`reason = $${idx++}`); values.push(p.reason); }
      if (p.paymentType !== undefined) { fields.push(`payment_type = $${idx++}`); values.push(p.paymentType); }
      if (p.cashBoxId !== undefined) { fields.push(`cash_box_id = $${idx++}::uuid`); values.push(p.cashBoxId || null); }
      if (p.reference !== undefined) { fields.push(`reference = $${idx++}`); values.push(p.reference || null); }
      if (p.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(p.notes); }
      fields.push(`doc_version = doc_version + 1`);
      fields.push(`updated_by = $${idx++}::uuid`, `updated_at = NOW()`);
      values.push(uid, String(p.id), cid);
      const updateSql = `UPDATE sales_returns SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid`;
      assertSqlAuthorized(session, updateSql, values, { allowFinancialUpdate: true });
      await execQuery(client, updateSql, values);
      if (p.lines !== undefined) {
        if (!Array.isArray(p.lines) || p.lines.length === 0) {
          await client.query('ROLLBACK');
          return { success: false, error: 'At least one line is required.' };
        }
        const deleteSql = `DELETE FROM sales_return_lines WHERE return_id = $1::uuid AND $2::uuid = (SELECT company_id FROM sales_returns WHERE id = $1)`;
        assertSqlAuthorized(session, deleteSql, [String(p.id), cid]);
        await execQuery(client, deleteSql, [String(p.id), cid]);
        const lineValues = [];
        const lineParams = [];
        for (const line of p.lines) {
          const off = lineParams.length;
          const usnap = snapLineUnit(line);
          lineValues.push(`($${off + 1}::uuid, $${off + 2}::uuid, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::numeric, $${off + 6}::uuid, $${off + 7}::numeric, $${off + 8}::numeric)`);
          lineParams.push(String(p.id), String(line.productId), Number(line.quantity) || 0, Number(line.unitPrice) || 0, Number(line.lineTotal) || 0, usnap.unitId, usnap.unitFactor, usnap.baseQuantity);
        }
        lineParams.push(cid);
        const insertSql = `INSERT INTO sales_return_lines (return_id, product_id, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity)
          SELECT v.* FROM (VALUES ${lineValues.join(', ')}) v(return_id, product_id, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity)
          JOIN products p ON p.id = v.product_id AND p.company_id = $${lineParams.length}::uuid
          WHERE EXISTS (SELECT 1 FROM sales_returns r WHERE r.id = $1::uuid AND r.company_id = $${lineParams.length}::uuid)`;
        assertSqlAuthorized(session, insertSql, lineParams, { readOnlyTables: ['products'] });
        const inserted = await execQuery(client, insertSql, lineParams);
        if (Number(inserted.rowCount) !== p.lines.length) throw new Error('Product not found in company');
      }
      await client.query('COMMIT');
      return { success: true };
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (rbErr) { void rbErr; }
      return { success: false, error: e.message || String(e) };
    } finally {
      client.release();
    }
  });

  // sales.deleteReturn (guarded CTE: draft only; soft delete 0018)
  registerRpc('sales.deleteReturn', {
    permission: 'sales.delete',
    compose: (p, session) => {
      const ownerId = isOwnOnly(session, 'sales') ? session.user.id : null;
      return {
        sql: `WITH check_row AS (SELECT status, created_by, deleted_at FROM sales_returns WHERE id = $1::uuid AND company_id = $2::uuid AND ($3::uuid IS NULL OR created_by = $3::uuid)), del AS (UPDATE sales_returns SET deleted_at = NOW(), deleted_by = $5::uuid, deleted_reason = $4, updated_by = $5::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft' AND deleted_at IS NULL AND ($3::uuid IS NULL OR created_by = $3::uuid) RETURNING id) SELECT (SELECT status::text FROM check_row), (SELECT deleted_at::text FROM check_row) AS deleted_at, (SELECT id::text AS id FROM del)`,
        params: [String(p.id), session.user.companyId, ownerId, String(p.reason).trim(), session.user.id],
      };
    },
    paramCount: 5,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
      if (!p.reason || String(p.reason).trim().length < 3) throw new Error('Deletion reason is required');
    },
  });

  // sales.postReturn (atomic: status flip + customer balance decrement)
  registerRpc('sales.postReturn', {
    permission: 'sales.post',
    compose: (p, session) => {
      const ownerId = isOwnOnly(session, 'sales') ? session.user.id : null;
      return {
        sql: `WITH upd AS (UPDATE sales_returns SET status = 'posted', updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft' AND ($4::uuid IS NULL OR created_by = $4::uuid) RETURNING customer_id, total_amount, return_number, date), bal AS (UPDATE customers SET balance = balance - (SELECT total_amount FROM upd), updated_by = $3::uuid, updated_at = NOW() WHERE id = (SELECT customer_id FROM upd) AND company_id = $2::uuid AND (SELECT total_amount FROM upd) <> 0) SELECT u.customer_id, u.total_amount, u.return_number, u.date, c.name AS customer_name FROM upd u LEFT JOIN customers c ON u.customer_id = c.id`,
        params: [String(p.id), session.user.companyId, session.user.id, ownerId],
      };
    },
    paramCount: 4,
    validate: async () => {
      throw new Error('Partial sales return posting RPC is disabled; use the unified posting transaction');
    },
  });

  // ── Purchases (المشتريات) ───────────────────────────────────────────
  // The purchases module is the AP mirror of the sales module. SQL here is
  // composed main-side from scalar payload values only; `company_id` and the
  // audit `user_id` come from the authenticated session, never from payload.
  // The SQL is kept byte-equivalent to the renderer fallback in
  // `src/modules/purchases/api.ts` (and to the e2e shim) so a tenant sees
  // the same balances/statement rows on every backend.

  // Supplier list + per-supplier ledger balance. The `computed_balance`
  // sub-selects mirror the statement formula (opening + credit invoices -
  // posted payments - posted returns), so list cards, supplier cards and the
  // statement can never disagree.
  registerRpc('purchases.getSuppliers', {
    anyOf: ['purchases.view', 'purchases.own', 'purchases.create', 'manufacturing.view', 'manufacturing.create', 'reports.view'],
    skipTablePermissions: true,
    compose: (p, session) => ({
      sql: `SELECT s.*,
              (COALESCE(s.opening_balance,0)
                + COALESCE((SELECT SUM(COALESCE(pi.base_currency_amount, pi.total_amount)) FROM purchase_invoices pi WHERE pi.supplier_id = s.id AND pi.company_id = s.company_id AND pi.status IN ('posted', 'partially_paid', 'paid') AND pi.deleted_at IS NULL AND COALESCE(pi.payment_type, 'credit') <> 'cash'),0)
               - COALESCE((SELECT SUM(COALESCE(pv.base_currency_amount, pv.amount)) FROM payment_vouchers pv WHERE pv.supplier_id = s.id AND pv.company_id = s.company_id AND pv.status = 'posted' AND pv.deleted_at IS NULL),0)
               - COALESCE((SELECT SUM(COALESCE(NULLIF(pr.base_currency_amount, 0), pr.total_amount)) FROM purchase_returns pr WHERE pr.supplier_id = s.id AND pr.company_id = s.company_id AND pr.status = 'posted' AND pr.deleted_at IS NULL),0)
              ) AS computed_balance
             FROM suppliers s WHERE s.company_id = $1::uuid AND s.is_active = true ORDER BY s.name`,
      params: [session.user.companyId],
    }),
    paramCount: 1,
  });

  registerRpc('purchases.getSuppliersPaginated', {
    anyOf: ['purchases.view', 'purchases.own', 'purchases.create', 'manufacturing.view', 'manufacturing.create', 'reports.view'],
    skipTablePermissions: true,
    compose: (p, session) => {
      const page = Math.max(1, Number(p.page) || 1);
      const pageSize = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = (page - 1) * pageSize;
      const isActive = p.isActive === undefined || p.isActive === null ? null : (p.isActive === true || p.isActive === 'true');
      return {
        sql: `SELECT c.*, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count,
                             COUNT(*) FILTER (WHERE cb.is_active)::int AS agg_active_count,
                             COALESCE(SUM(cb.bal), 0) AS agg_total_balance,
                             COALESCE(SUM(GREATEST(cb.bal, 0)), 0) AS agg_payable_total,
                             COALESCE(SUM(ABS(LEAST(cb.bal, 0))), 0) AS agg_credit_total
                        FROM (SELECT s.is_active, (COALESCE(s.opening_balance,0)
                + COALESCE((SELECT SUM(COALESCE(pi.base_currency_amount, pi.total_amount)) FROM purchase_invoices pi WHERE pi.supplier_id = s.id AND pi.company_id = s.company_id AND pi.status IN ('posted', 'partially_paid', 'paid') AND pi.deleted_at IS NULL AND COALESCE(pi.payment_type, 'credit') <> 'cash'),0)
               - COALESCE((SELECT SUM(COALESCE(pv.base_currency_amount, pv.amount)) FROM payment_vouchers pv WHERE pv.supplier_id = s.id AND pv.company_id = s.company_id AND pv.status = 'posted' AND pv.deleted_at IS NULL),0)
               - COALESCE((SELECT SUM(COALESCE(NULLIF(pr.base_currency_amount, 0), pr.total_amount)) FROM purchase_returns pr WHERE pr.supplier_id = s.id AND pr.company_id = s.company_id AND pr.status = 'posted' AND pr.deleted_at IS NULL),0)
              ) AS bal FROM suppliers s
                       WHERE s.company_id = $1::uuid AND ($2::boolean IS NULL OR s.is_active = $2) AND ($3::text IS NULL OR s.name ILIKE $3)) cb) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT s.*, (COALESCE(s.opening_balance,0)
                + COALESCE((SELECT SUM(COALESCE(pi.base_currency_amount, pi.total_amount)) FROM purchase_invoices pi WHERE pi.supplier_id = s.id AND pi.company_id = s.company_id AND pi.status IN ('posted', 'partially_paid', 'paid') AND pi.deleted_at IS NULL AND COALESCE(pi.payment_type, 'credit') <> 'cash'),0)
               - COALESCE((SELECT SUM(COALESCE(pv.base_currency_amount, pv.amount)) FROM payment_vouchers pv WHERE pv.supplier_id = s.id AND pv.company_id = s.company_id AND pv.status = 'posted' AND pv.deleted_at IS NULL),0)
               - COALESCE((SELECT SUM(COALESCE(NULLIF(pr.base_currency_amount, 0), pr.total_amount)) FROM purchase_returns pr WHERE pr.supplier_id = s.id AND pr.company_id = s.company_id AND pr.status = 'posted' AND pr.deleted_at IS NULL),0)
              ) AS computed_balance
                      FROM suppliers s
                     WHERE s.company_id = $1::uuid AND ($2::boolean IS NULL OR s.is_active = $2) AND ($3::text IS NULL OR s.name ILIKE $3)
                    ORDER BY s.name
                    LIMIT $4 OFFSET $5
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, isActive, TEXT_FILTER(p.search), pageSize, offset],
      };
    },
    paramCount: 5,
  });

  // purchases.getLastPartyPrice — this supplier's last charged price for a
  // product (posted tier first, drafts second; mirror of the sales twin).
  registerRpc('purchases.getLastPartyPrice', {
    anyOf: ['purchases.view', 'purchases.own', 'purchases.create', 'purchases.edit', 'purchases.post', 'manufacturing.view', 'manufacturing.create', 'reports.view'],
    skipTablePermissions: true,
    paramCount: 3,
    validate: (p) => {
      if (!p.supplierId || !p.productId) throw new Error('supplierId and productId required');
    },
    compose: (p, session) => ({
      sql: `SELECT l.unit_price, l.unit_factor, l.unit_id, l.currency_code, l.exchange_rate,
                   i.date::text AS doc_date, i.invoice_number AS doc_number,
                   (i.status = 'draft') AS is_draft
            FROM purchase_invoice_lines l
            JOIN purchase_invoices i ON i.id = l.invoice_id
            WHERE i.company_id = $1::uuid AND i.supplier_id = $2::uuid AND l.product_id = $3::uuid
              AND i.status <> 'cancelled' AND i.deleted_at IS NULL
            ORDER BY CASE WHEN i.status = 'draft' THEN 1 ELSE 0 END, i.date DESC, i.created_at DESC
            LIMIT 20`,
      params: [session.user.companyId, String(p.supplierId), String(p.productId)],
    }),
  });

  registerRpc('purchases.getSupplierById', {
    anyOf: ['purchases.view', 'purchases.own', 'purchases.create', 'manufacturing.view', 'manufacturing.create', 'reports.view'],
    skipTablePermissions: true,
    compose: (p, session) => ({
      sql: `SELECT s.*,
              (COALESCE(s.opening_balance,0)
                + COALESCE((SELECT SUM(COALESCE(pi.base_currency_amount, pi.total_amount)) FROM purchase_invoices pi WHERE pi.supplier_id = s.id AND pi.company_id = s.company_id AND pi.status IN ('posted', 'partially_paid', 'paid') AND pi.deleted_at IS NULL AND COALESCE(pi.payment_type, 'credit') <> 'cash'),0)
               - COALESCE((SELECT SUM(COALESCE(pv.base_currency_amount, pv.amount)) FROM payment_vouchers pv WHERE pv.supplier_id = s.id AND pv.company_id = s.company_id AND pv.status = 'posted' AND pv.deleted_at IS NULL),0)
               - COALESCE((SELECT SUM(COALESCE(NULLIF(pr.base_currency_amount, 0), pr.total_amount)) FROM purchase_returns pr WHERE pr.supplier_id = s.id AND pr.company_id = s.company_id AND pr.status = 'posted' AND pr.deleted_at IS NULL),0)
              ) AS computed_balance
             FROM suppliers s WHERE s.id = $1::uuid AND s.company_id = $2::uuid LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // Unified statement (opening + invoices + payments + returns) in ONE query
  // with a running balance — the last row's balance is the supplier's FULL
  // balance. For suppliers, credit = we owe them (purchases), debit = we
  // paid / returned, mirroring the supplier (AP) account nature.
  registerRpc('purchases.getSupplierStatement', {
    compose: (p, session) => ({
      sql: `WITH entries AS (
        SELECT gen_random_uuid() AS id, COALESCE(s.opening_date, DATE '1900-01-01') AS date,
               'opening' AS type, 'OPENING' AS doc_number, 'رصيد افتتاحي' AS description,
               CASE WHEN s.opening_balance < 0 THEN -s.opening_balance ELSE 0 END AS debit,
               CASE WHEN s.opening_balance >= 0 THEN s.opening_balance ELSE 0 END AS credit,
               0 AS sort_type
        FROM suppliers s
        WHERE s.id = $1::uuid AND s.company_id = $2::uuid AND s.opening_balance <> 0
        UNION ALL
        SELECT id, date, 'invoice' AS type, invoice_number AS doc_number, ('فاتورة مشتريات' || CASE WHEN COALESCE(notes,'') <> '' THEN ' - ' || notes ELSE '' END) AS description,
               0::numeric AS debit, total_amount AS credit, 1 AS sort_type
        FROM purchase_invoices
        WHERE supplier_id = $1::uuid AND company_id = $2::uuid AND status IN ('posted', 'partially_paid', 'paid') AND deleted_at IS NULL AND COALESCE(payment_type, 'credit') <> 'cash'
        UNION ALL
        SELECT id, date, 'return' AS type, return_number AS doc_number, ('مردود مشتريات' || CASE WHEN COALESCE(NULLIF(notes,''), reason, '') <> '' THEN ' - ' || COALESCE(NULLIF(notes,''), reason) ELSE '' END) AS description,
               total_amount AS debit, 0::numeric AS credit, 1 AS sort_type
        FROM purchase_returns
        WHERE supplier_id = $1::uuid AND company_id = $2::uuid AND status = 'posted' AND deleted_at IS NULL
        UNION ALL
        SELECT id, date, 'payment' AS type, voucher_number AS doc_number, ('سند صرف' || CASE WHEN COALESCE(notes,'') <> '' THEN ' - ' || notes ELSE '' END) AS description,
               amount AS debit, 0::numeric AS credit, 2 AS sort_type
        FROM payment_vouchers
        WHERE supplier_id = $1::uuid AND company_id = $2::uuid AND status = 'posted' AND deleted_at IS NULL
        UNION ALL
        SELECT je.id, t.date, 'journal' AS type, COALESCE(NULLIF(t.reference,''),'JE') AS doc_number, COALESCE(NULLIF(t.description,''),'قيد يومي') AS description,
               je.debit, je.credit, 3 AS sort_type
        FROM journal_entries je
        JOIN transactions t ON t.id = je.transaction_id
        JOIN accounts a ON a.id = je.account_id AND a.company_id = $2::uuid AND a.type IN ('asset','liability')
        WHERE je.party_type = 'supplier' AND je.party_id = $1::uuid AND je.company_id = $2::uuid
          AND t.company_id = $2::uuid AND t.status = 'posted' AND t.deleted_at IS NULL
          AND (t.source_type IS NULL OR t.source_type = 'manual_journal')
          AND (je.debit <> 0 OR je.credit <> 0)
      )
      SELECT id::text AS id, date, type, doc_number AS document_number, description, debit, credit,
             SUM(credit - debit) OVER (ORDER BY date, sort_type, doc_number) AS balance
      FROM entries
      ORDER BY date, sort_type, doc_number`,
      params: [String(p.supplierId), session.user.companyId],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.supplierId) throw new Error('supplierId required');
    },
  });

  // Aging = opening + outstanding invoices - posted payments - posted returns.
  // Bucketing stays in the renderer (date math against "today" belongs to the
  // caller's clock), so the channel returns the same raw leg rows as the
  // fallback query.
  registerRpc('purchases.getApAging', {
    compose: (p, session) => ({
      sql: `SELECT COALESCE(due_date, date) AS aging_date, (COALESCE(base_currency_amount, total_amount) - COALESCE(base_currency_paid, paid_amount, 0)) AS due_amount
            FROM purchase_invoices
            WHERE supplier_id = $1 AND company_id = $2 AND status IN ('posted', 'partially_paid', 'paid') AND COALESCE(payment_type, 'credit') <> 'cash' AND deleted_at IS NULL
            UNION ALL
            SELECT COALESCE(opening_date, DATE '1900-01-01') AS aging_date, COALESCE(opening_balance, 0) AS due_amount
            FROM suppliers WHERE id = $1 AND company_id = $2 AND COALESCE(opening_balance, 0) > 0
            UNION ALL
            SELECT date AS aging_date, -GREATEST(COALESCE(base_currency_amount, amount, 0) - COALESCE(base_currency_applied, amount_applied, 0), 0) AS due_amount
            FROM payment_vouchers WHERE supplier_id = $1 AND company_id = $2 AND status = 'posted' AND deleted_at IS NULL
            UNION ALL
            SELECT date AS aging_date, -COALESCE(NULLIF(base_currency_amount, 0), total_amount, 0) AS due_amount
            FROM purchase_returns WHERE supplier_id = $1 AND company_id = $2 AND status = 'posted' AND deleted_at IS NULL
            UNION ALL
            SELECT t.date AS aging_date, (je.credit - je.debit) AS due_amount
            FROM journal_entries je
            JOIN transactions t ON t.id = je.transaction_id AND t.company_id = $2 AND t.status = 'posted' AND t.deleted_at IS NULL AND (t.source_type IS NULL OR t.source_type = 'manual_journal')
            JOIN accounts a ON a.id = je.account_id AND a.company_id = $2 AND a.type IN ('asset','liability')
            WHERE je.party_type = 'supplier' AND je.party_id = $1 AND je.company_id = $2 AND (je.debit <> 0 OR je.credit <> 0)`,
      params: [String(p.supplierId), session.user.companyId],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.supplierId) throw new Error('supplierId required');
    },
  });

  // Full AP = opening + outstanding invoices - posted payments - posted returns.
  // Four aggregate legs (one row each); the renderer sums them, exactly like
  // the fallback path, so both backends produce the same total.
  registerRpc('purchases.getApAgingTotal', {
    compose: (p, session) => ({
      sql: `SELECT COALESCE(SUM(COALESCE(base_currency_amount, total_amount) - COALESCE(base_currency_paid, paid_amount, 0)), 0) AS outstanding FROM purchase_invoices WHERE company_id = $1 AND status IN ('posted', 'partially_paid', 'paid') AND COALESCE(payment_type, 'credit') <> 'cash' AND deleted_at IS NULL
             UNION ALL SELECT COALESCE(SUM(COALESCE(opening_balance,0)),0) FROM suppliers WHERE company_id = $1 AND COALESCE(opening_balance, 0) > 0
             UNION ALL SELECT -COALESCE(SUM(GREATEST(COALESCE(base_currency_amount, amount, 0) - COALESCE(base_currency_applied, amount_applied, 0), 0)),0) FROM payment_vouchers WHERE company_id = $1 AND status = 'posted' AND deleted_at IS NULL
             UNION ALL SELECT -COALESCE(SUM(COALESCE(NULLIF(base_currency_amount, 0), total_amount, 0)),0) FROM purchase_returns WHERE company_id = $1 AND status = 'posted' AND deleted_at IS NULL
             UNION ALL SELECT COALESCE(SUM(je.credit - je.debit),0) FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id AND t.company_id = $1 AND t.status = 'posted' AND t.deleted_at IS NULL AND (t.source_type IS NULL OR t.source_type = 'manual_journal') JOIN accounts a ON a.id = je.account_id AND a.company_id = $1 AND a.type IN ('asset','liability') WHERE je.party_type = 'supplier' AND je.company_id = $1 AND (je.debit <> 0 OR je.credit <> 0)`,
      params: [session.user.companyId, session.user.companyId, session.user.companyId, session.user.companyId],
    }),
    paramCount: 4,
  });

  // ── Purchases documents (Phase 0 slice A2) ────────────────────────────
  // Invoice / order / return reads. The three `*ById` channels fold the line
  // rows into one `lines` json array (same columns the renderer fallback
  // selected with `l.*` + the product display fields) so a document and its
  // lines cost ONE round-trip instead of two.
  //
  // NOTE (permission model, unchanged by this slice): these statements read
  // `products` (inventory module rule), so a role holding ONLY
  // `purchases.view` is refused — exactly as the raw renderer path already
  // refused it, because both go through the same assertSqlAuthorized. Every
  // default role that carries `purchases.view` also carries `inventory.view`.
  // Only purchase_invoice_lines carries currency columns (0000_init.sql);
  // purchase_order_lines / purchase_return_lines do NOT — selecting them
  // there fails the whole getOrderById/getReturnById RPC with 42703 on
  // desktop (conversion + order/return editors). Order lines additionally
  // expose received_quantity, which the shared shape previously dropped.
  const purchaseLineJson = (parentCol, { currency = false, received = false } = {}) => `COALESCE(json_agg(json_build_object(
      'id', l.id, '${parentCol}', l.${parentCol}, 'product_id', l.product_id,
      'product_name', p.name_ar, 'product_code', p.code, 'barcode', p.barcode,
      'sku', p.sku, 'unit', p.unit, 'quantity', l.quantity, 'unit_price', l.unit_price,
      'line_total', l.line_total, 'unit_id', l.unit_id, 'unit_factor', l.unit_factor,
      'base_quantity', l.base_quantity, 'description', l.description${
        currency ? `,\n      'currency_code', l.currency_code, 'exchange_rate', l.exchange_rate,\n      'base_currency_line_total', l.base_currency_line_total` : ''
      }${
        received ? `,\n      'received_quantity', l.received_quantity` : ''
      }
    )) FILTER (WHERE l.id IS NOT NULL), '[]'::json) AS lines`;

  registerRpc('purchases.getInvoices', {
    compose: (p, session) => ({
      sql: `SELECT i.*, s.name as supplier_name, s.id as supplier_id
            FROM purchase_invoices i
            LEFT JOIN suppliers s ON i.supplier_id = s.id
            WHERE i.company_id = $1::uuid AND ($2::boolean IS TRUE OR i.deleted_at IS NULL)
            ORDER BY i.date DESC`,
      params: [session.user.companyId, p.includeDeleted === true],
    }),
    paramCount: 2,
  });

  // Outstanding AP per supplier — the payment-allocation picker.
  registerRpc('purchases.getOutstandingInvoicesForSupplier', {
    compose: (p, session) => ({
      sql: `SELECT i.*, s.name as supplier_name
            FROM purchase_invoices i
            LEFT JOIN suppliers s ON i.supplier_id = s.id
            WHERE i.company_id = $1::uuid
              AND i.supplier_id = $2::uuid
              AND i.status IN ('posted', 'partially_paid')
              AND i.deleted_at IS NULL
              AND (i.total_amount - COALESCE(i.paid_amount, 0)) > 0
            ORDER BY i.date ASC`,
      params: [session.user.companyId, String(p.supplierId)],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.supplierId) throw new Error('supplierId required');
    },
  });

  registerRpc('purchases.getInvoicesPaginated', {
    compose: (p, session) => {
      const page = Math.max(1, Number(p.page) || 1);
      const pageSize = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = (page - 1) * pageSize;
      const status = typeof p.status === 'string' && p.status !== '' ? p.status : null;
      const supplierId = typeof p.supplierId === 'string' && /^[0-9a-fA-F]{8}-/.test(p.supplierId) ? p.supplierId : null;
      const invoiceNumber = typeof p.invoiceNumber === 'string' && p.invoiceNumber.trim() !== '' ? p.invoiceNumber.trim() : null;
      return {
        // Document-number search stays server-side and exact (ASCII codes need
        // no Arabic normalization) — mirrors the renderer fallback. `reference`
        // is included: the paper document number is what a reviewer searches.
        sql: `SELECT c.*, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count,
                             COALESCE(SUM(CASE WHEN i.status IN ('posted', 'partially_paid', 'paid') AND i.deleted_at IS NULL THEN i.total_amount ELSE 0 END), 0) AS agg_posted_total,
                             COUNT(*) FILTER (WHERE i.status = 'draft' AND i.deleted_at IS NULL)::int AS agg_draft_count,
                             COALESCE(SUM(CASE WHEN i.status IN ('posted', 'partially_paid', 'paid') AND i.deleted_at IS NULL THEN GREATEST(COALESCE(i.total_amount, 0) - COALESCE(i.paid_amount, 0), 0) ELSE 0 END), 0) AS agg_outstanding_amount
                        FROM purchase_invoices i
              LEFT JOIN suppliers s ON i.supplier_id = s.id
                       WHERE i.company_id = $1::uuid
                AND ($2::text IS NULL OR i.status = $2)
                AND ($3::uuid IS NULL OR i.supplier_id = $3)
                AND ($4::text IS NULL OR i.invoice_number ILIKE '%' || $4 || '%' OR i.reference ILIKE '%' || $4 || '%') AND ($7::boolean IS TRUE OR i.deleted_at IS NULL)) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT i.*, s.name as supplier_name, s.id as supplier_id
                      FROM purchase_invoices i LEFT JOIN suppliers s ON i.supplier_id = s.id
                     WHERE i.company_id = $1::uuid AND ($2::text IS NULL OR i.status = $2) AND ($3::uuid IS NULL OR i.supplier_id = $3) AND ($4::text IS NULL OR i.invoice_number ILIKE '%' || $4 || '%' OR i.reference ILIKE '%' || $4 || '%') AND ($7::boolean IS TRUE OR i.deleted_at IS NULL)
                    ORDER BY i.date DESC
                    LIMIT $5 OFFSET $6
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, status, supplierId, invoiceNumber, pageSize, offset, p.includeDeleted === true],
      };
    },
    paramCount: 7,
  });

  registerRpc('purchases.getInvoiceById', {
    compose: (p, session) => ({
      sql: `SELECT i.*, s.name as supplier_name, ${purchaseLineJson('invoice_id', { currency: true })}
            FROM purchase_invoices i
            LEFT JOIN suppliers s ON i.supplier_id = s.id
            LEFT JOIN purchase_invoice_lines l ON l.invoice_id = i.id
            LEFT JOIN products p ON l.product_id = p.id
            WHERE i.id = $1::uuid AND i.company_id = $2::uuid AND i.deleted_at IS NULL
            GROUP BY i.id, s.name LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  registerRpc('purchases.getOrders', {
    compose: (p, session) => ({
      sql: `SELECT po.*, s.name as supplier_name, s.id as supplier_id
            FROM purchase_orders po
            LEFT JOIN suppliers s ON po.supplier_id = s.id
            WHERE po.company_id = $1::uuid
            ORDER BY po.date DESC`,
      params: [session.user.companyId],
    }),
    paramCount: 1,
  });

  registerRpc('purchases.getOrdersPaginated', {
    compose: (p, session) => {
      const page = Math.max(1, Number(p.page) || 1);
      const pageSize = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = (page - 1) * pageSize;
      const status = typeof p.status === 'string' && p.status !== '' ? p.status : null;
      const supplierId = typeof p.supplierId === 'string' && /^[0-9a-fA-F]{8}-/.test(p.supplierId) ? p.supplierId : null;
      // Phase-45: appended $6 (no renumbering) — server order-number pass.
      const orderSearch = typeof p.orderNumber === 'string' && p.orderNumber ? `%${p.orderNumber}%` : null;
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count
                        FROM purchase_orders po
              LEFT JOIN suppliers s ON po.supplier_id = s.id
                       WHERE po.company_id = $1::uuid
                AND ($2::text IS NULL OR po.status = $2)
                AND ($3::uuid IS NULL OR po.supplier_id = $3) AND ($6::text IS NULL OR po.order_number ILIKE $6 OR po.reference ILIKE $6)) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT po.*, s.name as supplier_name, s.id as supplier_id
                      FROM purchase_orders po LEFT JOIN suppliers s ON po.supplier_id = s.id
                     WHERE po.company_id = $1::uuid AND ($2::text IS NULL OR po.status = $2) AND ($3::uuid IS NULL OR po.supplier_id = $3) AND ($6::text IS NULL OR po.order_number ILIKE $6 OR po.reference ILIKE $6)
                    ORDER BY po.date DESC
                    LIMIT $4 OFFSET $5
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, status, supplierId, pageSize, offset, orderSearch],
      };
    },
    paramCount: 6,
  });

  registerRpc('purchases.getOrderById', {
    compose: (p, session) => ({
      sql: `SELECT po.*, s.name as supplier_name, ${purchaseLineJson('order_id', { received: true })}
            FROM purchase_orders po
            LEFT JOIN suppliers s ON po.supplier_id = s.id
            LEFT JOIN purchase_order_lines l ON l.order_id = po.id
            LEFT JOIN products p ON l.product_id = p.id
            WHERE po.id = $1::uuid AND po.company_id = $2::uuid
            GROUP BY po.id, s.name LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  registerRpc('purchases.getReturns', {
    compose: (p, session) => ({
      sql: `SELECT r.*, s.name as supplier_name, s.id as supplier_id
            FROM purchase_returns r
            LEFT JOIN suppliers s ON r.supplier_id = s.id
            WHERE r.company_id = $1::uuid AND ($2::boolean IS TRUE OR r.deleted_at IS NULL)
            ORDER BY r.date DESC`,
      params: [session.user.companyId, p.includeDeleted === true],
    }),
    paramCount: 2,
  });

  registerRpc('purchases.getReturnsPaginated', {
    compose: (p, session) => {
      const page = Math.max(1, Number(p.page) || 1);
      const pageSize = Math.max(1, Math.min(500, Number(p.pageSize) || 25));
      const offset = (page - 1) * pageSize;
      const status = typeof p.status === 'string' && p.status !== '' ? p.status : null;
      const supplierId = typeof p.supplierId === 'string' && /^[0-9a-fA-F]{8}-/.test(p.supplierId) ? p.supplierId : null;
      // Phase-45: appended $7 (no renumbering) — server return-number pass.
      const returnSearch = typeof p.returnNumber === 'string' && p.returnNumber ? `%${p.returnNumber}%` : null;
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count
                        FROM purchase_returns r
              LEFT JOIN suppliers s ON r.supplier_id = s.id
                       WHERE r.company_id = $1::uuid
                AND ($2::text IS NULL OR r.status = $2)
                AND ($3::uuid IS NULL OR r.supplier_id = $3) AND ($6::boolean IS TRUE OR r.deleted_at IS NULL) AND ($7::text IS NULL OR r.return_number ILIKE $7 OR r.reference ILIKE $7)) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT r.*, s.name as supplier_name, s.id as supplier_id
                      FROM purchase_returns r LEFT JOIN suppliers s ON r.supplier_id = s.id
                     WHERE r.company_id = $1::uuid AND ($2::text IS NULL OR r.status = $2) AND ($3::uuid IS NULL OR r.supplier_id = $3) AND ($6::boolean IS TRUE OR r.deleted_at IS NULL) AND ($7::text IS NULL OR r.return_number ILIKE $7 OR r.reference ILIKE $7)
                    ORDER BY r.date DESC
                    LIMIT $4 OFFSET $5
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, status, supplierId, pageSize, offset, p.includeDeleted === true, returnSearch],
      };
    },
    paramCount: 7,
  });

  registerRpc('purchases.getReturnById', {
    compose: (p, session) => ({
      sql: `SELECT r.*, s.name as supplier_name, ${purchaseLineJson('return_id')}
            FROM purchase_returns r
            LEFT JOIN suppliers s ON r.supplier_id = s.id
            LEFT JOIN purchase_return_lines l ON l.return_id = r.id
            LEFT JOIN products p ON l.product_id = p.id
            WHERE r.id = $1::uuid AND r.company_id = $2::uuid AND r.deleted_at IS NULL
            GROUP BY r.id, s.name LIMIT 1`,
      params: [String(p.id), session.user.companyId],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // Phase-92: posted returned base quantities per product for an
  // invoice (reversal remainder computation).
  registerRpc('purchases.getReturnedQuantities', {
    paramCount: 2,
    validate: (p) => { if (!UUID_RE.test(String(p.invoiceId || ''))) throw new Error('invoiceId must be a uuid'); },
    compose: (p, session) => ({
      sql: `SELECT prl.product_id, COALESCE(SUM(COALESCE(NULLIF(prl.base_quantity, 0), prl.quantity)), 0) AS qty
              FROM purchase_return_lines prl
              JOIN purchase_returns pr ON pr.id = prl.return_id
             WHERE pr.invoice_id = $1::uuid AND pr.company_id = $2::uuid AND pr.status = 'posted' AND pr.deleted_at IS NULL
             GROUP BY prl.product_id`,
      params: [String(p.invoiceId), session.user.companyId],
    }),
  });

  // Dashboard KPIs in ONE row (the fallback issues four parallel aggregates;
  // both paths must produce the same four numbers).
  registerRpc('purchases.getPurchasesKpis', {
    compose: (p, session) => ({
      sql: `SELECT
              (SELECT COUNT(*)::int FROM purchase_orders WHERE company_id = $1::uuid) AS total_orders,
              (SELECT COUNT(*)::int FROM purchase_orders WHERE company_id = $1::uuid AND status IN ('sent', 'partially_received')) AS pending_orders,
              (SELECT COALESCE(SUM(total_amount), 0) FROM purchase_invoices WHERE company_id = $1::uuid AND status != 'cancelled' AND deleted_at IS NULL) AS total_invoices_value,
              (SELECT COALESCE(SUM(total_amount - paid_amount), 0) FROM purchase_invoices WHERE company_id = $1::uuid AND status IN ('posted', 'partially_paid') AND deleted_at IS NULL) AS ap_outstanding`,
      params: [session.user.companyId],
    }),
    paramCount: 1,
  });

  // ── Purchases writes (Phase 0 slice B) ────────────────────────────────
  // Write gate stays the module table rule (purchases.create/edit/post), the
  // same set the raw renderer path enforced — this slice removes SQL from the
  // wire, it does not change who may write.
  //
  // Scope note: the typed channel performs the INSERT only. Document-number
  // generation (document_sequences) and the opening-balance journal entry stay
  // in the renderer so the money logic keeps exactly one implementation.

  registerRpc('purchases.createSupplier', {
    compose: (p, session) => ({
      sql: `INSERT INTO suppliers (company_id, code, name, phone, email, address, tax_number, balance, is_active, created_by, updated_by)
            VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid, $10::uuid) RETURNING id`,
      params: [
        session.user.companyId,
        String(p.code || ''),
        String(p.name || ''),
        p.phone ?? null,
        p.email ?? null,
        p.address ?? null,
        p.taxNumber ?? null,
        Number(p.balance) || 0,
        p.isActive !== false,
        session.user.id,
      ],
    }),
    paramCount: 10,
    validate: (p) => {
      if (!p.code) throw new Error('code required');
      if (!p.name) throw new Error('name required');
    },
  });

  registerRpc('purchases.updateSupplier', {
    compose: (p, session) => {
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.name !== undefined) { fields.push(`name = $${idx++}`); values.push(p.name); }
      if (p.code !== undefined) { fields.push(`code = $${idx++}`); values.push(p.code); }
      if (p.phone !== undefined) { fields.push(`phone = $${idx++}`); values.push(p.phone || null); }
      if (p.email !== undefined) { fields.push(`email = $${idx++}`); values.push(p.email || null); }
      if (p.address !== undefined) { fields.push(`address = $${idx++}`); values.push(p.address || null); }
      if (p.taxNumber !== undefined) { fields.push(`tax_number = $${idx++}`); values.push(p.taxNumber || null); }
      if (p.balance !== undefined) { fields.push(`balance = $${idx++}::numeric`); values.push(Number(p.balance) || 0); }
      if (p.isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(p.isActive === true || p.isActive === 'true'); }
      fields.push(`updated_by = $${idx++}::uuid`, 'updated_at = NOW()');
      values.push(session.user.id, String(p.id), session.user.companyId);
      return {
        sql: `UPDATE suppliers SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid`,
        params: values,
      };
    },
    paramCount: null,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // Soft delete: suppliers keep their documents, so deactivation (never a
  // destructive DELETE) is the only removal a tenant may perform.
  registerRpc('purchases.deleteSupplier', {
    compose: (p, session) => ({
      sql: `UPDATE suppliers SET is_active = false, updated_by = $1::uuid, updated_at = NOW()
            WHERE id = $2::uuid AND company_id = $3::uuid RETURNING id`,
      params: [session.user.id, String(p.id), session.user.companyId],
    }),
    paramCount: 3,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // purchases.createInvoice (AP mirror of sales.createInvoice: CTE header +
  // lines, session-derived company/audit ids, live-validated references).
  // Purchase lines carry no unit_cost snapshot column, so no products JOIN
  // is needed here.
  registerRpc('purchases.createInvoice', {
    compose: (p, session) => {
      const cid = session.user.companyId;
      const uid = session.user.id;
      const lr = Number(p.exchangeRate) > 0 ? Number(p.exchangeRate) : 1;
      const idemKey = p.idempotencyKey || null;
      const params = [cid, String(p.invoiceNumber || ''), String(p.supplierId), p.purchaseOrderId || null, p.date || null, p.dueDate || null, Number(p.subtotal) || 0, Number(p.discountAmount) || 0, Number(p.vatAmount) || 0, Number(p.totalAmount) || 0, Number(p.paidAmount) || 0, p.currencyCode || 'YER', lr, Number(p.baseCurrencyAmount) || Number(p.totalAmount) || 0, Number(p.baseCurrencyPaid) || 0, 'draft', p.paymentType || 'credit', p.cashBoxId || null, p.notes || null, uid, uid, p.reference || null, idemKey];
      // Phase-1 idempotency (0013): ON CONFLICT must repeat the partial-index
      // predicate (WHERE idempotency_key IS NOT NULL) to be inferable.
      let sql = `WITH inv AS (INSERT INTO purchase_invoices (company_id, invoice_number, supplier_id, purchase_order_id, date, due_date, subtotal, discount_amount, vat_amount, total_amount, paid_amount, currency_code, exchange_rate, base_currency_amount, base_currency_paid, status, payment_type, cash_box_id, notes, created_by, updated_by, reference, idempotency_key) VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::date, $6::date, $7::numeric, $8::numeric, $9::numeric, $10::numeric, $11::numeric, $12::varchar, $13::numeric, $14::numeric, $15::numeric, $16::varchar, $17, $18::uuid, $19, $20::uuid, $21::uuid, $22, $23::varchar) ON CONFLICT (company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id)`;
      if (Array.isArray(p.lines) && p.lines.length) {
        const lineValues = [];
        for (const line of p.lines) {
          const off = params.length;
          const lineRate = line.exchangeRate !== undefined && line.exchangeRate !== null ? Number(line.exchangeRate) : lr;
          const lineBaseTotal = line.baseCurrencyLineTotal !== undefined && line.baseCurrencyLineTotal !== null ? Number(line.baseCurrencyLineTotal) : (Number(line.lineTotal) || 0) * lineRate;
          const usnap = snapLineUnit(line);
          lineValues.push(`($${off + 1}::uuid, $${off + 2}::numeric, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::varchar, $${off + 6}::numeric, $${off + 7}::numeric, $${off + 8}::uuid, $${off + 9}::numeric, $${off + 10}::numeric, $${off + 11}::text)`);
          params.push(String(line.productId), Number(line.quantity) || 0, Number(line.unitPrice) || 0, Number(line.lineTotal) || 0, line.currencyCode || p.currencyCode || 'YER', lineRate, lineBaseTotal, usnap.unitId, usnap.unitFactor, usnap.baseQuantity, line.description ?? null);
        }
        sql += `,lines_ins AS (INSERT INTO purchase_invoice_lines (invoice_id, product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_id, unit_factor, base_quantity, description) SELECT inv.id, v.product_id, v.quantity, v.unit_price, v.line_total, v.currency_code, v.exchange_rate, v.base_currency_line_total, v.unit_id, v.unit_factor, v.base_quantity, v.description FROM inv JOIN (VALUES ${lineValues.join(', ')}) v(product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_id, unit_factor, base_quantity, description) ON true)`;
      }
      // Terminal SELECT last (sales parity): an idempotent retry that hit
      // ON CONFLICT DO NOTHING finds the existing row instead of no row.
      sql += `
        ,ins AS (SELECT id FROM inv)
        SELECT id FROM ins
        UNION ALL
        SELECT id FROM purchase_invoices WHERE idempotency_key = $23::varchar AND company_id = $1::uuid AND NOT EXISTS (SELECT 1 FROM ins)
        LIMIT 1`;
      return { sql, params };
    },
    paramCount: null,
    validate: async (p, session) => {
      if (!p.invoiceNumber) throw new Error('invoiceNumber required');
      if (!p.supplierId) throw new Error('supplierId required');
      if (p.status !== undefined && p.status !== 'draft') throw new Error('Purchase invoices must be created as drafts.');
      if (p.paidAmount !== undefined && p.totalAmount !== undefined && Number(p.paidAmount) > Number(p.totalAmount)) throw new Error('Paid amount cannot exceed total amount.');
      if (Number(p.paidAmount) > 0 && p.paymentType !== 'cash') throw new Error('Paid amount cannot be preset on a credit purchase — record it through a payment voucher after posting.');
      if (p.exchangeRate !== undefined && Number(p.exchangeRate) <= 0) throw new Error('Exchange rate must be positive.');
      await assertCompanyReferences('suppliers', [p.supplierId], session.user.companyId, 'Supplier not found in company');
      if (p.cashBoxId) await assertCompanyReferences('cash_boxes', [p.cashBoxId], session.user.companyId, 'Cash box not found in company');
      await assertCompanyReferences('products', (Array.isArray(p.lines) ? p.lines : []).map((line) => line.productId), session.user.companyId, 'Product not found in company');
    },
  });

  // purchases.updateInvoice (transaction: dynamic header SET + guarded line
  // rebuild — AP mirror of sales.updateInvoice, strict paid-amount rule).
  ipcMain.handle('db:rpc:purchases.updateInvoice', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'purchases.edit')) return { success: false, error: 'Permission denied' };
    const p = payload.data || {};
    if (!p.id) return { success: false, error: 'id required' };
    if (p.status !== undefined && p.status !== 'draft') return { success: false, error: 'Use the invoice posting method to change status' };
    if (p.exchangeRate !== undefined && (!Number.isFinite(Number(p.exchangeRate)) || Number(p.exchangeRate) <= 0)) return { success: false, error: 'Exchange rate must be positive' };
    if (p.paidAmount !== undefined && (!Number.isFinite(Number(p.paidAmount)) || Number(p.paidAmount) < 0)) return { success: false, error: 'Paid amount must be non-negative' };
    const cid = session.user.companyId;
    const uid = session.user.id;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // 0004 OCC (2026-12-12 audit — purchases had none): when the editor
      // supplies expectedVersion, the row lock + version predicate make a
      // stale save fail honestly instead of overwriting a rival's edit.
      const expectedVersion = p.expectedVersion !== undefined && p.expectedVersion !== null ? Number(p.expectedVersion) : null;
      const checkSql = `SELECT status, paid_amount, base_currency_paid, total_amount, created_by, doc_version FROM purchase_invoices WHERE id = $1::uuid AND company_id = $2::uuid AND deleted_at IS NULL${expectedVersion !== null ? ' AND doc_version = $3::int' : ''} FOR UPDATE`;
      const checkParams = expectedVersion !== null ? [String(p.id), cid, expectedVersion] : [String(p.id), cid];
      assertSqlAuthorized(session, checkSql, checkParams);
      const check = await execQuery(client, checkSql, checkParams);
      if (!check.rows?.length) {
        const exists = expectedVersion !== null
          ? await execQuery(client, 'SELECT 1 AS found FROM purchase_invoices WHERE id = $1::uuid AND company_id = $2::uuid', [String(p.id), cid])
          : { rows: [] };
        await client.query('ROLLBACK');
        if (exists.rows?.length) {
          return { success: false, error: 'Document was modified by another user — reload the form' };
        }
        return { success: false, error: 'Invoice not found' };
      }
      if (!canAccessOwnedRow(session, 'purchases', check.rows[0].created_by)) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Invoice not found' };
      }
      const status = String(check.rows[0].status || '');
      const currentPaid = Number(check.rows[0].paid_amount) || 0;
      const currentBasePaid = Number(check.rows[0].base_currency_paid) || 0;
      if (status !== 'draft') {
        await client.query('ROLLBACK');
        return { success: false, error: 'Only draft invoices can be updated' };
      }
      if (p.paidAmount !== undefined && Number(p.paidAmount) !== currentPaid) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Use the payment workflow to change paid amount' };
      }
      if (p.baseCurrencyPaid !== undefined && Number(p.baseCurrencyPaid) !== currentBasePaid) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Use the payment workflow to change base paid amount' };
      }
      if (p.supplierId !== undefined) {
        const supplierSql = `SELECT id FROM suppliers WHERE id = $1::uuid AND company_id = $2::uuid`;
        assertSqlAuthorized(session, supplierSql, [String(p.supplierId), cid]);
        const supplier = await execQuery(client, supplierSql, [String(p.supplierId), cid]);
        if (!supplier.rows?.length) {
          await client.query('ROLLBACK');
          return { success: false, error: 'Supplier not found in company' };
        }
      }
      const fields = [];
      const values = [];
      let idx = 1;
      if (p.supplierId !== undefined) { fields.push(`supplier_id = $${idx++}::uuid`); values.push(p.supplierId); }
      if (p.purchaseOrderId !== undefined) { fields.push(`purchase_order_id = $${idx++}::uuid`); values.push(p.purchaseOrderId || null); }
      if (p.date !== undefined) { fields.push(`date = $${idx++}::date`); values.push(p.date); }
      if (p.dueDate !== undefined) { fields.push(`due_date = $${idx++}::date`); values.push(p.dueDate); }
      if (p.subtotal !== undefined) { fields.push(`subtotal = $${idx++}::numeric`); values.push(p.subtotal); }
      if (p.discountAmount !== undefined) { fields.push(`discount_amount = $${idx++}::numeric`); values.push(p.discountAmount); }
      if (p.vatAmount !== undefined) { fields.push(`vat_amount = $${idx++}::numeric`); values.push(p.vatAmount); }
      if (p.totalAmount !== undefined) { fields.push(`total_amount = $${idx++}::numeric`); values.push(p.totalAmount); }
      if (p.currencyCode !== undefined) { fields.push(`currency_code = $${idx++}::varchar`); values.push(p.currencyCode); }
      if (p.exchangeRate !== undefined) { fields.push(`exchange_rate = $${idx++}::numeric`); values.push(p.exchangeRate); }
      if (p.baseCurrencyAmount !== undefined) { fields.push(`base_currency_amount = $${idx++}::numeric`); values.push(p.baseCurrencyAmount); }
      if (p.paymentType !== undefined) { fields.push(`payment_type = $${idx++}`); values.push(p.paymentType); }
      if (p.cashBoxId !== undefined) { fields.push(`cash_box_id = $${idx++}::uuid`); values.push(p.cashBoxId || null); }
      if (p.reference !== undefined) { fields.push(`reference = $${idx++}`); values.push(p.reference || null); }
      if (p.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(p.notes); }
      fields.push(`updated_by = $${idx++}::uuid`, `updated_at = NOW()`, `doc_version = COALESCE(doc_version, 1) + 1`);
      values.push(uid, String(p.id), cid);
      const updateSql = `UPDATE purchase_invoices SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid AND status = 'draft' AND deleted_at IS NULL`;
      assertSqlAuthorized(session, updateSql, values, { allowFinancialUpdate: true });
      await execQuery(client, updateSql, values);
      if (p.lines !== undefined) {
        if (!Array.isArray(p.lines) || p.lines.length === 0) {
          await client.query('ROLLBACK');
          return { success: false, error: 'At least one line is required.' };
        }
        const deleteSql = `DELETE FROM purchase_invoice_lines WHERE invoice_id = $1::uuid AND $2::uuid = (SELECT company_id FROM purchase_invoices WHERE id = $1)`;
        assertSqlAuthorized(session, deleteSql, [String(p.id), cid]);
        await execQuery(client, deleteSql, [String(p.id), cid]);
        const lr = Number(p.exchangeRate) > 0 ? Number(p.exchangeRate) : 1;
        const lineValues = [];
        const lineParams = [];
        for (const line of p.lines) {
          const off = lineParams.length;
          const lineRate = line.exchangeRate !== undefined && line.exchangeRate !== null ? Number(line.exchangeRate) : lr;
          const lineBaseTotal = line.baseCurrencyLineTotal !== undefined && line.baseCurrencyLineTotal !== null ? Number(line.baseCurrencyLineTotal) : (Number(line.lineTotal) || 0) * lineRate;
          const usnap = snapLineUnit(line);
          lineValues.push(`($${off + 1}::uuid, $${off + 2}::uuid, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::numeric, $${off + 6}::varchar, $${off + 7}::numeric, $${off + 8}::numeric, $${off + 9}::uuid, $${off + 10}::numeric, $${off + 11}::numeric, $${off + 12}::text)`);
          lineParams.push(String(p.id), String(line.productId), Number(line.quantity) || 0, Number(line.unitPrice) || 0, Number(line.lineTotal) || 0, line.currencyCode || p.currencyCode || 'YER', lineRate, lineBaseTotal, usnap.unitId, usnap.unitFactor, usnap.baseQuantity, line.description ?? null);
        }
        lineParams.push(cid);
        const insertSql = `INSERT INTO purchase_invoice_lines (invoice_id, product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_id, unit_factor, base_quantity, description) SELECT v.* FROM (VALUES ${lineValues.join(', ')}) v(invoice_id, product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_id, unit_factor, base_quantity, description) JOIN products p ON p.id = v.product_id AND p.company_id = $${lineParams.length}::uuid`;
        assertSqlAuthorized(session, insertSql, lineParams, { readOnlyTables: ['products'] });
        const inserted = await execQuery(client, insertSql, lineParams);
        if (Number(inserted.rowCount) !== p.lines.length) throw new Error('Product not found in company');
      }
      await client.query('COMMIT');
      return { success: true };
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (rbErr) { void rbErr; }
      return { success: false, error: e.message || String(e) };
    } finally {
      client.release();
    }
  });

  // purchases.updateOrder — header + line replacement in ONE transaction
  // (mirror of purchases.updateInvoice). The previous registerRpc version
  // updated only header columns, so edited order lines were silently dropped.
  ipcMain.handle('db:rpc:purchases.updateOrder', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'purchases.edit')) return { success: false, error: 'Permission denied' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const f = p.fields && typeof p.fields === 'object' ? p.fields : {};
    if (!UUID_RE.test(String(p.id || ''))) return { success: false, error: 'id must be a uuid' };
    if (f.supplierId !== undefined && f.supplierId !== null && !UUID_RE.test(String(f.supplierId))) return { success: false, error: 'supplierId must be a uuid' };
    if (f.cashBoxId !== undefined && f.cashBoxId !== null && !UUID_RE.test(String(f.cashBoxId))) return { success: false, error: 'cashBoxId must be a uuid' };
    if (f.totalAmount !== undefined && !Number.isFinite(Number(f.totalAmount))) return { success: false, error: 'totalAmount must be a finite number' };
    if (f.status !== undefined && !PURCHASE_ORDER_STATUSES.includes(String(f.status))) return { success: false, error: 'invalid purchase order status' };
    if (p.updatedBy !== undefined && p.updatedBy !== null && !UUID_RE.test(String(p.updatedBy))) return { success: false, error: 'updatedBy must be a uuid' };
    if (p.expectedVersion !== undefined && p.expectedVersion !== null && !Number.isInteger(Number(p.expectedVersion))) return { success: false, error: 'expectedVersion must be an integer' };
    const lines = p.lines;
    if (lines !== undefined) {
      if (!Array.isArray(lines) || lines.length === 0) return { success: false, error: 'At least one line is required.' };
      if (lines.length > 10000) return { success: false, error: 'lines out of range' };
      for (const l of lines) {
        if (!UUID_RE.test(String(l?.productId || ''))) return { success: false, error: 'line productId must be a uuid' };
        if (!Number.isFinite(Number(l.quantity)) || !Number.isFinite(Number(l.unitPrice)) || !Number.isFinite(Number(l.lineTotal))) return { success: false, error: 'line amounts must be finite numbers' };
        if (l.unitId !== undefined && l.unitId !== null && !UUID_RE.test(String(l.unitId))) return { success: false, error: 'line unitId must be a uuid' };
      }
    }
    const cid = session.user.companyId;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const expectedVersion = p.expectedVersion !== undefined && p.expectedVersion !== null ? Number(p.expectedVersion) : null;
      const checkSql = `SELECT status, created_by, doc_version FROM purchase_orders WHERE id = $1::uuid AND company_id = $2::uuid${expectedVersion !== null ? ' AND doc_version = $3::int' : ''} FOR UPDATE`;
      const checkParams = expectedVersion !== null ? [String(p.id), cid, expectedVersion] : [String(p.id), cid];
      assertSqlAuthorized(session, checkSql, checkParams);
      const check = await execQuery(client, checkSql, checkParams);
      if (!check.rows?.length) {
        const exists = await execQuery(client, 'SELECT 1 AS found FROM purchase_orders WHERE id = $1::uuid AND company_id = $2::uuid', [String(p.id), cid]);
        await client.query('ROLLBACK');
        if (exists.rows?.length) return { success: false, error: 'Document was modified by another user — reload the form' };
        return { success: false, error: 'Order not found' };
      }
      if (!canAccessOwnedRow(session, 'purchases', check.rows[0].created_by)) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Order not found' };
      }
      // Status guards: 'invoiced' is set exclusively by the conversion claim
      // (resetting it here would let the same order be converted twice);
      // content edits require a draft; invoiced/received/cancelled orders are
      // locked against any free-form update. Status-only transitions
      // (draft→sent, draft/sent/partially_received→cancelled) remain allowed.
      const currentStatus = String(check.rows[0].status || 'draft');
      const touchesContent = lines !== undefined || f.supplierId !== undefined || f.date !== undefined
        || f.expectedDate !== undefined || f.totalAmount !== undefined || f.paymentType !== undefined
        || f.cashBoxId !== undefined || f.reference !== undefined || f.notes !== undefined;
      if (f.status === 'invoiced' || (touchesContent && currentStatus !== 'draft')
        || ['invoiced', 'received', 'cancelled'].includes(currentStatus)) {
        await client.query('ROLLBACK');
        return { success: false, error: `Purchase order in status '${currentStatus}' cannot be modified this way` };
      }
      if (f.supplierId !== undefined && f.supplierId !== null) {
        const supplierSql = `SELECT id FROM suppliers WHERE id = $1::uuid AND company_id = $2::uuid`;
        assertSqlAuthorized(session, supplierSql, [String(f.supplierId), cid]);
        const supplier = await execQuery(client, supplierSql, [String(f.supplierId), cid]);
        if (!supplier.rows?.length) {
          await client.query('ROLLBACK');
          return { success: false, error: 'Supplier not found in company' };
        }
      }
      const fields = [];
      const values = [];
      let idx = 1;
      if (f.supplierId !== undefined) { fields.push(`supplier_id = $${idx++}::uuid`); values.push(f.supplierId); }
      if (f.date !== undefined) { fields.push(`date = $${idx++}::date`); values.push(f.date); }
      if (f.expectedDate !== undefined) { fields.push(`expected_date = $${idx++}::date`); values.push(f.expectedDate); }
      if (f.totalAmount !== undefined) { fields.push(`total_amount = $${idx++}::numeric`); values.push(f.totalAmount); }
      if (f.status !== undefined) { fields.push(`status = $${idx++}::varchar`); values.push(f.status); }
      if (f.paymentType !== undefined) { fields.push(`payment_type = $${idx++}`); values.push(f.paymentType); }
      if (f.cashBoxId !== undefined) { fields.push(`cash_box_id = $${idx++}::uuid`); values.push(f.cashBoxId || null); }
      if (f.reference !== undefined) { fields.push(`reference = $${idx++}`); values.push(f.reference || null); }
      if (f.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(f.notes); }
      fields.push(`updated_by = $${idx++}::uuid`, `updated_at = NOW()`, `doc_version = COALESCE(doc_version, 1) + 1`);
      values.push(session.user.id, String(p.id), cid);
      const updateSql = `UPDATE purchase_orders SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid`;
      assertSqlAuthorized(session, updateSql, values, { allowFinancialUpdate: true });
      await execQuery(client, updateSql, values);
      if (lines !== undefined) {
        const deleteSql = `DELETE FROM purchase_order_lines WHERE order_id = $1::uuid AND $2::uuid = (SELECT company_id FROM purchase_orders WHERE id = $1)`;
        assertSqlAuthorized(session, deleteSql, [String(p.id), cid]);
        await execQuery(client, deleteSql, [String(p.id), cid]);
        const lineValues = [];
        const lineParams = [];
        for (const line of lines) {
          const off = lineParams.length;
          const usnap = snapLineUnit(line);
          lineValues.push(`($${off + 1}::uuid, $${off + 2}::uuid, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::numeric, $${off + 6}::uuid, $${off + 7}::numeric, $${off + 8}::numeric, $${off + 9}::text)`);
          lineParams.push(String(p.id), String(line.productId), Number(line.quantity) || 0, Number(line.unitPrice) || 0, Number(line.lineTotal) || 0, usnap.unitId, usnap.unitFactor, usnap.baseQuantity, line.description ?? null);
        }
        lineParams.push(cid);
        const insertSql = `INSERT INTO purchase_order_lines (order_id, product_id, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity, description) SELECT v.* FROM (VALUES ${lineValues.join(', ')}) v(order_id, product_id, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity, description) JOIN products p ON p.id = v.product_id AND p.company_id = $${lineParams.length}::uuid`;
        assertSqlAuthorized(session, insertSql, lineParams, { readOnlyTables: ['products'] });
        const inserted = await execQuery(client, insertSql, lineParams);
        if (Number(inserted.rowCount) !== lines.length) throw new Error('Product not found in company');
      }
      await client.query('COMMIT');
      return { success: true, rows: [{ id: String(p.id) }], rowCount: 1 };
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (rbErr) { void rbErr; }
      return { success: false, error: e.message || String(e) };
    } finally {
      client.release();
    }
  });

  // purchases.updateReturn — header + line replacement in ONE transaction.
  // Posted returns are never editable (stock + JE + supplier balance stand);
  // drafts only, posting goes through postReturn.
  ipcMain.handle('db:rpc:purchases.updateReturn', async (event, payload = {}) => {
    const session = getSession(event.sender.id, payload.sessionToken);
    if (!session) return { success: false, error: 'Authentication required' };
    if (!hasPermission(session, 'purchases.edit')) return { success: false, error: 'Permission denied' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const f = p.fields && typeof p.fields === 'object' ? p.fields : {};
    if (!UUID_RE.test(String(p.id || ''))) return { success: false, error: 'id must be a uuid' };
    for (const k of ['supplierId', 'invoiceId', 'cashBoxId']) {
      if (f[k] !== undefined && f[k] !== null && !UUID_RE.test(String(f[k]))) return { success: false, error: `${k} must be a uuid` };
    }
    if (f.status !== undefined && f.status !== 'draft') return { success: false, error: 'Use the return posting method to change status' };
    for (const k of ['subtotal', 'vatAmount', 'totalAmount']) {
      if (f[k] !== undefined && !Number.isFinite(Number(f[k]))) return { success: false, error: `${k} must be a finite number` };
    }
    if (p.updatedBy !== undefined && p.updatedBy !== null && !UUID_RE.test(String(p.updatedBy))) return { success: false, error: 'updatedBy must be a uuid' };
    if (p.expectedVersion !== undefined && p.expectedVersion !== null && !Number.isInteger(Number(p.expectedVersion))) return { success: false, error: 'expectedVersion must be an integer' };
    const lines = p.lines;
    if (lines !== undefined) {
      if (!Array.isArray(lines) || lines.length === 0) return { success: false, error: 'At least one line is required.' };
      if (lines.length > 10000) return { success: false, error: 'lines out of range' };
      for (const l of lines) {
        if (!UUID_RE.test(String(l?.productId || ''))) return { success: false, error: 'line productId must be a uuid' };
        if (!Number.isFinite(Number(l.quantity)) || !Number.isFinite(Number(l.unitPrice)) || !Number.isFinite(Number(l.lineTotal))) return { success: false, error: 'line amounts must be finite numbers' };
        if (l.unitId !== undefined && l.unitId !== null && !UUID_RE.test(String(l.unitId))) return { success: false, error: 'line unitId must be a uuid' };
      }
    }
    const cid = session.user.companyId;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const expectedVersion = p.expectedVersion !== undefined && p.expectedVersion !== null ? Number(p.expectedVersion) : null;
      const checkSql = `SELECT status, created_by, doc_version FROM purchase_returns WHERE id = $1::uuid AND company_id = $2::uuid AND deleted_at IS NULL${expectedVersion !== null ? ' AND doc_version = $3::int' : ''} FOR UPDATE`;
      const checkParams = expectedVersion !== null ? [String(p.id), cid, expectedVersion] : [String(p.id), cid];
      assertSqlAuthorized(session, checkSql, checkParams);
      const check = await execQuery(client, checkSql, checkParams);
      if (!check.rows?.length) {
        const exists = await execQuery(client, 'SELECT 1 AS found FROM purchase_returns WHERE id = $1::uuid AND company_id = $2::uuid', [String(p.id), cid]);
        await client.query('ROLLBACK');
        if (exists.rows?.length) return { success: false, error: 'Document was modified by another user — reload the form' };
        return { success: false, error: 'Return not found' };
      }
      if (!canAccessOwnedRow(session, 'purchases', check.rows[0].created_by)) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Return not found' };
      }
      // Draft-only for EVERY field: a posted return's JE/stock/balance stand,
      // so even "non-money" edits (supplier, invoice link, date, payment
      // type) must not rewrite history. Posting goes through postReturn.
      if (String(check.rows[0].status) !== 'draft') {
        await client.query('ROLLBACK');
        return { success: false, error: 'Cannot modify a posted return.' };
      }
      if (f.supplierId !== undefined && f.supplierId !== null) {
        const supplierSql = `SELECT id FROM suppliers WHERE id = $1::uuid AND company_id = $2::uuid`;
        assertSqlAuthorized(session, supplierSql, [String(f.supplierId), cid]);
        const supplier = await execQuery(client, supplierSql, [String(f.supplierId), cid]);
        if (!supplier.rows?.length) {
          await client.query('ROLLBACK');
          return { success: false, error: 'Supplier not found in company' };
        }
      }
      const fields = [];
      const values = [];
      let idx = 1;
      if (f.supplierId !== undefined) { fields.push(`supplier_id = $${idx++}::uuid`); values.push(f.supplierId); }
      if (f.invoiceId !== undefined) { fields.push(`invoice_id = $${idx++}::uuid`); values.push(f.invoiceId || null); }
      if (f.date !== undefined) { fields.push(`date = $${idx++}::date`); values.push(f.date); }
      if (f.subtotal !== undefined) { fields.push(`subtotal = $${idx++}::numeric`); values.push(f.subtotal); }
      if (f.vatAmount !== undefined) { fields.push(`vat_amount = $${idx++}::numeric`); values.push(f.vatAmount); }
      if (f.totalAmount !== undefined) { fields.push(`total_amount = $${idx++}::numeric`); values.push(f.totalAmount); }
      if (f.status !== undefined) { fields.push(`status = $${idx++}`); values.push(f.status); }
      if (f.paymentType !== undefined) { fields.push(`payment_type = $${idx++}`); values.push(f.paymentType); }
      if (f.cashBoxId !== undefined) { fields.push(`cash_box_id = $${idx++}::uuid`); values.push(f.cashBoxId || null); }
      if (f.reference !== undefined) { fields.push(`reference = $${idx++}`); values.push(f.reference || null); }
      if (f.notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(f.notes); }
      if (f.reason !== undefined) { fields.push(`reason = $${idx++}`); values.push(f.reason); }
      fields.push(`updated_by = $${idx++}::uuid`, `updated_at = NOW()`, `doc_version = COALESCE(doc_version, 1) + 1`);
      values.push(session.user.id, String(p.id), cid);
      const updateSql = `UPDATE purchase_returns SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid AND status = 'draft'`;
      assertSqlAuthorized(session, updateSql, values, { allowFinancialUpdate: true });
      await execQuery(client, updateSql, values);
      if (lines !== undefined) {
        const deleteSql = `DELETE FROM purchase_return_lines WHERE return_id = $1::uuid AND $2::uuid = (SELECT company_id FROM purchase_returns WHERE id = $1)`;
        assertSqlAuthorized(session, deleteSql, [String(p.id), cid]);
        await execQuery(client, deleteSql, [String(p.id), cid]);
        const lineValues = [];
        const lineParams = [];
        for (const line of lines) {
          const off = lineParams.length;
          const usnap = snapLineUnit(line);
          lineValues.push(`($${off + 1}::uuid, $${off + 2}::uuid, $${off + 3}::text, $${off + 4}::numeric, $${off + 5}::numeric, $${off + 6}::numeric, $${off + 7}::uuid, $${off + 8}::numeric, $${off + 9}::numeric)`);
          lineParams.push(String(p.id), String(line.productId), line.description ?? null, Number(line.quantity) || 0, Number(line.unitPrice) || 0, Number(line.lineTotal) || 0, usnap.unitId, usnap.unitFactor, usnap.baseQuantity);
        }
        lineParams.push(cid);
        const insertSql = `INSERT INTO purchase_return_lines (return_id, product_id, description, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity) SELECT v.* FROM (VALUES ${lineValues.join(', ')}) v(return_id, product_id, description, quantity, unit_price, line_total, unit_id, unit_factor, base_quantity) JOIN products p ON p.id = v.product_id AND p.company_id = $${lineParams.length}::uuid`;
        assertSqlAuthorized(session, insertSql, lineParams, { readOnlyTables: ['products'] });
        const inserted = await execQuery(client, insertSql, lineParams);
        if (Number(inserted.rowCount) !== lines.length) throw new Error('Product not found in company');
      }
      await client.query('COMMIT');
      return { success: true, rows: [{ id: String(p.id) }], rowCount: 1 };
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (rbErr) { void rbErr; }
      return { success: false, error: e.message || String(e) };
    } finally {
      client.release();
    }
  });

  // purchases.deleteInvoice (guarded CTE: draft + unpaid only — AP mirror of
  // sales.deleteInvoice; soft delete 0018).
  registerRpc('purchases.deleteInvoice', {
    permission: 'purchases.delete',
    compose: (p, session) => {
      const ownerId = isOwnOnly(session, 'purchases') ? session.user.id : null;
      return {
        sql: `WITH check_row AS (SELECT status, paid_amount, created_by, deleted_at FROM purchase_invoices WHERE id = $1::uuid AND company_id = $2::uuid AND ($3::uuid IS NULL OR created_by = $3::uuid)), del AS (UPDATE purchase_invoices SET deleted_at = NOW(), deleted_by = $5::uuid, deleted_reason = $4, updated_by = $5::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft' AND paid_amount = 0 AND deleted_at IS NULL AND ($3::uuid IS NULL OR created_by = $3::uuid) RETURNING id) SELECT (SELECT status::text FROM check_row), (SELECT paid_amount::numeric FROM check_row), (SELECT deleted_at::text FROM check_row) AS deleted_at, (SELECT id::text AS id FROM del)`,
        params: [String(p.id), session.user.companyId, ownerId, String(p.reason).trim(), session.user.id],
      };
    },
    paramCount: 5,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
      if (!p.reason || String(p.reason).trim().length < 3) throw new Error('Deletion reason is required');
    },
  });

  // ── POS (نقاط البيع) ─────────────────────────────────────────────────
  // Cashiers interact with shifts/payments/products through these typed
  // handlers; checkout itself stays renderer-composed (journal machinery)
  // and ships through the guarded db:internal-transaction channel with the
  // pos.create/pos.post write rights added to the sales_invoices rule above.

  // pos.getProducts — grid + barcode search, with live stock totals
  registerRpc('pos.getProducts', {
    compose: (p, session) => {
      const search = typeof p.search === 'string' ? p.search.trim() : '';
      const limit = Math.max(1, Math.min(500, Number(p.limit) || 200));
      if (search) {
        return {
          sql: `SELECT p.id, p.code, p.name_ar, p.name_en, p.barcode, p.sku, p.unit, p.sale_price,
                       p.product_type_id, pt.name_ar AS product_type_name,
                       COALESCE(s.total_qty, 0) AS stock_qty,
                       COALESCE(pcat.category_ids, '[]'::json) AS category_ids
                  FROM products p
                  LEFT JOIN product_types pt ON pt.id = p.product_type_id
                  LEFT JOIN (SELECT product_id, SUM(quantity) AS total_qty FROM stock WHERE company_id = $1 GROUP BY product_id) s ON s.product_id = p.id
                  LEFT JOIN LATERAL (SELECT json_agg(pc.category_id) AS category_ids FROM product_product_categories pc WHERE pc.product_id = p.id) pcat ON true
                 WHERE p.company_id = $1 AND p.is_active = true AND p.sale_price IS NOT NULL
                   AND (p.name_ar ILIKE $2 OR p.name_en ILIKE $2 OR p.barcode ILIKE $2 OR p.sku ILIKE $2 OR p.code ILIKE $2)
                 ORDER BY p.name_ar LIMIT $3`,
          params: [session.user.companyId, `%${search}%`, limit],
        };
      }
      return {
        sql: `SELECT p.id, p.code, p.name_ar, p.name_en, p.barcode, p.sku, p.unit, p.sale_price,
                     p.product_type_id, pt.name_ar AS product_type_name,
                     COALESCE(s.total_qty, 0) AS stock_qty,
                     COALESCE(pcat.category_ids, '[]'::json) AS category_ids
                FROM products p
                LEFT JOIN product_types pt ON pt.id = p.product_type_id
                LEFT JOIN (SELECT product_id, SUM(quantity) AS total_qty FROM stock WHERE company_id = $1 GROUP BY product_id) s ON s.product_id = p.id
                LEFT JOIN LATERAL (SELECT json_agg(pc.category_id) AS category_ids FROM product_product_categories pc WHERE pc.product_id = p.id) pcat ON true
               WHERE p.company_id = $1 AND p.is_active = true AND p.sale_price IS NOT NULL
               ORDER BY p.name_ar LIMIT $2`,
        params: [session.user.companyId, limit],
      };
    },
    paramCount: null,
    validate: (p) => {
      if (p.search !== undefined && typeof p.search !== 'string') throw new Error('search must be a string');
    },
  });

  // pos.getActiveShift — the cashier's currently open shift
  registerRpc('pos.getActiveShift', {
    compose: (p, session) => ({
      sql: `SELECT ps.*, cb.name AS cash_box_name, u.full_name AS cashier_name
              FROM pos_shifts ps
              LEFT JOIN cash_boxes cb ON cb.id = ps.cash_box_id
              LEFT JOIN users u ON u.id = ps.user_id
             WHERE ps.company_id = $1 AND ps.user_id = $2::uuid AND ps.status = 'open'
             ORDER BY ps.opened_at DESC LIMIT 1`,
      params: [session.user.companyId, session.user.id],
    }),
    paramCount: 2,
  });

  // pos.openShift — one open shift per cashier (partial unique index backstop)
  registerRpc('pos.openShift', {
    permission: 'pos.create',
    compose: (p, session) => ({
      sql: `INSERT INTO pos_shifts (company_id, cash_box_id, user_id, opening_amount, status, opened_at, created_by)
            SELECT $1::uuid, $2::uuid, $3::uuid, $4::numeric, 'open', NOW(), $3::uuid
             WHERE NOT EXISTS (SELECT 1 FROM pos_shifts WHERE company_id = $1::uuid AND user_id = $3::uuid AND status = 'open')
            RETURNING id`,
      params: [session.user.companyId, String(p.cashBoxId), session.user.id, Number(p.openingAmount) || 0],
    }),
    paramCount: 4,
    validate: (p) => {
      if (!p.cashBoxId) throw new Error('cashBoxId required');
      if (p.openingAmount !== undefined && (!Number.isFinite(Number(p.openingAmount)) || Number(p.openingAmount) < 0)) {
        throw new Error('openingAmount must be >= 0');
      }
    },
    mapResult: (rows) => {
      if (!rows || rows.length === 0) {
        return [{ error: 'You already have an open shift' }];
      }
      return rows;
    },
  });

  // pos.closeShift — computes expected = opening + cash payments, stores both
  registerRpc('pos.closeShift', {
    permission: 'pos.post',
    compose: (p, session) => ({
      sql: `WITH sums AS (
              SELECT ps.opening_amount,
                     COALESCE((SELECT SUM(pp.amount) FROM pos_payments pp WHERE pp.shift_id = $1::uuid AND pp.company_id = $2::uuid AND pp.method = 'cash'), 0) AS cash_total
                FROM pos_shifts ps WHERE ps.id = $1::uuid AND ps.company_id = $2::uuid AND ps.status = 'open'
            )
            UPDATE pos_shifts ps
               SET closing_amount = $3::numeric,
                   expected_amount = (SELECT opening_amount + cash_total FROM sums),
                   difference = $3::numeric - (SELECT opening_amount + cash_total FROM sums),
                   status = 'closed', closed_at = NOW(),
                   notes = COALESCE($4, ps.notes),
                   updated_by = $5::uuid, updated_at = NOW()
              WHERE ps.id = $1::uuid AND ps.company_id = $2::uuid AND ps.status = 'open'
                AND (SELECT opening_amount FROM sums) IS NOT NULL
            RETURNING id, expected_amount, difference`,
      params: [String(p.id), session.user.companyId, Number(p.countedAmount) || 0, p.notes || null, session.user.id],
    }),
    paramCount: 5,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
      if (p.countedAmount === undefined || !Number.isFinite(Number(p.countedAmount)) || Number(p.countedAmount) < 0) {
        throw new Error('countedAmount required (>= 0)');
      }
    },
  });

  // pos.getShiftsPaginated — shift history with box/cashier names
  registerRpc('pos.getShiftsPaginated', {
    compose: (p, session) => {
      const page = Math.max(1, Number(p.page) || 1);
      const pageSize = Math.max(1, Math.min(100, Number(p.pageSize) || 25));
      const offset = (page - 1) * pageSize;
      return {
        sql: `SELECT c.total_count, (pg.id IS NOT NULL) AS has_row, pg.*
                FROM (SELECT COUNT(*)::int AS total_count
                        FROM pos_shifts ps
                LEFT JOIN cash_boxes cb ON cb.id = ps.cash_box_id
                LEFT JOIN users u ON u.id = ps.user_id
                       WHERE ps.company_id = $1::uuid) c
                LEFT JOIN LATERAL (
                  SELECT * FROM (
                    SELECT ps.*, cb.name AS cash_box_name, u.full_name AS cashier_name, (SELECT COUNT(*)::int FROM pos_payments pp WHERE pp.shift_id = ps.id) AS payments_count
                      FROM pos_shifts ps LEFT JOIN cash_boxes cb ON cb.id = ps.cash_box_id LEFT JOIN users u ON u.id = ps.user_id
                     WHERE ps.company_id = $1::uuid
                    ORDER BY ps.opened_at DESC
                    LIMIT $2 OFFSET $3
                  ) _p
                ) pg ON true`,
        params: [session.user.companyId, pageSize, offset],
      };
    },
    paramCount: 3,
  });

  // pos.getShiftSummary — Z-report aggregates from invoices + payments
  registerRpc('pos.getShiftSummary', {
    compose: (p, session) => ({
      sql: `SELECT ps.opening_amount,
                   COALESCE(inv.invoices_count, 0) AS invoices_count,
                   COALESCE(inv.gross_total, 0) AS gross_total,
                   COALESCE(inv.discount_amount, 0) AS discount_amount,
                   COALESCE(inv.vat_amount, 0) AS vat_amount,
                   COALESCE(inv.net_total, 0) AS net_total,
                   COALESCE(pay.cash_total, 0) AS cash_total,
                   COALESCE(pay.credit_total, 0) AS credit_total,
                   (ps.opening_amount + COALESCE(pay.cash_total, 0)) AS expected_amount
              FROM pos_shifts ps
              LEFT JOIN (
                SELECT si.shift_id, COUNT(*) AS invoices_count, SUM(si.subtotal + si.vat_amount) AS gross_total,
                       SUM(si.discount_amount) AS discount_amount, SUM(si.vat_amount) AS vat_amount, SUM(si.total_amount) AS net_total
                  FROM sales_invoices si
                 WHERE si.company_id = $1::uuid AND si.shift_id = $2::uuid AND si.is_pos = true AND si.status <> 'cancelled' AND si.deleted_at IS NULL AND i.deleted_at IS NULL
                 GROUP BY si.shift_id
              ) inv ON inv.shift_id = ps.id
              LEFT JOIN (
                SELECT pp.shift_id,
                       SUM(CASE WHEN pp.method = 'cash' THEN pp.amount ELSE 0 END) AS cash_total,
                       SUM(CASE WHEN pp.method = 'credit' THEN pp.amount ELSE 0 END) AS credit_total
                  FROM pos_payments pp
                 WHERE pp.company_id = $1::uuid AND pp.shift_id = $2::uuid
                 GROUP BY pp.shift_id
              ) pay ON pay.shift_id = ps.id
             WHERE ps.company_id = $1::uuid AND ps.id = $2::uuid`,
      params: [session.user.companyId, String(p.id)],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // pos.getShiftInvoices — receipt list of a shift (Z-report detail/reprint)
  registerRpc('pos.getShiftInvoices', {
    compose: (p, session) => ({
      sql: `SELECT si.id, si.invoice_number, si.total_amount, si.paid_amount, si.created_at, u.full_name AS cashier_name
              FROM sales_invoices si
              LEFT JOIN users u ON u.id = si.created_by
             WHERE si.company_id = $1::uuid AND si.shift_id = $2::uuid AND si.is_pos = true AND si.status <> 'cancelled' AND si.deleted_at IS NULL AND i.deleted_at IS NULL
             ORDER BY si.created_at DESC`,
      params: [session.user.companyId, String(p.id)],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

  // pos.getReceipt — full receipt (lines + payments) for reprint
  registerRpc('pos.getReceipt', {
    compose: (p, session) => ({
      sql: `SELECT si.*, c.name AS customer_name,
                   (SELECT COALESCE(json_agg(json_build_object('name_ar', pl.name_ar, 'quantity', l.quantity, 'unit_price', l.unit_price, 'line_total', l.line_total, 'unit', pl.unit) ORDER BY l.id), '[]'::json)
                      FROM sales_invoice_lines l LEFT JOIN products pl ON pl.id = l.product_id
                     WHERE l.invoice_id = si.id) AS lines,
                   (SELECT COALESCE(json_agg(json_build_object('method', pp.method, 'amount', pp.amount) ORDER BY pp.id), '[]'::json)
                      FROM pos_payments pp WHERE pp.invoice_id = si.id) AS payments
              FROM sales_invoices si
              LEFT JOIN customers c ON c.id = si.customer_id
             WHERE si.company_id = $1::uuid AND si.id = $2::uuid AND si.is_pos = true`,
      params: [session.user.companyId, String(p.id)],
    }),
    paramCount: 2,
    validate: (p) => {
      if (!p.id) throw new Error('id required');
    },
  });

console.log('[DB] PostgreSQL IPC handlers registered.');
}

export function registerAuthHandlers() {
  ipcMain.handle('auth:login', async (event, { username, password } = {}) => {
    try {
      if (typeof username !== 'string' || typeof password !== 'string' || username.length > 100 || password.length > 1024) {
        return { success: false, error: 'Invalid credentials' };
      }
      // Brute-force protection: 5 attempts/window, then a 5-minute lockout —
      // enforced per sender AND per username.
      const denied = loginAttemptDenied(event, username);
      if (denied) {
        const minutes = Math.ceil(denied.retryAfterMs / 60000);
        writeSecurityAudit({ action: 'auth:login-rate-limited', user: username, ip: 'ipc' });
        return { success: false, error: `محاولات كثيرة — حاول مجددا بعد ${minutes} دقيقة` };
      }
      // usernames are unique per company only — collect every matching account
      // and accept the first active one whose password verifies (LIMIT 1 used
      // to pick an arbitrary tenant on collisions).
      const result = await pool.query(
        `SELECT id, company_id, username, email, full_name, phone, photo_url, role, branch_id, is_active, password_hash
           FROM users WHERE username = $1`,
        [username.trim()]
      );
      const row = result.rows.find((r) => r.is_active && verifyPasswordNode(password, r.password_hash));
      if (!row) {
        return { success: false, error: 'اسم المستخدم أو كلمة المرور غير صحيحة' };
      }
      const permissions = parseRolePermissions((await pool.query('SELECT permissions FROM roles WHERE name = $1 AND company_id = $2', [row.role, row.company_id])).rows[0]?.permissions);
      const user = mapUserRow(row);
      await pool.query('UPDATE users SET last_login_at = NOW() WHERE id = $1 AND company_id = $2', [row.id, row.company_id]);
      const sessionToken = await createSession(event.sender.id, user, permissions, {
        user_agent: event.request?.headers?.['user-agent'] || null,
        ip_address: event.request?.headers?.['x-forwarded-for'] || null,
      });
      clearLoginAttempts(`u:${username.trim().toLowerCase()}`, `wc:${event.sender.id}`);
      const session = getSession(event.sender.id, sessionToken);
      return { success: true, sessionToken, ...sessionPublicData(session) };
    } catch (err) {
      console.error('[Auth] Login failed:', err.message);
      return { success: false, error: 'حدث خطأ أثناء تسجيل الدخول' };
    }
  });

  ipcMain.handle('auth:get-session', (event, { sessionToken } = {}) => {
    const session = getSession(event.sender.id, sessionToken);
    return session ? { success: true, ...sessionPublicData(session) } : { success: false };
  });

  ipcMain.handle('auth:logout', async (event, { sessionToken } = {}) => {
    const session = getSession(event.sender.id, sessionToken);
    if (session) await deleteSession(session);
    return { success: true };
  });

  ipcMain.handle('auth:list-sessions', async (event, { sessionToken } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session) return { success: false };
      const res = await pool.query(
        'SELECT s.token, u.username, u.full_name, u.role, u.is_active, u.id AS user_id, ' +
        '       s.created_at, s.expires_at, s.last_activity_at, s.user_agent, s.ip_address, s.revoked_at ' +
        'FROM sessions s JOIN users u ON u.id = s.user_id ' +
        'WHERE s.company_id = $1::uuid AND s.revoked_at IS NULL ' +
        'ORDER BY s.created_at DESC, s.last_activity_at DESC',
        [session.user.companyId],
      );
      const now = Date.now();
      return {
        success: true,
        sessions: res.rows.map((r) => ({
          token: r.token,
          userId: r.user_id,
          username: r.username,
          fullName: r.full_name || r.username,
          role: r.role,
          isActive: r.is_active,
          createdAt: r.created_at ? new Date(r.created_at).getTime() : null,
          expiresAt: r.expires_at ? new Date(r.expires_at).getTime() : null,
          lastActivityAt: r.last_activity_at ? new Date(r.last_activity_at).getTime() : null,
          userAgent: r.user_agent,
          ipAddress: r.ip_address,
          isExpired: r.expires_at ? new Date(r.expires_at).getTime() < now : false,
          isCurrent: r.token === sessionToken,
        })),
      };
    } catch (err) {
      console.warn('[Auth] auth:list-sessions DB read failed:', err?.message);
      return { success: false };
    }
  });

  ipcMain.handle('auth:switch-user', async (event, { sessionToken, userId, password } = {}) => {
    try {
      const current = getSession(event.sender.id, sessionToken);
      if (!current) return { success: false, error: 'Login required' };
      if (typeof userId !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(userId)) {
        return { success: false, error: 'Invalid userId' };
      }
      // Verify target user belongs to the SAME company (multi-user внутри компании)
      const targetRes = await pool.query(
        'SELECT id, company_id, username, full_name, email, phone, role, is_active FROM users WHERE id = $1::uuid',
        [userId],
      );
      const target = targetRes.rows[0];
      if (!target) return { success: false, error: 'User not found' };
      if (target.company_id !== current.user.companyId) return { success: false, error: 'User not found or different company' };
      if (target.id === current.user.id) return { success: false, error: 'Already this user' };
      if (!target.is_active) return { success: false, error: 'User is inactive' };

      // Password confirm (не для admin/super_admin — могут смотреть контексты)
      const isAdmin = current.user.role === 'admin' || current.user.role === 'super_admin';
      const switchVia = isAdmin ? 'admin-bypass' : 'password';
      if (!isAdmin) {
        if (typeof password !== 'string' || password.length === 0) {
          return { success: false, error: 'Password required to switch users' };
        }
        const pwRes = await pool.query('SELECT password_hash FROM users WHERE id = $1::uuid', [userId]);
        if (!pwRes.rows[0] || !verifyPasswordNode(password, pwRes.rows[0].password_hash)) {
          return { success: false, error: 'Wrong password' };
        }
      }

      // Build target user + permissions (same helpers as login)
      const targetRow = await pool.query(
        'SELECT id, company_id, username, email, full_name, phone, role, branch_id, is_active FROM users WHERE id = $1::uuid',
        [userId],
      );
      const targetUser = mapUserRow(targetRow.rows[0]);
      const targetPermissions = parseRolePermissions(
        (await pool.query('SELECT permissions FROM roles WHERE name = $1 AND company_id = $2', [targetUser.role, targetUser.companyId])).rows[0]?.permissions
      );

      // Create new session for target user. Old session stays valid (same window) —
      // sessions don't compete; the preload stores the new token as primary.
      const newToken = await createSession(event.sender.id, targetUser, targetPermissions, {
        user_agent: event.request?.headers?.['user-agent'] || null,
        ip_address: event.request?.headers?.['x-forwarded-for'] || null,
      });
      // Impersonation is security-relevant even when legitimate: always audit.
      writeSecurityAudit({
        action: 'auth:switch-user',
        user: current.user.username,
        target: targetUser.username,
        via: switchVia,
        ip: 'ipc',
      });
      return { success: true, sessionToken: newToken, ...sessionPublicData({ user: targetUser, permissions: targetPermissions }) };
    } catch (err) {
      console.warn('[Auth] switch-user failed:', err?.message);
      return { success: false, error: 'Switch user failed' };
    }
  });

  ipcMain.handle('auth:refresh-session', async (event, { sessionToken } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session) return { success: false };
      // Re-fetch permissions + is_active from DB (roles can change elsewhere)
      const res = await pool.query(
        'SELECT u.id, u.company_id, u.username, u.full_name, u.role, u.is_active, u.photo_url, u.email, u.phone, u.branch_id, s.permissions ' +
        'FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1 AND s.revoked_at IS NULL',
        [sessionToken],
      );
      if (res.rows[0]) {
        // Deactivated accounts lose live sessions immediately, even if the
        // deactivation path somehow missed this token.
        if (!res.rows[0].is_active) {
          await deleteSession(session).catch(() => undefined);
          return { success: false };
        }
        session.user = mapUserRow(res.rows[0]);
        // Permissions come from the CURRENT role row (login snapshot in
        // s.permissions goes stale when an admin edits the role; affected
        // users are revoked on role update, this covers every other path).
        const roleRes = await pool.query(
          'SELECT permissions FROM roles WHERE name = $1 AND company_id = $2',
          [res.rows[0].role, res.rows[0].company_id],
        );
        session.permissions = roleRes.rows[0]
          ? parseRolePermissions(roleRes.rows[0].permissions)
          : parseRolePermissions(res.rows[0].permissions);
      }
      // Persist refreshed snapshot into the DB row (de-sync drift over time).
      pool.query(
        'UPDATE sessions SET expires_at = NOW() + INTERVAL \'30 minutes\', last_activity_at = NOW(), ' +
        'permissions = $2::jsonb ' +
        'WHERE token = $1::uuid AND revoked_at IS NULL',
        [sessionToken, session ? session.permissions : []],
      ).catch((e) => console.warn('[Auth] refresh-session DB sync failed:', e?.message));
      return session ? { success: true, ...sessionPublicData(session) } : { success: false };
    } catch (err) {
      console.warn('[Auth] refresh-session failed:', err?.message);
      return { success: false };
    }
  });

  ipcMain.handle('auth:revoke-session', async (event, { sessionToken, targetToken } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session) return { success: false };
      if (!targetToken || targetToken === sessionToken) return { success: false };
      const res = await pool.query(
        'UPDATE sessions SET revoked_at = NOW() WHERE token = $1::uuid AND company_id = $2::uuid AND revoked_at IS NULL RETURNING id',
        [targetToken, session.user.companyId],
      );
      sessions.delete(targetToken);
      return { success: true, revoked: res.rows.length > 0 };
    } catch (err) {
      console.warn('[Auth] revoke-session failed:', err?.message);
      return { success: false };
    }
  });

  ipcMain.handle('auth:list-users', async (event, { sessionToken } = {}) => {
    try {
      const session = await getSession(event.sender.id, sessionToken);
      if (!session || !hasPermission(session, 'settings.view')) {
        // Multi-user: company members can always see the company's users
        // (the switcher is a UI for the user's own window, not admin tools).
        if (session && session.user.role !== 'admin' && session.user.role !== 'super_admin') {
          const result = await pool.query(
            `SELECT id, company_id, username, email, full_name, phone, photo_url, role, branch_id, is_active, last_login_at, created_at, updated_at
               FROM users WHERE company_id = $1 ORDER BY username`,
            [session.user.companyId]
          );
          return { success: true, data: result.rows };
        }
        return { success: false, error: 'Permission denied' };
      }
      const result = await pool.query(
        `SELECT id, company_id, username, email, full_name, phone, photo_url, role, branch_id, is_active, last_login_at, created_at, updated_at
           FROM users WHERE company_id = $1 ORDER BY username`,
        [session.user.companyId]
      );
      return { success: true, data: result.rows };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // getUserById had no main-process counterpart, so authApi.getUserById was the
  // one auth method still reaching the desktop with raw SQL over the legacy
  // channel. Company comes from the session, never from the payload: passing a
  // companyId here would let a caller read a user row from another tenant.
  ipcMain.handle('auth:get-user-by-id', async (event, { sessionToken, id } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session || !hasPermission(session, 'settings.view')) return { success: false, error: 'Permission denied' };
      if (typeof id !== 'string' || !UUID_RE.test(id)) return { success: false, error: 'Invalid id' };
      const result = await pool.query(
        `SELECT id, company_id, username, email, full_name, phone, photo_url, role, branch_id, is_active, last_login_at, created_at, updated_at
           FROM users WHERE id = $1::uuid AND company_id = $2::uuid`,
        [id, session.user.companyId]
      );
      if (result.rows.length === 0) return { success: false, error: 'User not found' };
      return { success: true, data: result.rows[0] };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('auth:create-user', async (event, { sessionToken, data } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      // settings.users is the dedicated grant (what the UI asks for);
      // settings.edit remains accepted (general settings administration).
      if (!session || !hasAnyPermission(session, ['settings.users', 'settings.edit'])) return { success: false, error: 'Permission denied' };
      if (!canManageRole(session, data?.role)) {
        return { success: false, error: 'Only super_admin can create admin accounts' };
      }
      const username = typeof data?.username === 'string' ? data.username.trim() : '';
      const email = typeof data?.email === 'string' && data.email.trim() ? data.email.trim() : null;
      const phone = typeof data?.phone === 'string' && data.phone.trim() ? data.phone.trim() : null;
      if (!username || !/^[\p{L}\p{N}_.-]{3,100}$/u.test(username) || !validateNewPassword(data.password)) {
        return { success: false, error: 'Invalid user data or password' };
      }
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return { success: false, error: 'Invalid email format' };
      }
      if (data.branchId) {
        const ok = await assertBranchBelongsToCompany(data.branchId, session.user.companyId);
        if (!ok) return { success: false, error: 'Branch does not belong to this company' };
      }
      const result = await pool.query(
        `INSERT INTO users (company_id, username, email, full_name, phone, role, branch_id, is_active, password_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::uuid, $8, $9, NOW()) RETURNING id`,
        [session.user.companyId, username, email, data.fullName?.trim() || username, phone,
          data.role || 'viewer', data.branchId || null, data.isActive !== false, hashPasswordNode(data.password)]
      );
      return { success: true, id: result.rows[0].id };
    } catch (err) {
      return { success: false, error: err.code === '23505' ? 'Username already exists' : err.message };
    }
  });

  ipcMain.handle('auth:update-user', async (event, { sessionToken, id, data } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session || !hasAnyPermission(session, ['settings.users', 'settings.edit'])) return { success: false, error: 'Permission denied' };
      if (id === session.user.id && data?.isActive === false) return { success: false, error: 'Cannot deactivate current user' };
      if (data?.username !== undefined) {
        const u = String(data.username).trim();
        if (!u || !/^[\p{L}\p{N}_.-]{3,100}$/u.test(u)) return { success: false, error: 'Invalid username' };
        data.username = u;
      }
      if (data?.email !== undefined && data.email) {
        const e = String(data.email).trim();
        if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return { success: false, error: 'Invalid email format' };
        data.email = e || null;
      }
      if (data?.branchId) {
        const ok = await assertBranchBelongsToCompany(data.branchId, session.user.companyId);
        if (!ok) return { success: false, error: 'Branch does not belong to this company' };
      }
      // Last admin protection: don't allow deactivating or demoting the last active admin
      if (data?.isActive === false || (data?.role && !isAdminRole(data.role))) {
        const targetRoleRes = await pool.query('SELECT role, is_active FROM users WHERE id = $1::uuid AND company_id = $2', [id, session.user.companyId]);
        if (targetRoleRes.rows.length && isAdminRole(targetRoleRes.rows[0].role) && targetRoleRes.rows[0].is_active) {
          const willDemote = data.role !== undefined && !isAdminRole(data.role);
          const willDeactivate = data.isActive === false;
          if (willDemote || willDeactivate) {
            const hasOtherAdmin = await ensureAtLeastOneAdmin(session.user.companyId, id);
            if (!hasOtherAdmin) return { success: false, error: 'Cannot deactivate or demote the last admin' };
          }
        }
      }
      // Role changes: never allow granting a privileged role unless the caller
      // is super_admin; never allow demoting/removing the privileged role of an
      // existing admin unless the caller is super_admin.
      if (data?.role !== undefined && !canManageRole(session, data.role)) {
        return { success: false, error: 'Only super_admin can grant the admin role' };
      }
      if (data?.role !== undefined) {
        const target = await pool.query('SELECT role FROM users WHERE id = $1::uuid AND company_id = $2', [id, session.user.companyId]);
        if (target.rows.length === 0) return { success: false, error: 'User not found' };
        if (!canManageRole(session, target.rows[0].role)) {
          return { success: false, error: 'Only super_admin can modify admin accounts' };
        }
      }
      const fields = [];
      const values = [];
      let idx = 1;
      if (data?.username !== undefined) { fields.push(`username = $${idx++}`); values.push(data.username); }
      if (data?.email !== undefined) { fields.push(`email = $${idx++}`); values.push(data.email || null); }
      if (data?.fullName !== undefined) { fields.push(`full_name = $${idx++}`); values.push(data.fullName?.trim() || null); }
      if (data?.phone !== undefined) { fields.push(`phone = $${idx++}`); values.push(data.phone?.trim() || null); }
      if (data?.role !== undefined) { fields.push(`role = $${idx++}`); values.push(data.role); }
      if (data?.branchId !== undefined) { fields.push(`branch_id = $${idx++}::uuid`); values.push(data.branchId || null); }
      if (data?.isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(data.isActive !== false); }
      if (data?.photoUrl !== undefined) { fields.push(`photo_url = $${idx++}`); values.push(data.photoUrl || null); }
      if (fields.length === 0) return { success: false, error: 'No fields to update' };
      fields.push(`updated_at = NOW()`);
      values.push(id, session.user.companyId);
      const result = await pool.query(
        `UPDATE users SET ${fields.join(', ')} WHERE id = $${idx++}::uuid AND company_id = $${idx} RETURNING id`,
        values
      );
      if (result.rows.length) {
        // Deactivating a user must cut off their live sessions immediately.
        if (data?.isActive === false || data?.role !== undefined) await revokeUserSessions(id);
        return { success: true };
      }
      return { success: false, error: 'User not found' };
    } catch (err) {
      return { success: false, error: err.code === '23505' ? 'Username already exists' : err.message };
    }
  });

  ipcMain.handle('auth:reset-password', async (event, { sessionToken, id, password } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session || !hasAnyPermission(session, ['settings.users', 'settings.edit'])) return { success: false, error: 'Permission denied' };
      if (!validateNewPassword(password)) return { success: false, error: 'Password does not meet policy' };
      // Admins may not reset the password of a privileged account (incl. their
      // own takeover protection) unless they are super_admin.
      const target = await pool.query('SELECT role FROM users WHERE id = $1::uuid AND company_id = $2', [id, session.user.companyId]);
      if (target.rows.length === 0) return { success: false, error: 'User not found' };
      if (!canManageRole(session, target.rows[0].role)) {
        return { success: false, error: 'Only super_admin can reset admin passwords' };
      }
      const result = await pool.query(
        'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3 RETURNING id',
        [hashPasswordNode(password), id, session.user.companyId]
      );
      if (result.rows.length) {
        // A password reset must immediately cut off all sessions of that user.
        await revokeUserSessions(id);
        return { success: true };
      }
      return { success: false, error: 'User not found' };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Self-service profile update — the signed-in user edits ONLY their own
  // row (full name, phone, photo). No settings.edit required: identity comes
  // from the session, never from the payload.
  ipcMain.handle('auth:update-profile', async (event, { sessionToken, data } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session) return { success: false, error: 'Permission denied' };
      const fullName = typeof data?.fullName === 'string' ? data.fullName.trim().slice(0, 255) : null;
      const phone = typeof data?.phone === 'string' ? data.phone.trim().slice(0, 50) : null;
      const photoUrl = typeof data?.photoUrl === 'string' && data.photoUrl.length <= 3000000 ? data.photoUrl : null;
      const result = await pool.query(
        `UPDATE users SET full_name = $1, phone = $2, photo_url = $3, updated_at = NOW()
          WHERE id = $4::uuid AND company_id = $5
          RETURNING id, username, email, full_name, phone, photo_url, role, branch_id, is_active`,
        [fullName, phone, photoUrl, session.user.id, session.user.companyId]
      );
      if (!result.rows.length) return { success: false, error: 'User not found' };
      const row = result.rows[0];
      return {
        success: true,
        user: {
          ...session.user,
          fullName: row.full_name || undefined,
          phone: row.phone || undefined,
          photoUrl: row.photo_url || undefined,
        },
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Self-service password change — verifies the CURRENT password first, then
  // applies the policy-checked new one. Other sessions are revoked; the
  // current session stays alive so the user is not logged out mid-flow.
  ipcMain.handle('auth:change-password', async (event, { sessionToken, currentPassword, newPassword } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session) return { success: false, error: 'Permission denied' };
      if (!validateNewPassword(newPassword)) return { success: false, error: 'Password does not meet policy' };
      const found = await pool.query(
        'SELECT password_hash FROM users WHERE id = $1::uuid AND company_id = $2',
        [session.user.id, session.user.companyId]
      );
      if (!found.rows.length) return { success: false, error: 'User not found' };
      if (!verifyPasswordNode(currentPassword, found.rows[0].password_hash)) {
        return { success: false, error: 'Current password is incorrect' };
      }
      await pool.query(
        'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2::uuid AND company_id = $3',
        [hashPasswordNode(newPassword), session.user.id, session.user.companyId]
      );
      for (const [token, candidate] of sessions) {
        if (candidate.user.id === session.user.id && token !== sessionToken) sessions.delete(token);
      }
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // ── Company backup / restore ──────────────────────────────────────────
  // Mirrors src/core/backup/backupTables.ts DELETE_ORDER (same tables, same
  // order). A parity test keeps the two copies in sync — update both.
  // Reads need settings.view; the destructive restore needs settings.edit.
  const BACKUP_PLAN = [
    { table: 'product_product_categories', scope: { type: 'children', parent: 'products', fk: 'product_id' } },
    { table: 'warehouse_transfer_lines', scope: { type: 'children', parent: 'warehouse_transfers', fk: 'transfer_id' } },
    { table: 'quotation_lines', scope: { type: 'children', parent: 'quotations', fk: 'quotation_id' } },
    { table: 'sales_invoice_lines', scope: { type: 'children', parent: 'sales_invoices', fk: 'invoice_id' } },
    { table: 'sales_return_lines', scope: { type: 'children', parent: 'sales_returns', fk: 'return_id' } },
    { table: 'purchase_invoice_lines', scope: { type: 'children', parent: 'purchase_invoices', fk: 'invoice_id' } },
    { table: 'purchase_order_lines', scope: { type: 'children', parent: 'purchase_orders', fk: 'order_id' } },
    { table: 'purchase_return_lines', scope: { type: 'children', parent: 'purchase_returns', fk: 'return_id' } },
    { table: 'bom_lines', scope: { type: 'children', parent: 'boms', fk: 'bom_id' } },
    { table: 'work_order_consumptions', scope: { type: 'children', parent: 'work_orders', fk: 'work_order_id' } },
    { table: 'payroll_lines', scope: { type: 'children', parent: 'payroll_runs', fk: 'payroll_run_id' } },
    { table: 'stock_adjustment_lines', scope: { type: 'children', parent: 'stock_adjustments', fk: 'adjustment_id' } },
    { table: 'product_units', scope: { type: 'company' } },
    { table: 'pos_payments', scope: { type: 'company' } },
    { table: 'pos_shifts', scope: { type: 'company' } },
    { table: 'sales_returns', scope: { type: 'company' } },
    { table: 'sales_invoices', scope: { type: 'company' } },
    { table: 'quotations', scope: { type: 'company' } },
    { table: 'purchase_returns', scope: { type: 'company' } },
    { table: 'purchase_invoices', scope: { type: 'company' } },
    { table: 'purchase_orders', scope: { type: 'company' } },
    { table: 'receipt_vouchers', scope: { type: 'company' } },
    { table: 'payment_vouchers', scope: { type: 'company' } },
    { table: 'journal_entries', scope: { type: 'company' } },
    { table: 'transactions', scope: { type: 'company' } },
    { table: 'accounting_periods', scope: { type: 'company' } },
    { table: 'fixed_assets', scope: { type: 'company' } },
    { table: 'stock_movements', scope: { type: 'company' } },
    { table: 'inventory_layers', scope: { type: 'company' } },
    { table: 'stock_adjustments', scope: { type: 'company' } },
    { table: 'warehouse_transfers', scope: { type: 'company' } },
    { table: 'attendance', scope: { type: 'company' } },
    { table: 'leaves', scope: { type: 'company' } },
    { table: 'end_of_service', scope: { type: 'company' } },
    { table: 'payroll_runs', scope: { type: 'company' } },
    { table: 'tasks', scope: { type: 'company' } },
    { table: 'activities', scope: { type: 'company' } },
    { table: 'leads', scope: { type: 'company' } },
    { table: 'opportunities', scope: { type: 'company' } },
    { table: 'ai_chat_messages', scope: { type: 'company' } },
    { table: 'ai_chat_sessions', scope: { type: 'company' } },
    { table: 'ai_job_items', scope: { type: 'company' } },
    { table: 'ai_job_item_deps', scope: { type: 'company' } },
    { table: 'ai_job_batches', scope: { type: 'company' } },
    { table: 'ai_usage_log', scope: { type: 'company' } },
    { table: 'audit_logs', scope: { type: 'company' } },
    { table: 'stock', scope: { type: 'company' } },
    { table: 'customers', scope: { type: 'company' } },
    { table: 'suppliers', scope: { type: 'company' } },
    { table: 'work_orders', scope: { type: 'company' } },
    { table: 'boms', scope: { type: 'company' } },
    { table: 'products', scope: { type: 'company' } },
    { table: 'product_categories', scope: { type: 'company' } },
    { table: 'product_types', scope: { type: 'company' } },
    { table: 'employees', scope: { type: 'company' } },
    { table: 'departments', scope: { type: 'company' } },
    { table: 'payroll_components', scope: { type: 'company' } },
    { table: 'warehouses', scope: { type: 'company' } },
    { table: 'branches', scope: { type: 'company' } },
    { table: 'cash_boxes', scope: { type: 'company' } },
    { table: 'cost_centers', scope: { type: 'company' } },
    // default_accounts.account_id → accounts is NO ACTION: must go first.
    { table: 'default_accounts', scope: { type: 'company' } },
    { table: 'accounts', scope: { type: 'company' } },
    { table: 'currencies', scope: { type: 'company' } },
    { table: 'units', scope: { type: 'company' } },
    { table: 'vat_settings', scope: { type: 'company' } },
    { table: 'document_sequences', scope: { type: 'company' } },
    // Multi-user sessions (drizzle/0003_sessions.sql) — deleted before users.
    { table: 'sessions', scope: { type: 'company' } },
    { table: 'saved_analytics_queries', scope: { type: 'company' } },
    { table: 'users', scope: { type: 'company' } },
    { table: 'roles', scope: { type: 'company' } },
    { table: 'settings', scope: { type: 'company' } },
    { table: 'tax_periods', scope: { type: 'company' } },
    { table: 'companies', scope: { type: 'single', idColumn: 'id' } },
  ];

  // Explicit FK-safe INSERT order (mirrors INSERT_ORDER in
  // src/core/backup/backupTables.ts — SET NULL relations still enforce
  // existence on insert, so this is NOT the reverse of BACKUP_PLAN).
  const BACKUP_INSERT_ORDER = [
    'companies', 'currencies', 'units', 'branches', 'roles', 'users', 'sessions', 'saved_analytics_queries',
    'departments', 'accounts', 'cash_boxes', 'cost_centers', 'vat_settings',
    'default_accounts', 'document_sequences', 'settings', 'tax_periods', 'payroll_components',
    'product_types', 'product_categories', 'warehouses', 'products', 'product_units', 'boms',
    'employees', 'work_orders', 'customers', 'suppliers', 'leads',
    'opportunities', 'tasks', 'activities', 'pos_shifts', 'quotations', 'sales_invoices', 'pos_payments',
    'sales_returns', 'purchase_orders', 'purchase_invoices', 'purchase_returns',
    'receipt_vouchers', 'payment_vouchers', 'transactions', 'journal_entries',
    'accounting_periods', 'fixed_assets',
    'stock', 'stock_movements', 'inventory_layers', 'stock_adjustments', 'warehouse_transfers',
    'attendance', 'leaves', 'payroll_runs', 'end_of_service', 'ai_chat_sessions',
    'ai_chat_messages', 'ai_job_batches', 'ai_job_item_deps', 'ai_job_items', 'ai_usage_log', 'audit_logs', 'product_product_categories',
    'warehouse_transfer_lines', 'quotation_lines', 'sales_invoice_lines',
    'sales_return_lines', 'purchase_invoice_lines', 'purchase_order_lines',
    'purchase_return_lines', 'bom_lines', 'work_order_consumptions', 'payroll_lines', 'stock_adjustment_lines',
  ];

  const SAFE_IDENT = /^[a-z][a-z0-9_]{0,63}$/;
  const SENSITIVE_BACKUP_COLUMNS = Object.freeze({ users: Object.freeze(['password_hash']) });

  function stripSensitiveBackupFields(table, rows) {
    if (!Array.isArray(rows)) return [];
    const sensitive = SENSITIVE_BACKUP_COLUMNS[table] || [];
    if (sensitive.length === 0) return rows;
    return rows.map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
      const copy = { ...row };
      for (const column of sensitive) delete copy[column];
      return copy;
    });
  }

  function assertNoSensitiveBackupFields(table, row) {
    const sensitive = SENSITIVE_BACKUP_COLUMNS[table] || [];
    if (!row || typeof row !== 'object' || Array.isArray(row)) return;
    for (const column of sensitive) {
      if (Object.prototype.hasOwnProperty.call(row, column)) {
        throw new Error(`Sensitive backup field is not allowed: ${table}.${column}`);
      }
    }
  }

  function backupChecksum(tables) {
    return createHash('sha256').update(JSON.stringify(tables)).digest('hex');
  }

  function validateBackupManifest(manifest, tables, companyId, opts = {}) {
    if (manifest === undefined || manifest === null) return 'Backup manifest is missing; legacy restore accepted.';
    if (typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid backup manifest');
    if (manifest.version !== 1) throw new Error('Unsupported backup manifest version');
    // Cross-company restore (user acknowledged the warning): the manifest's
    // company id intentionally differs — integrity checks stay, identity check goes.
    if (!opts.allowCrossCompany && !sameId(manifest.companyId, companyId)) throw new Error('Cross-company backup manifest rejected');
    if (typeof manifest.checksum !== 'string' || manifest.checksum !== backupChecksum(tables)) {
      throw new Error('Backup checksum mismatch');
    }
    if (manifest.counts && typeof manifest.counts === 'object') {
      for (const [table, count] of Object.entries(manifest.counts)) {
        if (!BACKUP_PLAN.some((entry) => entry.table === table)) throw new Error(`Unknown table in backup manifest: ${table}`);
        const actual = Array.isArray(tables[table]) ? tables[table].length : 0;
        if (Number(count) !== actual) throw new Error(`Backup row count mismatch: ${table}`);
      }
    }
    return null;
  }
  function sameId(left, right) {
    return String(left || '').toLowerCase() === String(right || '').toLowerCase();
  }

  // Columns that reference users (mirrors USER_REF_COLUMNS in
  // src/core/backup/backupTables.ts — parity test keeps them in sync).
  // Users are never restored, so any reference to a user missing from the
  // target database must be resolved before insert or the FK kills the whole
  // restore (e.g. currencies_created_by_users_fk).
  const RESTORE_USER_REF_COLUMNS = {
    sessions: ['user_id'],
    saved_analytics_queries: ['owner_user_id'],
    accounts: ['created_by', 'updated_by'],
    activities: ['assigned_to', 'created_by', 'updated_by'],
    ai_chat_sessions: ['user_id'],
    ai_job_batches: ['user_id'],
    ai_usage_log: ['user_id'],
    attendance: ['created_by', 'updated_by'],
    audit_logs: ['user_id'],
    boms: ['created_by', 'updated_by'],
    branches: ['created_by', 'updated_by'],
    cash_boxes: ['created_by', 'updated_by'],
    companies: ['created_by', 'updated_by'],
    currencies: ['created_by', 'updated_by'],
    customers: ['created_by', 'updated_by'],
    departments: ['created_by', 'updated_by'],
    document_sequences: ['updated_by'],
    employees: ['created_by', 'updated_by'],
    end_of_service: ['created_by', 'updated_by'],
    fixed_assets: ['created_by', 'updated_by'],
    journal_entries: ['created_by', 'updated_by'],
    leads: ['assigned_to', 'created_by', 'updated_by'],
    leaves: ['approved_by', 'created_by', 'updated_by'],
    opportunities: ['assigned_to', 'created_by', 'updated_by'],
    payment_vouchers: ['created_by', 'updated_by'],
    payroll_components: ['created_by', 'updated_by'],
    payroll_runs: ['created_by', 'updated_by'],
    pos_payments: ['created_by', 'updated_by'],
    pos_shifts: ['user_id', 'created_by', 'updated_by'],
    product_types: ['created_by', 'updated_by'],
    products: ['created_by', 'updated_by'],
    purchase_invoices: ['created_by', 'updated_by'],
    purchase_orders: ['created_by', 'updated_by'],
    purchase_returns: ['created_by', 'updated_by'],
    quotations: ['created_by', 'updated_by'],
    receipt_vouchers: ['created_by', 'updated_by'],
    sales_invoices: ['created_by', 'updated_by'],
    sales_returns: ['created_by', 'updated_by'],
    stock_adjustments: ['approved_by', 'created_by', 'updated_by'],
    stock_movements: ['created_by', 'updated_by'],
    suppliers: ['created_by', 'updated_by'],
    tasks: ['assigned_to', 'created_by', 'updated_by'],
    transactions: ['created_by', 'updated_by'],
    warehouse_transfers: ['created_by', 'updated_by'],
    warehouses: ['created_by', 'updated_by'],
    work_orders: ['created_by', 'updated_by'],
  };
  const RESTORE_SKIP_TABLES = ['users'];
  const RESTORE_UPSERT_TABLES = ['companies'];

  async function validateBackupRows(tables, companyId, client, opts = {}) {
    const planByTable = new Map(BACKUP_PLAN.map((entry) => [entry.table, entry]));
    for (const [table, rows] of Object.entries(tables)) {
      if (RESTORE_SKIP_TABLES.includes(table)) continue; // users are never restored
      const entry = planByTable.get(table);
      if (!entry) continue;
      if (!Array.isArray(rows)) throw new Error(`Invalid backup rows: ${table}`);
      const parentRows = entry.scope.type === 'children' && Array.isArray(tables[entry.scope.parent])
        ? tables[entry.scope.parent]
        : null;
      const parentIds = new Set();
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`Invalid backup row: ${table}`);
        assertNoSensitiveBackupFields(table, row);
        if (!opts.allowCrossCompany) {
          if (entry.scope.type === 'company' && !sameId(row.company_id, companyId)) {
            throw new Error(`Cross-company row rejected: ${table}`);
          }
          if (entry.scope.type === 'single' && !sameId(row[entry.scope.idColumn], companyId)) {
            throw new Error(`Cross-company row rejected: ${table}`);
          }
        }
        if (entry.scope.type === 'children') {
          const parentId = row[entry.scope.fk];
          if (!parentId) throw new Error(`Missing parent reference: ${table}`);
          parentIds.add(String(parentId));
          if (!opts.allowCrossCompany && row.company_id !== undefined && !sameId(row.company_id, companyId)) {
            throw new Error(`Cross-company row rejected: ${table}`);
          }
          if (parentRows?.some((parent) => parent && sameId(parent.id, parentId))) continue;
          // Cross-company rows live in the backup payload only — the DB
          // fallback (scoped to the TARGET company) can never see them, so
          // remap mode requires the parent inside the payload itself.
          if (opts.allowCrossCompany) {
            throw new Error(`Parent row missing from backup payload: ${table} → ${entry.scope.parent}`);
          }
          if (!SAFE_IDENT.test(entry.scope.parent)) throw new Error('Unsafe parent reference');
          const ids = [...parentIds];
          const result = await client.query(
            `SELECT id FROM ${entry.scope.parent} WHERE company_id = $1::uuid AND id = ANY($2::uuid[])`,
            [companyId, ids],
          );
          if ((result.rows || []).length !== ids.length) throw new Error(`Cross-company parent reference: ${table}`);
        }
      }
    }
  }

  function backupSelectSql(entry) {
    const { table, scope } = entry;
    if (!SAFE_IDENT.test(table)) throw new Error(`Unsafe table: ${table}`);
    if (scope.type === 'company') return `SELECT * FROM ${table} WHERE company_id = $1`;
    if (scope.type === 'single') {
      if (!SAFE_IDENT.test(scope.idColumn)) throw new Error('Unsafe id column');
      return `SELECT * FROM ${table} WHERE ${scope.idColumn} = $1`;
    }
    if (!SAFE_IDENT.test(scope.parent) || !SAFE_IDENT.test(scope.fk)) throw new Error('Unsafe parent reference');
    return `SELECT c.* FROM ${table} c JOIN ${scope.parent} p ON p.id = c.${scope.fk} WHERE p.company_id = $1`;
  }

  ipcMain.handle('db:backup-company', async (event, { sessionToken } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session || !hasPermission(session, 'settings.view')) return { success: false, error: 'Permission denied' };
      const tables = {};
      const warnings = [];
      for (const entry of BACKUP_PLAN) {
        try {
          const result = await pool.query(backupSelectSql(entry), [session.user.companyId]);
          const scopedRows = Array.isArray(result.rows)
            ? result.rows.filter((row) => entry.scope.type !== 'company' || sameId(row.company_id, session.user.companyId))
            : [];
          tables[entry.table] = stripSensitiveBackupFields(entry.table, scopedRows);
        } catch (err) {
          warnings.push(`${entry.table}: ${err.message}`);
        }
      }
      const manifest = {
        version: 1,
        companyId: session.user.companyId,
        generatedAt: new Date().toISOString(),
        counts: Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, Array.isArray(rows) ? rows.length : 0])),
        checksum: backupChecksum(tables),
      };
      return { success: true, tables, manifest, warnings };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('db:restore-company', async (event, { sessionToken, tables, manifest, remapCompanyId } = {}) => {
    let client;
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session || !hasPermission(session, 'settings.edit')) return { success: false, error: 'Permission denied' };
      if (!tables || typeof tables !== 'object' || Array.isArray(tables)) return { success: false, error: 'Invalid backup payload' };
      const companyId = session.user.companyId;
      // Cross-company restore: the target is ALWAYS the session tenant — the
      // renderer can only remap into the company it is logged into. A remap
      // id that disagrees with the session fails closed (restoring source
      // company_ids un-remapped would produce invisible, orphaned data).
      const remap = remapCompanyId
        ? sameId(remapCompanyId, companyId)
          ? companyId
          : null
        : null;
      if (remapCompanyId && !remap) return { success: false, error: 'Invalid remap target' };
      const remapOpts = { allowCrossCompany: !!remap };
      const warnings = [];
      const manifestWarning = validateBackupManifest(manifest, tables, companyId, remapOpts);
      if (manifestWarning) warnings.push(manifestWarning);
      // Safety valve: a payload with no planned table at all (garbage/foreign
      // file) must not wipe the database.
      const plannedTables = BACKUP_PLAN.filter((entry) => Array.isArray(tables[entry.table]));
      if (plannedTables.length === 0) {
        return { success: false, error: 'Backup payload contains no restorable tables' };
      }
      // Bring the local schema current BEFORE the destructive restore. A
      // database created on an older build would reject newer columns with
      // 42703 ("database is old — column missing"); the migration runner is
      // idempotent and cheap when already current.
      try {
        const { runDrizzleMigrations } = await import('./migrationRunner.js');
        await runDrizzleMigrations(activeDbConfig ? { ...activeDbConfig } : undefined);
      } catch (err) {
        return { success: false, error: `Schema setup failed: ${err.message}` };
      }
      client = await pool.connect();
      // Snapshot live columns so columns present in a NEWER backup but absent
      // from this database are skipped (with a warning) instead of failing the
      // whole restore on UNDEFINED_COLUMN.
      let targetColumns = null;
      try {
        const colRes = await client.query(
          `SELECT table_name, column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
          [BACKUP_PLAN.map((e) => e.table)],
        );
        targetColumns = new Map();
        for (const r of colRes.rows || []) {
          if (!targetColumns.has(r.table_name)) targetColumns.set(r.table_name, new Set());
          targetColumns.get(r.table_name).add(r.column_name);
        }
      } catch {
        // Introspection is best-effort — fall back to the unfiltered restore.
      }
      await validateBackupRows(tables, companyId, client, remapOpts);
      // Users are never restored — references resolve against the target's
      // existing users; dangling ids are re-attributed to the restorer.
      const knownUserIds = new Set(
        (await client.query('SELECT id FROM users WHERE company_id = $1', [companyId])).rows.map((r) => String(r.id)),
      );
      let usersWarningShown = false;
      const usersWarning = () => {
        if (!usersWarningShown) {
          warnings.push('users: identity data is never restored; existing users were preserved');
          usersWarningShown = true;
        }
      };
      let restored = 0;
      await client.query('BEGIN');
      try {
        // DELETEs in FK-safe order for EVERY planned table (children →
        // documents → masters → company). Wiping tables absent from the
        // payload matters for older backups: stale rows in newer tables would
        // otherwise hit RESTRICT FKs and kill the restore.
        for (const entry of BACKUP_PLAN) {
          if (RESTORE_SKIP_TABLES.includes(entry.table)) {
            if (Array.isArray(tables[entry.table])) usersWarning();
            continue;
          }
          if (RESTORE_UPSERT_TABLES.includes(entry.table)) continue; // upserted below
          const { scope } = entry;
          if (scope.type === 'company') {
            await client.query(`DELETE FROM ${entry.table} WHERE company_id = $1`, [companyId]);
          } else if (scope.type === 'single') {
            await client.query(`DELETE FROM ${entry.table} WHERE ${scope.idColumn} = $1`, [companyId]);
          } else {
            await client.query(
              `DELETE FROM ${entry.table} WHERE ${scope.fk} IN (SELECT id FROM ${scope.parent} WHERE company_id = $1)`,
              [companyId]
            );
          }
        }
        // INSERTs in explicit FK-safe order (referenced rows first).
        const planByTable = new Map(BACKUP_PLAN.map((e) => [e.table, e]));
        for (const table of BACKUP_INSERT_ORDER) {
          const entry = planByTable.get(table);
          if (!entry) throw new Error(`BACKUP_INSERT_ORDER references unplanned table: ${table}`);
          const rows = tables[table];
          if (!Array.isArray(rows) || rows.length === 0) continue;
          if (RESTORE_SKIP_TABLES.includes(entry.table)) {
            usersWarning();
            continue;
          }
          // Cross-company restore: the backup's own company row is never
          // imported — the target company's profile is preserved and every
          // other row is remapped to it.
          if (remap && entry.table === 'companies') {
            warnings.push('companies: target company preserved (backup belongs to a different company)');
            continue;
          }
          const sensitive = SENSITIVE_BACKUP_COLUMNS[entry.table] || [];
          let columns = Array.from(
            new Set(rows.flatMap((r) => Object.keys(r || {})).filter((c) => SAFE_IDENT.test(c) && !sensitive.includes(c)))
          );
          // A remap needs the column present even when rows omit it — but
          // ONLY company-scoped tables carry company_id. Child tables
          // (lines / product_product_categories) have no company_id column;
          // adding it there made every cross-company restore die with
          // 42703 ("column company_id does not exist"), which the renderer
          // surfaced as "قاعدة البيانات قديمة — عمود مفقود".
          if (remap && entry.scope.type === 'company' && !columns.includes('company_id')) columns.push('company_id');
          const allowedCols = targetColumns?.get(entry.table);
          if (allowedCols) {
            const dropped = columns.filter((c) => !allowedCols.has(c));
            if (dropped.length > 0) {
              warnings.push(`${entry.table}: skipped columns missing in target schema: ${dropped.join(', ')}`);
            }
            columns = columns.filter((c) => allowedCols.has(c));
          }
          if (columns.length === 0) {
            warnings.push(`${entry.table}: no safe columns, skipped`);
            continue;
          }
          const userRefs = RESTORE_USER_REF_COLUMNS[entry.table] || [];
          const resolveUserRef = (v) => {
            if (v === null || v === undefined || v === '') return null;
            const id = String(v);
            if (knownUserIds.has(id)) return id;
            return session.user.id; // re-attribute to the restoring user
          };
          const toValue = (v) => {
            if (v === undefined) return null;
            if (v instanceof Date) return v.toISOString();
            if (v !== null && typeof v === 'object') return JSON.stringify(v);
            return v;
          };
          // `companies` is upserted, never deleted: deleting it would
          // CASCADE-wipe every user account (users.company_id → companies).
          const isUpsert = RESTORE_UPSERT_TABLES.includes(entry.table);
          const setClause = columns.filter((c) => c !== 'id');
          const conflictClause = isUpsert
            ? setClause.length > 0
              ? ` ON CONFLICT (id) DO UPDATE SET ${setClause.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`
              : ' ON CONFLICT (id) DO NOTHING'
            : '';
          const CHUNK = 500;
          for (let start = 0; start < rows.length; start += CHUNK) {
            const params = [];
            const groups = rows.slice(start, start + CHUNK).map((row) => {
              const placeholders = columns.map((col) => {
                // Cross-company restore: the row belongs to the TARGET company.
                const raw = remap && col === 'company_id' ? remap : row[col];
                params.push(userRefs.includes(col) ? resolveUserRef(raw) : toValue(raw));
                return `$${params.length}`;
              });
              return `(${placeholders.join(', ')})`;
            });
            await client.query(
              `INSERT INTO ${entry.table} (${columns.join(', ')}) VALUES ${groups.join(', ')}${conflictClause}`,
              params
            );
          }
          restored += rows.length;
        }
        for (const unknown of Object.keys(tables)) {
          if (!BACKUP_PLAN.some((e) => e.table === unknown)) warnings.push(`${unknown}: unknown table, skipped`);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
      return { success: true, restored, warnings };
    } catch (err) {
      return { success: false, error: err.message };
    } finally {
      client?.release();
    }
  });

  ipcMain.handle('auth:delete-user', async (event, { sessionToken, id } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session || !hasAnyPermission(session, ['settings.users', 'settings.edit'])) return { success: false, error: 'Permission denied' };
      if (id === session.user.id) return { success: false, error: 'Cannot delete current user' };
      const target = await pool.query('SELECT role, is_active FROM users WHERE id = $1::uuid AND company_id = $2', [id, session.user.companyId]);
      if (target.rows.length === 0) return { success: false, error: 'User not found' };
      if (!canManageRole(session, target.rows[0].role)) {
        return { success: false, error: 'Only super_admin can delete admin accounts' };
      }
      if (isAdminRole(target.rows[0].role) && target.rows[0].is_active) {
        const hasOtherAdmin = await ensureAtLeastOneAdmin(session.user.companyId, id);
        if (!hasOtherAdmin) return { success: false, error: 'Cannot delete the last admin' };
      }
      const result = await pool.query('DELETE FROM users WHERE id = $1::uuid AND company_id = $2 RETURNING id', [id, session.user.companyId]);
      if (result.rows.length) {
        await revokeUserSessions(id);
        return { success: true };
      }
      return { success: false, error: 'User not found' };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // ─── Roles ─────────────────────────────────────────────────────────────────
  ipcMain.handle('auth:list-roles', async (event, { sessionToken } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session || !hasAnyPermission(session, ['settings.view', 'settings.users', 'settings.roles'])) return { success: false, error: 'Permission denied' };
      const result = await pool.query(
        `SELECT id, company_id, name, description, permissions, is_system, created_at, updated_at
           FROM roles WHERE company_id = $1 OR company_id IS NULL ORDER BY name`,
        [session.user.companyId]
      );
      const roles = (result.rows || []).map((row) => {
        let permissions = row.permissions;
        if (typeof permissions === 'string') {
          try { permissions = JSON.parse(permissions); } catch { permissions = []; }
        }
        return { ...row, permissions: Array.isArray(permissions) ? permissions : [] };
      });
      return { success: true, data: roles };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('auth:create-role', async (event, { sessionToken, data } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session || !hasAnyPermission(session, ['settings.roles', 'settings.edit'])) return { success: false, error: 'Permission denied' };
      if (!data || typeof data.name !== 'string' || !data.name.trim()) {
        return { success: false, error: 'Role name is required' };
      }
      const perms = Array.isArray(data.permissions) ? data.permissions : [];
      const result = await pool.query(
        `INSERT INTO roles (company_id, name, description, permissions, is_system, created_at)
         VALUES ($1, $2, $3, $4, $5, NOW()) RETURNING id`,
        [session.user.companyId, data.name.trim(), data.description || null, JSON.stringify(perms), data.isSystem === true]
      );
      return { success: true, id: result.rows[0].id };
    } catch (err) {
      return { success: false, error: err.code === '23505' ? 'Role already exists' : err.message };
    }
  });

  ipcMain.handle('auth:update-role', async (event, { sessionToken, id, data } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session || !hasAnyPermission(session, ['settings.roles', 'settings.edit'])) return { success: false, error: 'Permission denied' };
      const current = await pool.query('SELECT name, is_system FROM roles WHERE id = $1::uuid AND company_id = $2', [id, session.user.companyId]);
      if (current.rows.length === 0) return { success: false, error: 'Role not found' };
      if (current.rows[0].is_system) return { success: false, error: 'Cannot modify system role' };
      // Renaming a role breaks the users.role linkage (login resolves
      // permissions BY NAME) — refuse while users carry it; reassign first.
      if (data?.name && String(data.name).trim() !== current.rows[0].name) {
        const assigned = await pool.query('SELECT COUNT(*)::int AS n FROM users WHERE company_id = $1 AND role = $2', [session.user.companyId, current.rows[0].name]);
        if (assigned.rows[0]?.n > 0) {
          return { success: false, error: 'Cannot rename a role with assigned users — reassign them first' };
        }
      }
      const perms = data.permissions !== undefined && Array.isArray(data.permissions)
        ? JSON.stringify(data.permissions)
        : undefined;
      const result = await pool.query(
        `UPDATE roles SET name = COALESCE($1, name), description = COALESCE($2, description),
           permissions = COALESCE($3, permissions), is_system = COALESCE($4, is_system),
           updated_at = NOW() WHERE id = $5::uuid AND company_id = $6 RETURNING id`,
        [data?.name ?? null, data?.description ?? null, perms ?? null, data?.isSystem ?? null, id, session.user.companyId]
      );
      if (!result.rows.length) return { success: false, error: 'Role not found' };
      const affected = await pool.query('SELECT id FROM users WHERE company_id = $1::uuid AND role = $2', [session.user.companyId, current.rows[0].name]);
      for (const row of affected.rows || []) await revokeUserSessions(row.id);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('auth:delete-role', async (event, { sessionToken, id } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      if (!session || !hasAnyPermission(session, ['settings.roles', 'settings.edit'])) return { success: false, error: 'Permission denied' };
      const current = await pool.query('SELECT name, is_system FROM roles WHERE id = $1::uuid AND company_id = $2', [id, session.user.companyId]);
      if (current.rows.length === 0) return { success: false, error: 'Role not found' };
      if (current.rows[0].is_system) return { success: false, error: 'Cannot delete system role' };
      // Deleting a role users still carry leaves them with a dangling role
      // name and empty permissions — refuse until they are reassigned.
      const assigned = await pool.query('SELECT COUNT(*)::int AS n FROM users WHERE company_id = $1 AND role = $2', [session.user.companyId, current.rows[0].name]);
      if (assigned.rows[0]?.n > 0) {
        return { success: false, error: 'Cannot delete a role with assigned users — reassign them first' };
      }
      const affected = await pool.query('SELECT id FROM users WHERE company_id = $1::uuid AND role = $2', [session.user.companyId, current.rows[0].name]);
      await pool.query('DELETE FROM roles WHERE id = $1::uuid AND company_id = $2', [id, session.user.companyId]);
      for (const row of affected.rows || []) await revokeUserSessions(row.id);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // ─── Audit logs ────────────────────────────────────────────────────────────
  ipcMain.handle('auth:get-audit-logs', async (event, { sessionToken, filters } = {}) => {
    try {
      const session = getSession(event.sender.id, sessionToken);
      // Audit trail is sensitive: the dedicated grant (or full settings
      // administration) — plain settings.view no longer suffices.
      if (!session || !hasAnyPermission(session, ['settings.audit_log', 'settings.edit'])) return { success: false, error: 'Permission denied' };
      let sql = `SELECT al.id, al.user_id, al.action, al.table_name, al.record_id,
                        al.old_values, al.new_values, al.ip_address, al.company_id, al.created_at,
                        u.username
                   FROM audit_logs al
                   LEFT JOIN users u ON u.id = al.user_id
                   WHERE al.company_id = $1`;
      const params = [session.user.companyId];
      if (filters?.userId) { sql += ` AND al.user_id = $${params.length + 1}`; params.push(filters.userId); }
      if (filters?.tableName) { sql += ` AND al.table_name = $${params.length + 1}`; params.push(filters.tableName); }
      if (filters?.action) { sql += ` AND al.action = $${params.length + 1}`; params.push(filters.action); }
      if (filters?.fromDate) { sql += ` AND al.created_at >= $${params.length + 1}`; params.push(filters.fromDate); }
      if (filters?.toDate) { sql += ` AND al.created_at <= $${params.length + 1}`; params.push(filters.toDate); }
      sql += ' ORDER BY al.created_at DESC LIMIT 1000';
      const result = await pool.query(sql, params);
      return { success: true, data: result.rows };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });
}

/* initializeSchema removed — schema is managed exclusively by Drizzle migrations (drizzle/*.sql). */

// Seed initial data
/**
 * Sanitizes an onboarding company profile inside the main process.
 * The renderer is never trusted: strings are truncated to column sizes,
 * calendar/decimalPlaces/fiscalYearStart are strictly validated, and an
 * empty name means "no profile supplied" (seed defaults are kept).
 */
function sanitizeCompanyProfile(input) {
  const c = input && typeof input === 'object' ? input : {};
  const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const name = str(c.name, 255);
  if (!name) return null;
  const currency = typeof c.currency === 'string' && c.currency.trim().length === 3 ? c.currency.trim() : 'YER';
  const decimalPlaces = Number.isInteger(c.decimalPlaces) && c.decimalPlaces >= 0 && c.decimalPlaces <= 6 ? c.decimalPlaces : 2;
  return {
    name,
    nameEn: str(c.nameEn, 255),
    currency,
    taxNumber: str(c.taxNumber, 50),
    address: str(c.address, 1000),
    phone: str(c.phone, 50),
    email: str(c.email, 255),
    dateFormat: str(c.dateFormat, 20) || 'yyyy-MM-dd',
    decimalPlaces,
    calendar: c.calendar === 'hijri' ? 'hijri' : 'gregorian',
    fiscalYearStart: typeof c.fiscalYearStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.fiscalYearStart) ? c.fiscalYearStart : null,
  };
}

/** Applies a sanitized onboarding profile onto an existing company row. */
async function applyCompanyProfile(companyId, profile) {
  await pool.query(
    `UPDATE companies SET name = $1, name_en = $2, currency = $3, tax_number = $4, address = $5, phone = $6, email = $7,
            date_format = $8, decimal_places = $9, calendar = $10, fiscal_year_start = $11::date, updated_at = NOW()
      WHERE id = $12::uuid`,
    [profile.name, profile.nameEn, profile.currency, profile.taxNumber, profile.address, profile.phone, profile.email,
     profile.dateFormat, profile.decimalPlaces, profile.calendar, profile.fiscalYearStart, companyId],
  );
}

export async function seedInitialData(adminPassword, company) {
  if (!pool) createPool();

  // Check if already seeded
  const check = await pool.query("SELECT COUNT(*) FROM companies");
  if (parseInt(check.rows[0].count) > 0) {
    console.log('[DB] Data already seeded, skipping.');
    const existing = await pool.query('SELECT id FROM companies LIMIT 1');
    return existing.rows[0]?.id;
  }

  console.log('[DB] Seeding initial data...');
  const client = wrapClient(await pool.connect());
  let effectiveAdminPassword = null;
  try {
    await client.query('BEGIN');
    await client.query('DEALLOCATE ALL');

    // 1. Seed company — onboarding profile wins when supplied, hardcoded
    // defaults otherwise (fresh installs that skip the wizard).
    const profile = sanitizeCompanyProfile(company);
    const companyResult = await client.query(`
      INSERT INTO companies (name, name_en, currency, tax_number, address, phone, email, date_format, decimal_places, calendar, fiscal_year_start)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date)
      RETURNING id;
    `, profile ? [
      profile.name,
      profile.nameEn,
      profile.currency,
      profile.taxNumber,
      profile.address,
      profile.phone,
      profile.email,
      profile.dateFormat,
      profile.decimalPlaces,
      profile.calendar,
      profile.fiscalYearStart,
    ] : [
      'شركة المغز التجارية المحدودة',
      'Maghz Trading Company Ltd.',
      'YER',
      '100123456789',
      'صنعاء، الجمهورية اليمنية',
      '+967712345678',
      'info@maghz-erp.com',
      'yyyy-MM-dd',
      2,
      'gregorian',
      `${new Date().getFullYear()}-01-01`
    ]);

    const companyId = companyResult.rows[0].id;

    // 2. Seed admin user — use the operator-provided password, never a default.
    const adminPw = validateNewPassword(adminPassword)
      ? adminPassword
      : (crypto_randPassword());
    effectiveAdminPassword = adminPw;
    const adminPasswordHash = hashPasswordNode(adminPw);
    const userResult = await client.query(`
      INSERT INTO users (company_id, username, email, full_name, role, password_hash)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING id;
    `, [companyId, 'admin', 'admin@maghz-erp.com', 'مدير النظام', 'admin', adminPasswordHash]);

    const adminId = userResult.rows[0].id;
    writeSecurityAudit({ action: 'seed:admin-created', companyId, username: 'admin' });

    // 2a. Seed default admin role (VALUES + ON CONFLICT: reusing the same
    // parameter in INSERT ... SELECT target list and WHERE subquery makes
    // PostgreSQL deduce conflicting types — see Phase-26 note below).
    await client.query(`
      INSERT INTO roles (company_id, name, description, permissions, is_system)
      VALUES ($1::uuid, 'مدير النظام', 'مدير النظام - صلاحيات كاملة', '["all"]', TRUE)
      ON CONFLICT DO NOTHING;
    `, [companyId]);

    // 2b. Seed the canonical operational roles (English names = users.role
    // values, so login finds them by name and DB permissions win over the
    // FALLBACK lists). Lists mirror FALLBACK_PERMISSIONS/pgliteAdapter
    // SYSTEM_ROLES exactly (parity pinned by permissionsParity.test.ts).
    // Previously only the Arabic admin row existed, so every Electron-
    // seeded company silently ran on fallback permissions alone.
    const SEED_SYSTEM_ROLES = [
      ['manager', 'مدير', ['core.view', 'accounting.view', 'accounting.create', 'accounting.edit', 'accounting.post', 'inventory.view', 'inventory.create', 'inventory.edit', 'inventory.post', 'sales.view', 'sales.create', 'sales.edit', 'sales.post', 'pos.view', 'pos.create', 'pos.post', 'purchases.view', 'purchases.create', 'purchases.edit', 'purchases.post', 'manufacturing.view', 'manufacturing.create', 'manufacturing.edit', 'manufacturing.post', 'hr.view', 'hr.create', 'hr.edit', 'hr.post', 'crm.view', 'crm.create', 'crm.edit', 'reports.view', 'reports.export', 'settings.view', 'ai.use']],
      ['accountant', 'محاسب', ['core.view', 'accounting.view', 'accounting.create', 'accounting.edit', 'accounting.post', 'inventory.view', 'inventory.post', 'sales.view', 'sales.create', 'sales.edit', 'purchases.view', 'purchases.create', 'purchases.edit', 'purchases.post', 'manufacturing.view', 'reports.view', 'reports.export', 'ai.use']],
      ['sales_rep', 'مندوب مبيعات', ['sales.own', 'sales.create', 'sales.edit', 'pos.own', 'pos.create', 'pos.post', 'inventory.own', 'crm.own', 'crm.create', 'crm.edit', 'reports.view', 'ai.use']],
      ['viewer', 'مطلع', ['core.view', 'accounting.view', 'inventory.view', 'sales.view', 'purchases.view', 'manufacturing.view', 'pos.view', 'reports.view']],
    ];
    for (const [roleName, roleAr, rolePerms] of SEED_SYSTEM_ROLES) {
      // VALUES ... ON CONFLICT instead of INSERT ... SELECT ... WHERE NOT
      // EXISTS: PostgreSQL deduced two different types for $2 (varchar target
      // column vs. the subquery comparison), which threw "inconsistent types
      // deduced for parameter $2" and rolled back the WHOLE fresh seed — the
      // wizard created tables and then failed with an empty database.
      // uq_roles_company_name is a unique expression index, so DO NOTHING
      // (without a conflict target) covers it idempotently.
      await client.query(
        `INSERT INTO roles (company_id, name, description, permissions, is_system)
         VALUES ($1::uuid, $2::varchar, $3::varchar, $4::text, TRUE)
         ON CONFLICT DO NOTHING`,
        [companyId, roleName, roleAr, JSON.stringify(rolePerms)],
      );
    }

    // 3. Seed Chart of Accounts

    // Assets
    const assetsRes = await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, type, nature, is_group)
      VALUES ($1, '1', 'الأصول', 'Assets', 'asset', 'debit', TRUE) RETURNING id;
    `, [companyId]);
    const assetsId = assetsRes.rows[0].id;

    const curAssetsRes = await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group)
      VALUES ($1, '11', 'الأصول المتداولة', 'Current Assets', $2, 'asset', 'debit', TRUE) RETURNING id;
    `, [companyId, assetsId]);
    const curAssetsId = curAssetsRes.rows[0].id;

    const cashGroupRes = await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group)
      VALUES ($1, '111', 'الصندوق والبنوك', 'Cash & Treasuries', $2, 'asset', 'debit', TRUE) RETURNING id;
    `, [companyId, curAssetsId]);
    const cashGroupId = cashGroupRes.rows[0].id;

    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '11101', 'الصندوق الرئيسي', 'Main Cash', $2, 'asset', 'debit', FALSE, 5000000);
    `, [companyId, cashGroupId]);

    // Equity group (code '3') — restored (Phase-25): commit 180facf4 deleted
    // this INSERT while deduplicating cash handling but left the empty query
    // and every equityId consumer behind, so EVERY fresh-database seed hit
    // "equityRes is not defined", rolled back, and the wizard looped forever
    // (companies count stayed 0, so the already-seeded guard never fired).
    const equityRes = await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, type, nature, is_group)
      VALUES ($1, '3', 'حقوق الملكية', 'Equity', 'equity', 'credit', TRUE) RETURNING id;
    `, [companyId]);
    const equityId = equityRes.rows[0].id;

    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '31101', 'رأس المال المدفوع', 'Paid-in Capital', $2, 'equity', 'credit', FALSE, 20000000);
    `, [companyId, equityId]);

    // Revenues
    const revenueRes = await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, type, nature, is_group)
      VALUES ($1, '4', 'الإيرادات', 'Revenues', 'revenue', 'credit', TRUE) RETURNING id;
    `, [companyId]);
    const revenueId = revenueRes.rows[0].id;

    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '41101', 'مبيعات المنتجات', 'Product Sales', $2, 'revenue', 'credit', FALSE, 0);
    `, [companyId, revenueId]);

    // Expenses
    const expenseRes = await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, type, nature, is_group)
      VALUES ($1, '5', 'المصروفات', 'Expenses', 'expense', 'debit', TRUE) RETURNING id;
    `, [companyId]);
    const expenseId = expenseRes.rows[0].id;

    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '52201', 'مصروفات الإيجار', 'Rent Expense', $2, 'expense', 'debit', FALSE, 0);
    `, [companyId, expenseId]);

    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '52101', 'رواتب الموظفين', 'Employee Salaries', $2, 'expense', 'debit', FALSE, 0);
    `, [companyId, expenseId]);

    // Trade Debtors
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '11201', 'المدينون التجاريون', 'Trade Customers', $2, 'asset', 'debit', FALSE, 0);
    `, [companyId, curAssetsId]);

    // Inventory
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '11301', 'بضاعة أول المدة', 'Opening Inventory', $2, 'asset', 'debit', FALSE, 0);
    `, [companyId, curAssetsId]);

    // Liabilities sub-accounts
    const liabRes = await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, type, nature, is_group)
      VALUES ($1, '2', 'الالتزامات', 'Liabilities', 'liability', 'credit', TRUE) RETURNING id;
    `, [companyId]);
    const liabId = liabRes.rows[0].id;

    // Trade Creditors
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '21101', 'الدائنون التجاريون', 'Trade Suppliers', $2, 'liability', 'credit', FALSE, 0);
    `, [companyId, liabId]);

    // VAT Payable
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '21301', 'ضريبة القيمة المضافة', 'VAT Payable', $2, 'liability', 'credit', FALSE, 0);
    `, [companyId, liabId]);

    // Phase 3: input VAT as a contra-liability (debit nature) — split from 21301.
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '21302', 'ضريبة القيمة المضافة على المدخلات', 'VAT Input Recoverable', $2, 'liability', 'debit', FALSE, 0);
    `, [companyId, liabId]);

    // Additional revenue accounts
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '41102', 'مبيعات الخدمات', 'Services Sales', $2, 'revenue', 'credit', FALSE, 0);
    `, [companyId, revenueId]);

    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '41103', 'مردودات المبيعات', 'Sales Returns', $2, 'revenue', 'credit', FALSE, 0);
    `, [companyId, revenueId]);

    // COGS
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '51101', 'تكلفة بضاعة مباعة', 'Cost of Goods Sold', $2, 'expense', 'debit', FALSE, 0);
    `, [companyId, expenseId]);

    // Discount accounts (explicit discount legs, gross method — see 0031):
    // 41201 contra-revenue (debit nature), 42101 other income (credit nature).
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '41201', 'خصم مسموح به', 'Sales Discounts Allowed', $2, 'revenue', 'debit', FALSE, 0);
    `, [companyId, revenueId]);

    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '42101', 'ط®طµظ… ظ…ظƒطھط³ط¨', 'Purchase Discounts Earned', $2, 'revenue', 'credit', FALSE, 0);
    `, [companyId, revenueId]);
    // Phase 2 (FIN-2): exchange gain/loss account for IAS 21 differences.
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '52902', 'فروق أسعار الصرف', 'Exchange Gain/Loss', $2, 'expense', 'debit', FALSE, 0);
    `, [companyId, expenseId]);

    // Phase 1 (FIN-1): variance / shortage / surplus accounts for the
    // perpetual-valuation postings (PPV, stock-count gain/loss).
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '51901', 'فروق أسعار الشراء', 'Purchase Price Variance', $2, 'expense', 'debit', FALSE, 0);
    `, [companyId, expenseId]);
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '52901', 'عجز المخزون', 'Inventory Shortage Loss', $2, 'expense', 'debit', FALSE, 0);
    `, [companyId, expenseId]);
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '41901', 'فائض المخزون', 'Inventory Surplus Gain', $2, 'revenue', 'credit', FALSE, 0);
    `, [companyId, revenueId]);
    // Fixed-asset disposal gains live apart from inventory surplus (IAS 16
    // presentation: operating gains are not stock-count gains).
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '41902', 'أرباح استبعاد الأصول الثابتة', 'Fixed Asset Disposal Gains', $2, 'revenue', 'credit', FALSE, 0);
    `, [companyId, revenueId]);

    // Phase 5: fixed-asset groups + leaves (12/121/12101 cost, 12102 contra).
    const faGroupRes = await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group)
      VALUES ($1, '12', 'الأصول الثابتة', 'Fixed Assets', $2, 'asset', 'debit', TRUE) RETURNING id;
    `, [companyId, assetsId]);
    const faCostGroupRes = await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group)
      VALUES ($1, '121', 'الأصول الثابتة - التكلفة', 'Fixed Assets at Cost', $2, 'asset', 'debit', TRUE) RETURNING id;
    `, [companyId, faGroupRes.rows[0].id]);
    const faCostGroupId = faCostGroupRes.rows[0].id;
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '12101', 'تكلفة الأصول الثابتة', 'Fixed Assets at Cost', $2, 'asset', 'debit', FALSE, 0);
    `, [companyId, faCostGroupId]);
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '12102', 'مجمع إهلاك الأصول الثابتة', 'Accumulated Depreciation', $2, 'asset', 'credit', FALSE, 0);
    `, [companyId, faCostGroupId]);

    // Phase 5: retained-earnings groups + leaf (32/321/32101).
    const reGroupRes = await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group)
      VALUES ($1, '32', 'الأرباح المبقاة والاحتياطيات', 'Retained Earnings & Reserves', $2, 'equity', 'credit', TRUE) RETURNING id;
    `, [companyId, equityId]);
    const reSubGroupRes = await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group)
      VALUES ($1, '321', 'الأرباح المبقاة', 'Retained Earnings', $2, 'equity', 'credit', TRUE) RETURNING id;
    `, [companyId, reGroupRes.rows[0].id]);
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '32101', 'الأرباح المبقاة', 'Retained Earnings', $2, 'equity', 'credit', FALSE, 0);
    `, [companyId, reSubGroupRes.rows[0].id]);

    // Phase 5: depreciation expense leaf.
    await client.query(`
      INSERT INTO accounts (company_id, code, name_ar, name_en, parent_id, type, nature, is_group, balance)
      VALUES ($1, '52601', 'مصروف إهلاك الأصول الثابتة', 'Depreciation Expense', $2, 'expense', 'debit', FALSE, 0);
    `, [companyId, expenseId]);
    // 4. Seed basic settings
    await client.query(`
      INSERT INTO vat_settings (company_id, vat_rate, vat_number, is_inclusive, is_active)
      VALUES ($1, 15, '3100123456', false, true) ON CONFLICT DO NOTHING;
    `, [companyId]);

    await client.query(`
      INSERT INTO currencies (company_id, code, name, symbol, exchange_rate, is_default, is_active)
      VALUES ($1, 'YER', 'الريال اليمني', 'ر.ي', 1, true, true) ON CONFLICT DO NOTHING;
    `, [companyId]);

    await client.query(`
      INSERT INTO branches (company_id, name, code, address, is_active)
      VALUES ($1, 'الفرع الرئيسي', 'HQ', 'صنعاء - شارع الستين', true) ON CONFLICT DO NOTHING;
    `, [companyId]);

    // 5. Seed document sequences
    const docSeqs = [
      { type: 'sales_invoice', prefix: 'INV-', start: 1, current: 1 },
      { type: 'quotation', prefix: 'QOT-', start: 1, current: 1 },
      { type: 'purchase_order', prefix: 'PO-', start: 1, current: 1 },
      { type: 'purchase_invoice', prefix: 'PINV-', start: 1, current: 1 },
      { type: 'journal_voucher', prefix: 'JV-', start: 1, current: 1 },
      { type: 'receipt_voucher', prefix: 'RV-', start: 1, current: 1 },
      { type: 'payment_voucher', prefix: 'PV-', start: 1, current: 1 },
      { type: 'fixed_asset', prefix: 'FA-', start: 1, current: 1 },
    ];
    for (const s of docSeqs) {
      await client.query(`
        INSERT INTO document_sequences (company_id, document_type, prefix, suffix, starting_number, current_number, increment_step, padding_length, year_reset, is_active)
        VALUES ($1, $2, $3, '', $4, $5, 1, 4, false, true) ON CONFLICT DO NOTHING;
      `, [companyId, s.type, s.prefix, s.start, s.current]);
    }

    // 5-extra. Additional document sequences
    const additionalDocSeqs = [
      { type: 'pos_receipt', prefix: 'POS-', start: 1, current: 0 },
      { type: 'sales_return', prefix: 'SR-', start: 1, current: 1 },
      { type: 'purchase_return', prefix: 'PR-', start: 1, current: 1 },
      { type: 'work_order', prefix: 'WO-', start: 1, current: 1 },
      { type: 'stock_adjustment', prefix: 'ADJ-', start: 1, current: 1 },
      { type: 'inventory_transfer', prefix: 'TRF-', start: 1, current: 1 },
      { type: 'payroll_run', prefix: 'PAY-', start: 1, current: 1 },
      { type: 'product', prefix: 'PRD-', start: 1, current: 1 },
      { type: 'customer', prefix: 'CUS-', start: 1, current: 1 },
      { type: 'supplier', prefix: 'SUP-', start: 1, current: 1 },
      { type: 'employee', prefix: 'EMP-', start: 1, current: 1 },
    ];
    for (const s of additionalDocSeqs) {
      await client.query(`
        INSERT INTO document_sequences (company_id, document_type, prefix, suffix, starting_number, current_number, increment_step, padding_length, year_reset, is_active)
        VALUES ($1, $2, $3, '', $4, $5, 1, 6, FALSE, TRUE) ON CONFLICT DO NOTHING;
      `, [companyId, s.type, s.prefix, s.start, s.current]);
    }

    // 5a. Seed default accounts
    const defaultAccountMappings = [
      { key: 'default_cash', code: '11101' },
      { key: 'default_sales', code: '41101' },
      { key: 'default_cogs', code: '51101' },
      { key: 'default_inventory', code: '11301' },
      { key: 'default_debtors', code: '11201' },
      { key: 'default_creditors', code: '21101' },
      { key: 'default_vat_output', code: '21301' },
      { key: 'default_vat_input', code: '21302' },
      { key: 'default_salaries', code: '52101' },
      { key: 'default_sales_returns', code: '41103' },
    ];
    for (const mapping of defaultAccountMappings) {
      const accRes = await client.query(
        `SELECT id FROM accounts WHERE company_id = $1 AND code = $2 LIMIT 1;`,
        [companyId, mapping.code]
      );
      if (accRes.rows.length > 0) {
        await client.query(`
          INSERT INTO default_accounts (company_id, function_key, account_id, is_required, description)
          VALUES ($1, $2, $3, true, '') ON CONFLICT DO NOTHING;
        `, [companyId, mapping.key, accRes.rows[0].id]);
      }
    }

    // 5a-extra. Additional default accounts
    const additionalDefaultAccounts = [
      { key: 'default_discount_allowed', code: '41201', required: false },
      { key: 'default_discount_received', code: '42101', required: false },
      { key: 'default_purchase_returns', code: '21101', required: true },
      // Phase 1 (FIN-1): valuation variance / shortage / surplus postings.
      { key: 'default_price_variance', code: '51901', required: false },
      { key: 'default_inventory_shortage', code: '52901', required: false },
      { key: 'default_inventory_surplus', code: '41901', required: false },
      { key: 'default_asset_disposal_gain', code: '41902', required: false },
      // Phase 2 (FIN-2): realized + unrealized exchange differences.
      { key: 'default_exchange_difference', code: '52902', required: false },
      // Phase 5: fixed assets + depreciation + retained earnings.
      { key: 'default_fixed_assets', code: '12101', required: false },
      { key: 'default_accumulated_depreciation', code: '12102', required: false },
      { key: 'default_depreciation_expense', code: '52601', required: false },
      { key: 'default_retained_earnings', code: '32101', required: false },
    ];
    for (const mapping of additionalDefaultAccounts) {
      const accRes = await client.query(
        `SELECT id FROM accounts WHERE company_id = $1 AND code = $2 LIMIT 1;`,
        [companyId, mapping.code]
      );
      if (accRes.rows.length > 0) {
        await client.query(`
          INSERT INTO default_accounts (company_id, function_key, account_id, is_required)
          VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING;
        `, [companyId, mapping.key, accRes.rows[0].id, mapping.required]);
      }
    }

    // 5b. Seed product types
    await client.query(`
      INSERT INTO product_types (company_id, name_ar, name_en, code, appears_in_sales, appears_in_purchases, appears_in_inventory, has_stock_tracking)
      VALUES ($1, $2, $3, $4, true, true, true, true) ON CONFLICT DO NOTHING;
    `, [companyId, 'سلعة تجارية', 'Trading Goods', 'TRADE']);

    // 5c. Seed units
    await client.query(`
      INSERT INTO units (company_id, name_ar, name_en, code, conversion_factor)
      VALUES ($1, $2, $3, $4, 1) ON CONFLICT DO NOTHING;
    `, [companyId, 'ظ‚ط·ط¹ط©', 'Piece', 'PC']);

    // 5d. Seed cash boxes
    const cashBoxAccRes = await client.query(
      `SELECT id FROM accounts WHERE company_id = $1 AND code = $2 LIMIT 1;`,
      [companyId, '11101']
    );
    if (cashBoxAccRes.rows.length > 0) {
      await client.query(`
        INSERT INTO cash_boxes (company_id, name, code, current_balance, account_id)
        VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING;
      `, [companyId, 'الصندوق الرئيسي', 'MAIN-CB', 5000000, cashBoxAccRes.rows[0].id]);

      await client.query(`
        INSERT INTO cash_boxes (company_id, name, code, current_balance, account_id)
        VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING;
      `, [companyId, 'صندوق فرع الحديدة', 'CB-HOD', 200000, cashBoxAccRes.rows[0].id]);

      await client.query(`
        INSERT INTO cash_boxes (company_id, name, code, current_balance, account_id)
        VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING;
      `, [companyId, 'طµظ†ط¯ظˆظ‚ ظپط±ط¹ ط¹ط¯ظ†', 'CB-ADN', 300000, cashBoxAccRes.rows[0].id]);
    }

    // 5f. Seed cost centers
    await client.query(`
      INSERT INTO cost_centers (company_id, name_ar, name_en, code, type, budget_amount)
      VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING;
    `, [companyId, 'الفرع الرئيسي', 'Main Branch', 'HQ', 'branch', 0]);

    await client.query(`
      INSERT INTO cost_centers (company_id, name_ar, name_en, code, type, budget_amount)
      VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING;
    `, [companyId, 'قسم المبيعات', 'Sales Department', 'CC-SAL', 'department', 1500000]);

    await client.query(`
      INSERT INTO cost_centers (company_id, name_ar, name_en, code, type, budget_amount)
      VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING;
    `, [companyId, 'قسم الإنتاج', 'Production Department', 'CC-PRD', 'department', 2500000]);

    // 5g. Seed payroll components
    const payrollComps = [
      { name_ar: 'الراتب الأساسي', name_en: 'Base Salary', code: 'BAS', type: 'earning', method: 'fixed', amount: 0, gross: true, tax: true, ins: false },
      { name_ar: 'ط¨ط¯ظ„ ط³ظƒظ†', name_en: 'Housing Allowance', code: 'HOU', type: 'earning', method: 'fixed', amount: 150000, gross: true, tax: false, ins: false },
      { name_ar: 'ط¨ط¯ظ„ ظ†ظ‚ظ„', name_en: 'Transport Allowance', code: 'TRN', type: 'earning', method: 'fixed', amount: 50000, gross: true, tax: false, ins: false },
      { name_ar: 'ط¶ط±ظٹط¨ط© ط¯ط®ظ„', name_en: 'Income Tax', code: 'TAX', type: 'tax', method: 'formula', amount: 0, gross: false, tax: true, ins: false },
      { name_ar: 'تأمينات اجتماعية', name_en: 'Social Insurance', code: 'INS', type: 'deduction', method: 'percentage', amount: 9, gross: false, tax: false, ins: true },
    ];
    for (const pc of payrollComps) {
      await client.query(`
        INSERT INTO payroll_components (company_id, name_ar, name_en, code, type, calculation_method, default_amount, affects_gross_salary, affects_tax, affects_social_insurance)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING;
      `, [companyId, pc.name_ar, pc.name_en, pc.code, pc.type, pc.method, pc.amount, pc.gross, pc.tax, pc.ins]);
    }

    // 6. Seed sample customer and supplier
    await client.query(`
      INSERT INTO customers (company_id, code, name, phone, email, address, balance, is_active)
      VALUES ($1, 'CUST-001', 'عميل افتراضي', '+967700000001', 'demo@customer.ye', 'صنعاء', 0, true) ON CONFLICT DO NOTHING;
    `, [companyId]);
    await client.query(`
      INSERT INTO suppliers (company_id, code, name, phone, email, address, balance, is_active)
      VALUES ($1, 'SUP-001', 'مورد افتراضي', '+967700000002', 'demo@supplier.ye', 'جدة', 0, true) ON CONFLICT DO NOTHING;
    `, [companyId]);

    // Best-effort steps must not poison the transaction: a failed statement
    // aborts the whole tx in PostgreSQL, and a later COMMIT then silently
    // ROLLBACKs the entire seed while reporting success. activity_logs does
    // not exist in the current schema (no migration creates it), so the
    // unguarded insert below used to discard every successful seed. Run
    // each soft step inside a SAVEPOINT so a failure rolls back only itself.
    const bestEffort = async (sql, params) => {
      await client.query('SAVEPOINT sp_seed_soft');
      try {
        await client.query(sql, params);
        await client.query('RELEASE SAVEPOINT sp_seed_soft');
      } catch (e) {
        console.warn('[DB] Best-effort seed step skipped:', e.message);
        try { await client.query('ROLLBACK TO SAVEPOINT sp_seed_soft'); } catch { /* tx already broken — outer catch handles */ }
        try { await client.query('RELEASE SAVEPOINT sp_seed_soft'); } catch { /* ignore */ }
      }
    };

    // Set created_by for seeded document tables
    await client.query(`UPDATE accounts SET created_by = $1 WHERE company_id = $2 AND created_by IS NULL`, [adminId, companyId]);
    await client.query(`UPDATE customers SET created_by = $1 WHERE company_id = $2 AND created_by IS NULL`, [adminId, companyId]);
    await client.query(`UPDATE suppliers SET created_by = $1 WHERE company_id = $2 AND created_by IS NULL`, [adminId, companyId]);
    await bestEffort(`UPDATE products SET created_by = $1 WHERE company_id = $2 AND created_by IS NULL`, [adminId, companyId]);
    await bestEffort(`UPDATE leads SET created_by = $1 WHERE company_id = $2 AND created_by IS NULL`, [adminId, companyId]);
    await bestEffort(`UPDATE opportunities SET created_by = $1 WHERE company_id = $2 AND created_by IS NULL`, [adminId, companyId]);
    await bestEffort(`UPDATE employees SET created_by = $1 WHERE company_id = $2 AND created_by IS NULL`, [adminId, companyId]);
    await bestEffort(`UPDATE work_orders SET created_by = $1 WHERE company_id = $2 AND created_by IS NULL`, [adminId, companyId]);
    await bestEffort(`UPDATE sales_invoices SET created_by = $1 WHERE company_id = $2 AND created_by IS NULL`, [adminId, companyId]);
    await bestEffort(`UPDATE purchase_invoices SET created_by = $1 WHERE company_id = $2 AND created_by IS NULL`, [adminId, companyId]);
    await bestEffort(`UPDATE transactions SET created_by = $1 WHERE company_id = $2 AND created_by IS NULL`, [adminId, companyId]);

    // 7. Seed activity log (defensive: table may not exist — savepoint-guarded)
    await bestEffort(`
        INSERT INTO activity_logs (company_id, user_id, user_name, action, module, details)
        VALUES ($1, $2, $3, $4, $5, $6);
      `, [
        companyId,
        adminId,
        'النظام',
        'تهيئة وتغذية قاعدة البيانات MaghzAccountFlash35',
        'الأساس (Core)',
        `تم إنشاء الجداول الأساسية وتأسيس دليل الحسابات للشركة "${companyId}" بالريال اليمني (YER) بنجاح.`
      ]);

    await client.query('COMMIT');
    console.log('[DB] Initial data seeding completed with YER currency.');
    return { companyId, adminPassword: effectiveAdminPassword };
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[DB] Seeding failed:', err.message);
    throw err;
  } finally {
    client.release();
  }
}

// --- IPC Handlers for Onboarding ---

export function registerOnboardingHandlers() {
  // Test connection with provided config. Accepts either a full
  // DATABASE_URL (preferred — one paste works for local, Supabase, Neon,
  // GCP, self-hosted) or the legacy host/port parts. Never switches the
  // active pool and never persists anything.
  ipcMain.handle('db:test-connection', async (event, config, sessionToken) => {
    // Unified IPC shape: preloads send ONE object carrying sessionToken.
    // Accept the legacy two-arg form too (defense in depth).
    if (sessionToken === undefined && config && typeof config === 'object') sessionToken = config.sessionToken;
    try {
      await assertSessionOrSetup(event, sessionToken);
    } catch (err) {
      return gateDenied(err);
    }
    let poolCfg;
    try {
      if (config && config.databaseUrl) {
        poolCfg = poolConfigFromParsed(parseDbUrl(config.databaseUrl), 30000);
      } else {
        // Legacy parts form: rebuild a URL first so libpq SSL semantics
        // apply (a cloud host without an explicit sslmode must still use
        // TLS — the old manual object connected plain TCP and failed).
        const host = (config && config.host) || 'localhost';
        const port = parseInt((config && config.port) || '5432', 10) || 5432;
        const database = (config && config.database) || 'MaghzAccountFlash35';
        const user = (config && config.user) || 'maghz';
        const password = (config && config.password) || '';
        const sslSuffix = config && config.ssl === false ? '?sslmode=disable' : '';
        const rawUrl =
          `postgres://${encodeURIComponent(user)}${password ? `:${encodeURIComponent(password)}` : ''}` +
          `@${host}:${port}/${encodeURIComponent(database)}${sslSuffix}`;
        poolCfg = poolConfigFromParsed(parseDbUrl(rawUrl), { timeoutMs: 30000, max: 2 });
      }
    } catch (err) {
      return { success: false, error: err.message };
    }
    // Suspended serverless computes (Neon scale-to-zero) fail the first
    // touch with a timeout, then answer once awake — one patient retry
    // before reporting, so a cold database reads as slow, not dead.
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 8000));
      const testPool = new Pool(poolCfg);
      try {
        const client = await testPool.connect();
      const result = await client.query('SELECT NOW() as time, current_database() as db, version() as version');
      client.release();
      await testPool.end();
      return { success: true, time: result.rows[0].time, db: result.rows[0].db, version: result.rows[0].version };
    } catch (err) {
      try {
        await testPool.end();
      } catch {
        /* ignore */
      }
      const raw = err instanceof Error ? err.message : String(err);
      // Waking computes fail first with timeouts — retry once before
      // reporting. Anything else (DNS, auth, SSL) fails fast: retrying a
      // wrong password or host only wastes the user's time.
      if (/ETIMEDOUT|timeout|ECONNRESET|ECONNREFUSED|EPIPE|connection terminated/i.test(raw)) {
        lastErr = err;
        continue;
      }
      // Translate cryptic DNS/pool errors into actionable Arabic guidance
      if (/ENOTFOUND|getaddrinfo/i.test(raw)) {
        return {
          success: false,
          error: `تعذر الوصول للمضيف — تحقق من DATABASE_URL (المضيف غير موجود). للـ Supabase تأكد من نسخ الرابط من Dashboard > Connect (يستخدم المنفذ 5432 أو 6543 للـ pooler) وأن المشروع نشط وليس متوقفاً مؤقتاً.`,
        };
      }
      if (/password authentication failed|28P01/i.test(raw)) {
        return { success: false, error: 'فشل التوثيق — تحقق من اسم المستخدم وكلمة المرور في DATABASE_URL.' };
      }
      if (/self signed certificate|SSL/i.test(raw)) {
        return { success: false, error: 'فشل SSL — أضف ?sslmode=require للـ remote أو تأكد من صحة الشهادة.' };
      }
      return { success: false, error: raw };
    }
    }
    const rawLast = lastErr instanceof Error ? lastErr.message : String(lastErr);
    return { success: false, error: `انتهت مهلة الاتصال بعد محاولتين — تحقق من الشبكة/الجدار الناري والمنفذ (${poolCfg.port}). للـ Supabase جرّب المنفذ 6543 (pooler) بدل 5432. (${rawLast})` };
  });

  // Update active pool config. Accepts a DATABASE_URL (persisted encrypted
  // in the vault → survives restarts) or legacy parts (converted to a URL
  // and persisted the same way). Unifies what used to be memory-only.
  ipcMain.handle('db:update-config', async (event, config, sessionToken) => {
    // Same unified shape as db:test-connection (see above).
    if (sessionToken === undefined && config && typeof config === 'object') sessionToken = config.sessionToken;
    try {
      await assertOnboardingAllowed(event, sessionToken);
    } catch (err) {
      return gateDenied(err);
    }
    try {
      let rawUrl = config && config.databaseUrl ? String(config.databaseUrl) : null;
      // Phase-25: NO url and NO explicit host/user/database parts = the
      // caller (wizard finish step after a reload, where the store's
      // partialize stripped the URL) has nothing to repoint TO. Synthesizing
      // postgres://maghz@localhost/... here and ending the seeded pool sent
      // boot to an EMPTY database → wizard reset → endless re-seed loop.
      // Keep the current pool (env/vault/pasted-URL) untouched instead.
      const hasParts = Boolean(config && (config.host || config.database || config.user));
      if (!rawUrl && !hasParts) {
        return { success: true, connectionId: null, unchanged: true };
      }
      if (!rawUrl) {
        const host = (config && config.host) || 'localhost';
        const port = parseInt((config && config.port) || '5432', 10) || 5432;
        const database = (config && config.database) || 'MaghzAccountFlash35';
        const user = (config && config.user) || 'maghz';
        const password = (config && config.password) || '';
        rawUrl =
          `postgres://${encodeURIComponent(user)}${password ? `:${encodeURIComponent(password)}` : ''}` +
          `@${host}:${port}/${encodeURIComponent(database)}`;
      }
      const parsed = parseDbUrl(rawUrl);
      const vault = loadConnVault();
      let entry = vault.connections.find(
        (c) => c.host === parsed.host && c.database === parsed.database && c.user === parsed.user,
      );
      const name = `${parsed.provider} · ${parsed.host}`;
      if (entry) {
        entry.name = entry.name || name;
        entry.provider = parsed.provider;
        entry.databaseUrlEnc = encryptConnSecret(parsed.raw);
      } else {
        entry = {
          id: `conn-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
          name,
          provider: parsed.provider,
          host: parsed.host,
          database: parsed.database,
          user: parsed.user,
          driver: 'direct',
          createdAt: new Date().toISOString(),
          databaseUrlEnc: encryptConnSecret(parsed.raw),
        };
        vault.connections.push(entry);
      }
      vault.activeId = entry.id;
      saveConnVault(vault);
      if (pool) {
        try {
          await pool.end();
        } catch {
          /* ignore */
        }
      }
      activeDbConfig = poolConfigFromParsed(parsed, { ...cloudPoolOpts(parsed), timeoutMs: 5000 });
      activePoolSource = 'vault';
      pool = attachPoolGuard(new Pool({ ...activeDbConfig }));
      if (sessions.size > 0) sessions.clear(); // pool target changed — stale sessions must not authorize the new DB
      return { success: true, connectionId: entry.id };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // ─── Saved connections vault (metadata only crosses IPC) ──────────────
  // Gate: assertVaultAllowed — see its note. Switching the pool target is
  // not a privileged data mutation, and a strict gate deadlocked the very
  // screen that exists to leave PGlite behind.
  ipcMain.handle('db:connections-list', async (event, { sessionToken } = {}) => {
    try {
      await assertVaultAllowed(event, sessionToken);
    } catch (err) {
      return gateDenied(err);
    }
    const vault = loadConnVault();
    return { success: true, connections: vault.connections.map(connMeta), activeId: vault.activeId };
  });

  ipcMain.handle('db:connections-save', async (event, { sessionToken, id, name, databaseUrl } = {}) => {
    try {
      await assertVaultAllowed(event, sessionToken, { mutate: true });
    } catch (err) {
      return gateDenied(err);
    }
    try {
      const parsed = parseDbUrl(databaseUrl);
      const vault = loadConnVault();
      const cleanName = String(name || '').trim() || `${parsed.provider} · ${parsed.host}`;
      let entry = id ? vault.connections.find((c) => c.id === id) : null;
      if (entry) {
        entry.name = cleanName;
        entry.provider = parsed.provider;
        entry.host = parsed.host;
        entry.database = parsed.database;
        entry.user = parsed.user;
        entry.databaseUrlEnc = encryptConnSecret(parsed.raw);
      } else {
        entry = {
          id: `conn-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
          name: cleanName,
          provider: parsed.provider,
          host: parsed.host,
          database: parsed.database,
          user: parsed.user,
          driver: 'direct',
          createdAt: new Date().toISOString(),
          databaseUrlEnc: encryptConnSecret(parsed.raw),
        };
        vault.connections.push(entry);
      }
      saveConnVault(vault);
      return { success: true, connection: connMeta(entry) };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('db:connections-remove', async (event, { sessionToken, id } = {}) => {
    try {
      await assertVaultAllowed(event, sessionToken, { mutate: true });
    } catch (err) {
      return gateDenied(err);
    }
    const vault = loadConnVault();
    vault.connections = vault.connections.filter((c) => c.id !== id);
    if (vault.activeId === id) {
      vault.activeId = null;
      if (pool) {
        try {
          await pool.end();
        } catch {
          /* ignore */
        }
      }
      pool = null;
      createPool();
    }
    saveConnVault(vault);
    return { success: true };
  });

  ipcMain.handle('db:connections-set-active', async (event, { sessionToken, id } = {}) => {
    try {
      await assertVaultAllowed(event, sessionToken, { mutate: true });
    } catch (err) {
      return gateDenied(err);
    }
    const vault = loadConnVault();
    if (id !== null && !vault.connections.some((c) => c.id === id)) {
      return { success: false, error: 'Connection not found' };
    }
    vault.activeId = id;
    saveConnVault(vault);
    if (pool) {
      try {
        await pool.end();
      } catch {
        /* ignore */
      }
    }
    pool = null;
    createPool();
    return { success: true };
  });

  // Get DB info
  ipcMain.handle('db:info', async () => {
    try {
      const client = await pool.connect();
      const result = await client.query('SELECT current_database() as db, NOW() as time');
      client.release();
      return { success: true, db: result.rows[0].db, time: result.rows[0].time };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Clear all data (factory reset) — requires confirmation + admin re-auth
  ipcMain.handle('db:clear-all', async (event, { confirm, password, sessionToken } = {}) => {
    try {
      const session = await assertOnboardingAllowed(event, sessionToken);

      if (confirm !== true) {
        return { success: false, error: 'Confirmation required for destructive operation' };
      }
      if (!isAdminSession(session)) {
        return { success: false, error: 'Admin session required to clear all data' };
      }

      // Re-authentication: re-enter the current admin's password to authorize
      // the wipe. Scoped to the session's company to avoid username collisions
      // across companies.
      const auth = await verifyAdminPassword(session.user.username, password, session.user.companyId);
      if (!auth.ok) return { success: false, error: 'Admin password required to clear all data' };

      writeSecurityAudit({
        action: 'db:clear-all',
        user: session.user.username,
        ip: 'ipc',
      });

      const client = wrapClient(await pool.connect());
      try {
        await client.query('BEGIN');

        // Get all table names in the public schema
        const tablesResult = await client.query(`
          SELECT tablename FROM pg_tables
          WHERE schemaname = 'public' AND tablename != 'pg_stat_statements'
        `);

        const tables = tablesResult.rows.map(r => r.tablename);
        console.log(`[DB] Clearing ${tables.length} tables...`);

        if (tables.length > 0) {
          // Drop all foreign key constraints first, then truncate
          const truncateList = tables.map(t => `"${t}"`).join(', ');
          await client.query(`TRUNCATE ${truncateList} CASCADE`);
        }

        await client.query('COMMIT');
        console.log('[DB] All data cleared successfully.');
        return { success: true, tablesCleared: tables.length };
      } catch (err) {
        console.error('[DB] Clear failed, rolling back:', err.message);
        try { await client.query('ROLLBACK'); } catch {}
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      console.error('[DB] Clear all error:', err.message);
      return gateDenied(err);
    }
  });

  // Seed default data (chart of accounts, company, admin user, basic settings)
  ipcMain.handle('db:seed-default', async (event, { sessionToken, adminPassword, company } = {}) => {
    try {
      await assertOnboardingAllowed(event, sessionToken);
      // Fresh cloud databases have no tables yet: ensure the schema first.
      // (The _exec self-heal only covers query paths, not these bespoke
      // handlers.) The runner is idempotent and no-ops when current, so this
      // is safe on populated databases too.
      try {
        const { runDrizzleMigrations } = await import('./migrationRunner.js');
        await runDrizzleMigrations(activeDbConfig ? { ...activeDbConfig } : undefined);
      } catch (err) {
        return { success: false, error: `Schema setup failed: ${err.message}` };
      }
      const result = await seedInitialData(adminPassword, company);
      const companyId = typeof result === 'string' ? result : result?.companyId;
      const effectivePassword = typeof result === 'string' ? undefined : result?.adminPassword;
      if (!companyId) {
        // Data already exists — find the existing company
        const check = await pool.query('SELECT id FROM companies LIMIT 1');
        const existingId = check.rows[0]?.id;
        if (!existingId) {
          return { success: false, error: 'فشل البذر: لا توجد بيانات ولا يمكن إنشاؤها' };
        }
        const existingProfile = sanitizeCompanyProfile(company);
        if (existingProfile) await applyCompanyProfile(existingId, existingProfile);
        return { success: true, companyId: existingId };
      }
      return { success: true, companyId, adminPassword: effectivePassword };
    } catch (err) {
      console.error('[DB] Seed failed:', err.message);
      return gateDenied(err);
    }
  });

  // Seed demo data (extensive fake data for all modules)
  ipcMain.handle('db:seed-demo', async (event, { sessionToken, adminPassword, company } = {}) => {
    try {
      await assertOnboardingAllowed(event, sessionToken);
      // Same fresh-database schema ensure as db:seed-default above.
      try {
        const { runDrizzleMigrations } = await import('./migrationRunner.js');
        await runDrizzleMigrations(activeDbConfig ? { ...activeDbConfig } : undefined);
      } catch (err) {
        return { success: false, error: `Schema setup failed: ${err.message}` };
      }
      const companyCheck = await pool.query('SELECT id FROM companies LIMIT 1');
      let companyId;
      let effectivePassword;
      if (companyCheck.rows.length === 0) {
        const res = await seedInitialData(adminPassword, company);
        companyId = typeof res === 'string' ? res : res?.companyId;
        effectivePassword = typeof res === 'string' ? undefined : res?.adminPassword;
      } else {
        companyId = companyCheck.rows[0].id;
        const demoProfile = sanitizeCompanyProfile(company);
        if (demoProfile) await applyCompanyProfile(companyId, demoProfile);
      }

      const client = wrapClient(await pool.connect());
      try {
        await client.query('BEGIN');
        await client.query('DEALLOCATE ALL');
        const demoResult = await seedComprehensiveDemoData(client, companyId, adminPassword);
        if (demoResult?.adminPassword) effectivePassword = demoResult.adminPassword;
        await client.query('COMMIT');
        console.log('[DB] Demo data seeded successfully.');
        return { success: true, companyId, adminPassword: effectivePassword };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      console.error('[DB] Demo seeding failed:', err.message);
      return gateDenied(err);
    }
  });

  console.log('[DB] Onboarding IPC handlers registered.');
}
