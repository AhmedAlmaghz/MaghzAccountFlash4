/**
 * Managed data-plane integration test — real PostgreSQL + fake platform.
 *
 * Drives the real relay handler (login → JWT → query/transaction) against a
 * throwaway database created on the local PostgreSQL server, with the tenant
 * resolved from the Host header (as in production managed mode). This is the
 * one layer the unit tests fake: real SQL, real PBKDF2 login, real
 * transaction/lock behaviour for plan limits, real read-only enforcement.
 *
 * The suite SKIPS itself when no PostgreSQL is reachable (CI without a DB),
 * so `npm test` stays green everywhere. Connection settings come from
 * DB_HOST/DB_PORT/DB_USER/DB_PASSWORD (or .env.local); override with
 * TEST_DATABASE_URL to point at another maintenance database.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createRelayHandler } from '../relayHandler.js';
import { hashPasswordNode } from '../dbPasswords.js';

const { Client, Pool } = pg;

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
    maintenanceDb: pick('DB_NAME', 'postgres'),
  };
}

async function probe(cfg) {
  const client = new Client({ ...cfg, database: cfg.maintenanceDb, connectionTimeoutMillis: 2500 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    await client.end();
    return true;
  } catch {
    try { await client.end(); } catch { /* ignore */ }
    return false;
  }
}

const dbConfig = resolveDbConfig();
const dbAvailable = await probe(dbConfig);
const describeDb = dbAvailable ? describe : describe.skip;

const RELAY_SECRET = 'integration-secret-that-is-long-enough-0123456789';
const HOST_ACME = 'acme.maghz.test';
const HOST_SUSPENDED = 'suspended.maghz.test';
const HOST_ARCHIVED = 'archived.maghz.test';
const HOST_PROVISIONING = 'provisioning.maghz.test';

