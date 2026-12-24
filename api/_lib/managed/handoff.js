/**
 * Handoff SSO — POST /api/auth/handoff (managed mode only).
 *
 * The platform console (control plane) already knows who the signed-in
 * customer is. Instead of asking them to type a second password on the
 * tenant host, it redirects to
 *
 *     https://<tenant-host>/?handoff=<short-lived-signed-token>
 *
 * and the app exchanges that token here for a regular relay session JWT:
 *
 *   1. Resolve the tenant from the Host header (server-owned DB URL).
 *   2. Reject tenants that cannot load the app (provisioning / archived).
 *   3. Require the tenant's `features.handoffSso` flag.
 *   4. Ask the platform to verify the token (HMAC-signed, single-use,
 *      short TTL — verification happens server-side at the platform).
 *   5. Look the user up by email in the TENANT database, load their role
 *      permissions, and mint the same relay JWT a password login would.
 *
 * The handoff token is never trusted client-side and never stored; the
 * response is identical in shape to the relay `login` action so the client
 * can reuse its session handling. Self-hosted deployments answer 404.
 */

import pg from 'pg';
import { createManagedRuntime, headerValue } from './runtime.js';
import { parseDbUrl, poolConfigFromParsed } from '../dbCore.js';
import { issueRelayToken, tokenSecret } from '../relayAuth.js';

const { Pool } = pg;

const MAX_BODY_CHARS = 4096;
const MAX_TOKEN_CHARS = 4096;
const DB_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 10_000;

function json(res, code, body) {
  res.status(code).json(body);
}

function fail(res, code, error, status) {
  json(res, status, { success: false, code, error });
}