describeDb('managed relay — integration (real PostgreSQL)', () => {
  const dbName = `maghz_it_${Date.now()}_${randomBytes(3).toString('hex')}`;
  const companyId = '11111111-1111-4111-8111-111111111111';
  const adminId = '22222222-2222-4222-8222-222222222222';
  const roleId = '33333333-3333-4333-8333-333333333333';
  const adminPassword = 'admin1234';
  let dbUrl;
  let pool;
  let handler;
  let tenantCtx;
  let loginToken;

  async function call(body, host = HOST_ACME) {
    return handler.handle({ method: 'POST', body, headers: { host }, clientIp: '203.0.113.7' });
  }

  beforeAll(async () => {
    const admin = new Client({ ...dbConfig, database: dbConfig.maintenanceDb });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    await admin.end();

    const encodedUser = encodeURIComponent(dbConfig.user);
    const encodedPass = encodeURIComponent(dbConfig.password);
    const auth = dbConfig.password ? `${encodedUser}:${encodedPass}` : encodedUser;
    dbUrl = `postgres://${auth}@${dbConfig.host}:${dbConfig.port}/${dbName}`;

    pool = new Pool({ connectionString: dbUrl, max: 5 });
    await pool.query(`
      CREATE TABLE companies (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        currency text NOT NULL DEFAULT 'YER',
        created_at timestamptz NOT NULL DEFAULT NOW()
      );
      CREATE TABLE roles (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id uuid NOT NULL,
        name text NOT NULL,
        permissions jsonb NOT NULL DEFAULT '[]'::jsonb
      );
      CREATE TABLE users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id uuid NOT NULL,
        username text NOT NULL,
        email text,
        full_name text,
        phone text,
        photo_url text,
        role text NOT NULL DEFAULT 'viewer',
        branch_id uuid,
        is_active boolean NOT NULL DEFAULT true,
        password_hash text NOT NULL DEFAULT '',
        last_login_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT NOW()
      );
    `);
    await pool.query(`INSERT INTO companies (id, name) VALUES ($1, 'Integration Co')`, [companyId]);
    await pool.query(
      `INSERT INTO roles (id, company_id, name, permissions) VALUES ($1, $2, 'admin', $3::jsonb)`,
      [roleId, companyId, JSON.stringify(['core.view', 'settings.create', 'settings.edit', 'ai.use'])],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, email, full_name, role, is_active, password_hash)
       VALUES ($1, $2, 'admin', 'admin@integration.test', 'Admin', 'admin', true, $3)`,
      [adminId, companyId, hashPasswordNode(adminPassword)],
    );

    tenantCtx = {
      ok: true,
      host: HOST_ACME,
      dbUrl,
      tenant: { id: 'ten_it', slug: 'acme', status: 'active', readOnly: false, plan: { id: 'pro', name: 'Pro' } },
      readOnly: false,
      features: { ai: true, jev: true, handoffSso: true, resetData: false },
      limits: { users: 10, companies: 2, maxTokensPerRequest: 4096 },
      ai: {},
      usage: null,
      branding: {},
      platform: {},
    };

    const contexts = {
      [HOST_ACME]: () => tenantCtx,
      [HOST_SUSPENDED]: () => ({
        ...tenantCtx,
        host: HOST_SUSPENDED,
        readOnly: true,
        tenant: { ...tenantCtx.tenant, status: 'suspended', readOnly: true },
      }),
      [HOST_ARCHIVED]: () => ({
        ...tenantCtx,
        host: HOST_ARCHIVED,
        tenant: { ...tenantCtx.tenant, status: 'archived' },
      }),
      [HOST_PROVISIONING]: () => ({
        ...tenantCtx,
        host: HOST_PROVISIONING,
        tenant: { ...tenantCtx.tenant, status: 'provisioning' },
      }),
    };

    handler = createRelayHandler({
      env: { MAGHZ_RELAY_SECRET: RELAY_SECRET, ALLOW_PRIVATE_DB: '1' },
      pgPool: () => pool,
      dnsLookup: async () => ['127.0.0.1'],
      readMigrations: async () => [],
      managed: {
        enabled: true,
        misconfigured: false,
        resolveHost: async (host) => {
          const key = String(host || '').split(':')[0].trim().toLowerCase();
          const make = contexts[key];
          return make ? make() : { ok: false, status: 404, code: 'unknown-tenant', error: 'unknown host' };
        },
        platform: null,
        resetCache: () => {},
      },
    });
  });

  afterAll(async () => {
    try { await pool?.end(); } catch { /* ignore */ }
    try {
      const admin = new Client({ ...dbConfig, database: dbConfig.maintenanceDb });
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end();
    } catch { /* ignore cleanup failures */ }
  });

  it('login resolves the tenant from Host and issues a relay token bound to the tenant database', async () => {
    const r = await call({ action: 'login', username: 'admin', password: adminPassword });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(typeof r.body.token).toBe('string');
    expect(r.body.user).toMatchObject({ id: adminId, companyId, username: 'admin', role: 'admin' });
    expect(r.body.permissions).toEqual(['core.view', 'settings.create', 'settings.edit', 'ai.use']);
    loginToken = r.body.token;

    const bad = await call({ action: 'login', username: 'admin', password: 'wrong-password' });
    expect(bad.body.success).toBe(false);
    expect(bad.body.token).toBeUndefined();

    const unknownHost = await call({ action: 'login', username: 'admin', password: adminPassword }, 'nope.maghz.test');
    expect(unknownHost.status).toBe(404);
    expect(unknownHost.body.code).toBe('unknown-tenant');
  });

  it('authenticated queries hit the tenant database; client URLs and anonymous calls are refused', async () => {
    const ok = await call({
      action: 'query',
      token: loginToken,
      sql: 'SELECT id, name FROM companies WHERE id = $1',
      params: [companyId],
    });
    expect(ok.status).toBe(200);
    expect(ok.body.success).toBe(true);
    expect(ok.body.rows).toEqual([{ id: companyId, name: 'Integration Co' }]);

    const withUrl = await call({
      action: 'query',
      databaseUrl: dbUrl,
      token: loginToken,
      sql: 'SELECT 1',
      params: [],
    });
    expect(withUrl.status).toBe(400);
    expect(withUrl.body.code).toBe('managed-client-url-forbidden');

    const anonymous = await call({
      action: 'query',
      sql: 'SELECT id FROM companies WHERE id = $1',
      params: [companyId],
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.code).toBe('expired-token');
  });

  it('a token minted for another database is rejected on this host', async () => {
    const otherUrl = dbUrl.replace(`/${dbName}`, `/${dbName}_other`);
    const saved = tenantCtx.dbUrl;
    tenantCtx.dbUrl = otherUrl;
    try {
      const r = await call({
        action: 'query',
        token: loginToken,
        sql: 'SELECT id FROM companies WHERE id = $1',
        params: [companyId],
      });
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('expired-token');
    } finally {
      tenantCtx.dbUrl = saved;
    }
  });

  it('transactions commit real inserts and the users plan limit is enforced server-side', async () => {
    tenantCtx.limits = { users: 2, companies: 2, maxTokensPerRequest: 4096 };
    const insertUser = 'INSERT INTO users (company_id, username, role, is_active) VALUES ($1, $2, $3, true)';

    // 1 admin exists, limit 2 → first insert allowed.
    const first = await call({
      action: 'transaction',
      token: loginToken,
      queries: [{ sql: insertUser, params: [companyId, 'viewer1', 'viewer'] }],
    });
    expect(first.status).toBe(200);
    expect(first.body.success).toBe(true);
    const countAfterFirst = await pool.query('SELECT count(*)::int AS n FROM users');
    expect(countAfterFirst.rows[0].n).toBe(2);

    // At the limit now → the next insert is refused and the table is untouched.
    const second = await call({
      action: 'transaction',
      token: loginToken,
      queries: [{ sql: insertUser, params: [companyId, 'viewer2', 'viewer'] }],
    });
    expect(second.status).toBe(403);
    expect(second.body).toMatchObject({ code: 'plan-limit-reached', limit: 'users', max: 2, current: 2 });
    const countAfterSecond = await pool.query('SELECT count(*)::int AS n FROM users');
    expect(countAfterSecond.rows[0].n).toBe(2);

    // Single-statement query path is gated too.
    const viaQuery = await call({
      action: 'query',
      token: loginToken,
      sql: insertUser,
      params: [companyId, 'viewer3', 'viewer'],
    });
    expect(viaQuery.status).toBe(403);
    expect(viaQuery.body.code).toBe('plan-limit-reached');
    tenantCtx.limits = { users: 10, companies: 2, maxTokensPerRequest: 4096 };
  });

  it('the branches plan limit is enforced on INSERT INTO branches', async () => {
    await pool.query('CREATE TABLE IF NOT EXISTS branches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid, name text, code text, is_active boolean DEFAULT true)');
    const before = await pool.query('SELECT count(*)::int AS n FROM branches');
    const baseN = Number(before.rows[0].n);
    tenantCtx.limits = { users: 10, companies: 2, branches: baseN + 1, maxTokensPerRequest: 4096 };
    const insertBranch = 'INSERT INTO branches (company_id, name, code, is_active) VALUES ($1, $2, $3, true)';
    const first = await call({
      action: 'query',
      token: loginToken,
      sql: insertBranch,
      params: [companyId, 'فرع إضافي', `B${baseN + 1}`],
    });
    expect(first.status).toBe(200);
    expect(first.body.success).toBe(true);

    const blocked = await call({
      action: 'transaction',
      token: loginToken,
      queries: [{ sql: insertBranch, params: [companyId, 'فرع فوق الحد', `B${baseN + 2}`] }],
    });
    expect(blocked.status).toBe(403);
    expect(blocked.body).toMatchObject({ code: 'plan-limit-reached', limit: 'branches', max: baseN + 1, current: baseN + 1 });

    const after = await pool.query('SELECT count(*)::int AS n FROM branches');
    expect(Number(after.rows[0].n)).toBe(baseN + 1);
    tenantCtx.limits = { users: 10, companies: 2, maxTokensPerRequest: 4096 };
  });

  it('the companies plan limit is enforced on INSERT INTO companies', async () => {
    tenantCtx.limits = { users: 10, companies: 1, maxTokensPerRequest: 4096 };
    const insertCompany = 'INSERT INTO companies (name) SELECT $1 WHERE EXISTS (SELECT 1 FROM companies WHERE id = $2)';
    const blocked = await call({
      action: 'query',
      token: loginToken,
      sql: insertCompany,
      params: ['Second Co', companyId],
    });
    expect(blocked.status).toBe(403);
    expect(blocked.body).toMatchObject({ code: 'plan-limit-reached', limit: 'companies', max: 1, current: 1 });

    tenantCtx.limits = { users: 10, companies: 2, maxTokensPerRequest: 4096 };
    const allowed = await call({
      action: 'query',
      token: loginToken,
      sql: insertCompany,
      params: ['Second Co', companyId],
    });
    expect(allowed.status).toBe(200);
    expect(allowed.body.success).toBe(true);
    const count = await pool.query('SELECT count(*)::int AS n FROM companies');
    expect(count.rows[0].n).toBe(2);
  });

  it('suspended tenants can read but every write is refused before reaching PostgreSQL', async () => {
    const select = await call(
      { action: 'query', token: loginToken, sql: 'SELECT id, name FROM companies WHERE id = $1', params: [companyId] },
      HOST_SUSPENDED,
    );
    expect(select.status).toBe(200);
    expect(select.body.rows?.[0]?.name).toBe('Integration Co');

    const write = await call(
      {
        action: 'query',
        token: loginToken,
        sql: 'INSERT INTO users (company_id, username, role, is_active) VALUES ($1, $2, $3, true)',
        params: [companyId, 'sneaky', 'viewer'],
      },
      HOST_SUSPENDED,
    );
    expect(write.status).toBe(403);
    expect(write.body.code).toBe('forbidden-op');
    expect(String(write.body.error)).toMatch(/read-only/i);
    const sneaky = await pool.query("SELECT count(*)::int AS n FROM users WHERE username = 'sneaky'");
    expect(sneaky.rows[0].n).toBe(0);
  });

  it('archived (410) and provisioning (423) tenants are rejected before any SQL', async () => {
    const archived = await call({ action: 'query', token: loginToken, sql: 'SELECT 1', params: [] }, HOST_ARCHIVED);
    expect(archived.status).toBe(410);
    expect(archived.body.code).toBe('tenant-archived');

    const provisioning = await call({ action: 'query', token: loginToken, sql: 'SELECT 1', params: [] }, HOST_PROVISIONING);
    expect(provisioning.status).toBe(423);
    expect(provisioning.body.code).toBe('tenant-provisioning');
  });

  it('platform-owned actions (migrate, bootstrap-users, reset) are blocked', async () => {
    const migrate = await call({ action: 'migrate', token: loginToken });
    expect(migrate.status).toBe(403);
    expect(migrate.body.code).toBe('managed-forbidden');

    const bootstrap = await call({ action: 'bootstrap-users', adminPassword: 'another-pass-1' });
    expect(bootstrap.status).toBe(403);
    expect(bootstrap.body.code).toBe('managed-forbidden');

    const reset = await call({ action: 'reset', confirm: true, username: 'admin', password: adminPassword });
    expect(reset.status).toBe(403);
    expect(reset.body.code).toBe('managed-forbidden');
  });
});