export function createHandoffHandler({
  env = process.env,
  runtime = createManagedRuntime({ env }),
  now = () => Date.now(),
  poolFactory,
} = {}) {
  const PoolFactory = poolFactory || ((config) => new Pool(config));
  const secretInfo = tokenSecret(env);

  async function handle(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.setHeader?.('Allow', 'POST, OPTIONS');
      json(res, 200, {});
      return;
    }
    if (method !== 'POST') {
      res.setHeader?.('Allow', 'POST, OPTIONS');
      fail(res, 'method-not-allowed', 'POST only', 405);
      return;
    }
    if (!runtime.enabled) {
      fail(res, 'not-managed', 'not found', 404);
      return;
    }
    if (runtime.misconfigured) {
      fail(res, 'platform-unavailable', 'managed mode is not configured', 503);
      return;
    }

    let rawBody = '';
    try {
      rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
    } catch {
      rawBody = '';
    }
    if (rawBody.length > MAX_BODY_CHARS) {
      fail(res, 'bad-request', 'request body too large', 413);
      return;
    }
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body || '{}'); } catch { body = {}; }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (!token || token.length > MAX_TOKEN_CHARS) {
      fail(res, 'bad-request', 'token is required', 400);
      return;
    }

    // 1. Tenant from Host (server-owned database URL).
    const resolved = await runtime.resolveHost(headerValue(req.headers, 'host'));
    if (!resolved || !resolved.ok) {
      fail(
        res,
        (resolved && resolved.code) || 'platform-unavailable',
        (resolved && resolved.error) || 'platform unavailable',
        (resolved && resolved.status) || 503,
      );
      return;
    }
    const ctx = resolved;

    // 2. Status gate — provisioning/archived tenants cannot load the app.
    // Suspended tenants keep read-only access, so they may still sign in.
    const status = ctx.tenant && ctx.tenant.status;
    if (status === 'provisioning' || status === 'failed') {
      fail(res, 'tenant-provisioning', 'workspace is still being provisioned', 423);
      return;
    }
    if (status === 'archived') {
      fail(res, 'tenant-archived', 'workspace is archived', 410);
      return;
    }

    // 3. Plan/feature gate.
    if (!(ctx.features && ctx.features.handoffSso === true)) {
      fail(res, 'handoff-disabled', 'handoff sign-in is not enabled for this workspace', 403);
      return;
    }

    // A stable secret is required to mint tokens other instances can verify
    // (same contract as the relay login action).
    if (secretInfo.ephemeral) {
      fail(res, 'unavailable', 'relay misconfigured: set a stable MAGHZ_RELAY_SECRET', 500);
      return;
    }

    // 4. Verify the signed token with the platform.
    const verified = await runtime.platform.verifyHandoff(token);
    if (!verified || !verified.ok) {
      const st = verified ? verified.status : 0;
      if (st === 0) {
        fail(res, 'platform-unavailable', 'platform unavailable', 503);
        return;
      }
      if (st === 400) {
        fail(res, 'invalid-handoff', 'invalid handoff token', 400);
        return;
      }
      if (st === 401 || st === 403 || st === 404 || st === 410) {
        fail(res, 'invalid-handoff', 'handoff token rejected', 401);
        return;
      }
      fail(res, 'platform-unavailable', 'platform unavailable', 503);
      return;
    }
    const data = verified.data && typeof verified.data === 'object' ? verified.data : {};
    const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    if (data.valid === false || !email) {
      fail(res, 'invalid-handoff', 'handoff token rejected', 401);
      return;
    }
    // A token minted for one workspace must never sign into another one —
    // the email could exist in both tenant databases.
    const tokenTenantId = typeof data.tenantId === 'string' ? data.tenantId.trim() : '';
    if (tokenTenantId && ctx.tenant && tokenTenantId !== ctx.tenant.id) {
      fail(res, 'invalid-handoff', 'handoff token belongs to another workspace', 401);
      return;
    }

    // 5. Find the active user by email in the tenant database.
    let parsed;
    try {
      parsed = parseDbUrl(ctx.dbUrl);
    } catch {
      fail(res, 'unavailable', 'tenant database is not configured', 503);
      return;
    }
    let pool;
    try {
      pool = PoolFactory(poolConfigFromParsed(parsed, {
        timeoutMs: DB_TIMEOUT_MS,
        max: 2,
        statementTimeoutMs: STATEMENT_TIMEOUT_MS,
      }));
    } catch {
      fail(res, 'unavailable', 'tenant database is unavailable', 503);
      return;
    }

    try {
      const result = await pool.query(
        `SELECT id, company_id, username, email, full_name, phone, photo_url, role, branch_id, is_active
           FROM users WHERE lower(email) = lower($1) LIMIT 1`,
        [email],
      );
      const row = (result.rows || [])[0];
      if (!row || !row.is_active) {
        fail(res, 'user-not-found', 'no active user matches this email', 401);
        return;
      }

      let permissions = [];
      let roleId;
      try {
        const roles = await pool.query(
          'SELECT id, permissions FROM roles WHERE name = $1 AND company_id = $2',
          [row.role, row.company_id],
        );
        roleId = (roles.rows && roles.rows[0] && roles.rows[0].id) || undefined;
        const raw = roles.rows && roles.rows[0] ? roles.rows[0].permissions : null;
        if (Array.isArray(raw)) permissions = raw;
        else if (typeof raw === 'string') {
          try { permissions = JSON.parse(raw); } catch { permissions = []; }
        }
      } catch { /* roles table unreachable — fall back to empty (role defaults apply) */ }

      try {
        await pool.query(
          'UPDATE users SET last_login_at = NOW() WHERE id = $1 AND company_id = $2',
          [row.id, row.company_id],
        );
      } catch { /* best-effort */ }

      const relayToken = issueRelayToken(
        { databaseUrl: parsed.raw, userId: row.id, companyId: row.company_id, role: row.role, permissions },
        env,
        now(),
      );
      json(res, 200, {
        success: true,
        token: relayToken,
        user: {
          id: row.id,
          companyId: row.company_id,
          username: row.username,
          email: row.email || undefined,
          fullName: row.full_name || undefined,
          phone: row.phone || undefined,
          photoUrl: row.photo_url || undefined,
          role: row.role,
          roleId,
          branchId: row.branch_id || undefined,
          isActive: row.is_active,
        },
        permissions,
      });
    } catch {
      fail(res, 'db-error', 'tenant database query failed', 500);
    } finally {
      try { await pool.end(); } catch { /* ignore */ }
    }
  }

  return { handle };
}
