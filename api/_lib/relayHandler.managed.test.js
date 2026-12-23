import { describe, it, expect } from 'vitest';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { createRelayHandler } from './relayHandler.js';
import { issueRelayToken } from './relayAuth.js';

const ENV = { MAGHZ_RELAY_SECRET: 'test-secret-that-is-long-enough-0123456789', ALLOW_PRIVATE_DB: '1' };
const DB_URL = 'postgres://u:p@db.example.com:5432/tenant';
const CID = '00000000-0000-0000-0000-000000000001';
const UID = '00000000-0000-0000-0000-000000000099';
const HOST = 'acme.maghz.app';

function hashPw(pw) {
  const salt = randomBytes(16).toString('hex');
  return `pbkdf2:100000:${salt}:${pbkdf2Sync(pw, salt, 100000, 32, 'sha256').toString('hex')}`;
}

function makeFake({ users = [], counts = {} } = {}) {
  const log = [];
  const pool = {
    query: async (sql, params = []) => {
      log.push({ sql, params });
      if (/count\(\*\).*FROM users/i.test(sql)) return { rows: [{ n: counts.users ?? 0 }] };
      if (/count\(\*\).*FROM companies/i.test(sql)) return { rows: [{ n: counts.companies ?? 0 }] };
      if (/FROM users WHERE username/i.test(sql)) return { rows: users };
      if (/FROM roles WHERE name/i.test(sql)) return { rows: [] };
      return { rows: [{ id: 'row-1' }], rowCount: 1 };
    },
    connect: async () => ({
      query: async (sql, params = []) => {
        log.push({ sql, params });
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
        return pool.query(sql, params);
      },
      release: () => {},
    }),
    end: async () => {},
    __log: log,
  };
  return pool;
}

function tenantCtx(overrides = {}) {
  return {
    ok: true,
    host: HOST,
    dbUrl: DB_URL,
    tenant: { id: 'ten_1', slug: 'acme', status: 'active', readOnly: false, plan: null },
    readOnly: false,
    features: {},
    limits: {},
    ai: {},
    usage: null,
    branding: {},
    platform: {},
    ...overrides,
  };
}

function handlerWith({ fake = makeFake(), ctx = tenantCtx(), misconfigured = false, env = ENV } = {}) {  const targets = [];
  const handler = createRelayHandler({
    env,
    pgPool: (parsed) => {
      targets.push(parsed.host);
      return fake;
    },
    dnsLookup: async () => ['93.184.216.34'],
    readMigrations: async () => [],
    managed: {
      enabled: true,
      misconfigured,
      resolveHost: async (host) => (typeof ctx === 'function' ? ctx(host) : ctx),
      platform: null,
      resetCache: () => {},
    },
  });
  return { handler, targets, fake };
}

function token() {
  return issueRelayToken(
    { databaseUrl: DB_URL, userId: UID, companyId: CID, role: 'admin', permissions: [] },
    ENV, Date.now(),
  );
}

function call(handler, body, headers = { host: HOST }) {
  return handler.handle({ method: 'POST', body, headers, clientIp: '1.1.1.1' });
}

describe('relayHandler — managed mode gate', () => {
  it('reports managed mode in health', async () => {
    const { handler } = handlerWith();
    const r = await handler.handle({ method: 'GET', body: {}, headers: { host: HOST }, clientIp: '1.1.1.1' });
    expect(r.status).toBe(200);
    expect(r.body.mode).toBe('managed');
  });

  it('fails closed when managed mode is misconfigured', async () => {
    const { handler } = handlerWith({ misconfigured: true });
    const r = await call(handler, { action: 'query', sql: 'SELECT 1', params: [] });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('platform-unavailable');
  });

  it('propagates resolver failures (unknown host 404 / platform down 503)', async () => {
    const unknown = handlerWith({ ctx: { ok: false, status: 404, code: 'unknown-tenant', error: 'unknown host' } });
    expect(await call(unknown.handler, { action: 'login', username: 'a', password: 'b' })).toMatchObject({ status: 404 });
    const down = handlerWith({ ctx: { ok: false, status: 503, code: 'platform-unavailable', error: 'down' } });
    expect(await call(down.handler, { action: 'login', username: 'a', password: 'b' })).toMatchObject({ status: 503 });
  });

  it('rejects a client-supplied databaseUrl with 400 managed-client-url-forbidden', async () => {
    const { handler } = handlerWith();
    const r = await call(handler, { action: 'query', databaseUrl: DB_URL, sql: 'SELECT 1', params: [] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('managed-client-url-forbidden');
  });

  it('blocks migrate, bootstrap-users and (by default) reset', async () => {
    const { handler } = handlerWith();
    expect((await call(handler, { action: 'migrate' })).body.code).toBe('managed-forbidden');
    expect((await call(handler, { action: 'bootstrap-users', adminPassword: 'x'.repeat(10) })).status).toBe(403);
    const reset = await call(handler, { action: 'reset', confirm: true, username: 'admin', password: 'x' });
    expect(reset.status).toBe(403);
    expect(reset.body.code).toBe('managed-forbidden');
  });

  it('rejects provisioning (423) and archived (410) tenants before any SQL', async () => {
    const prov = handlerWith({ ctx: tenantCtx({ tenant: { id: 'ten_1', status: 'provisioning', readOnly: false } }) });
    const r1 = await call(prov.handler, { action: 'query', sql: 'SELECT 1', params: [] });
    expect(r1.status).toBe(423);
    expect(r1.body.code).toBe('tenant-provisioning');

    const arch = handlerWith({ ctx: tenantCtx({ tenant: { id: 'ten_1', status: 'archived', readOnly: false } }) });
    const r2 = await call(arch.handler, { action: 'query', sql: 'SELECT 1', params: [] });
    expect(r2.status).toBe(410);
    expect(r2.body.code).toBe('tenant-archived');
  });

  it('resolves the tenant database server-side for login (no URL from the client)', async () => {
    const fake = makeFake({
      users: [{ id: UID, company_id: CID, username: 'admin', password_hash: hashPw('admin1234'), role: 'admin', is_active: true }],
    });
    const { handler, targets } = handlerWith({ fake });
    const r = await call(handler, { action: 'login', username: 'admin', password: 'admin1234' });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(typeof r.body.token).toBe('string');
    expect(targets).toContain('db.example.com');
  });

  it('disables the fresh-database bypass in managed mode (no token → 401)', async () => {
    const fake = makeFake();
    const { handler } = handlerWith({ fake });
    const r = await call(handler, { action: 'query', sql: 'SELECT * FROM products WHERE company_id = $1', params: [CID] });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('expired-token');
  });

  it('runs an authenticated query against the resolved tenant database', async () => {
    const fake = makeFake();
    const { handler, targets } = handlerWith({ fake });
    const r = await call(handler, {
      action: 'query',
      token: token(),
      sql: 'SELECT * FROM products WHERE company_id = $1',
      params: [CID],
    });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(targets).toContain('db.example.com');
  });

  it('enforces read-only for suspended tenants: SELECT passes, writes are refused', async () => {
    const suspended = tenantCtx({
      tenant: { id: 'ten_1', status: 'suspended', readOnly: true },
      readOnly: true,
    });
    const { handler } = handlerWith({ ctx: suspended });

    const select = await call(handler, {
      action: 'query',
      token: token(),
      sql: 'SELECT * FROM products WHERE company_id = $1',
      params: [CID],
    });
    expect(select.status).toBe(200);

    const write = await call(handler, {
      action: 'query',
      token: token(),
      sql: 'INSERT INTO products (id, company_id) VALUES ($1, $2)',
      params: ['p1', CID],
    });
    expect(write.status).toBe(403);
    expect(write.body.code).toBe('forbidden-op');
    expect(String(write.body.error)).toMatch(/read-only/i);
  });
});

describe('relayHandler — managed plan limits (Phase D)', () => {
  const INSERT_USER = 'INSERT INTO users (company_id, username, role, is_active) VALUES ($1, $2, $3, true)';
  const INSERT_COMPANY = 'INSERT INTO companies (name) SELECT $1 WHERE EXISTS (SELECT 1 FROM companies WHERE id = $2)';

  it('rejects a user INSERT at the plan limit with 403 plan-limit-reached (no statement executed)', async () => {
    const fake = makeFake({ counts: { users: 2 } });
    const { handler } = handlerWith({ fake, ctx: tenantCtx({ limits: { users: 2, companies: 5 } }) });
    const r = await call(handler, {
      action: 'query',
      token: token(),
      sql: INSERT_USER,
      params: [CID, 'new-user', 'viewer'],
    });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({
      success: false,
      code: 'plan-limit-reached',
      limit: 'users',
      max: 2,
      current: 2,
    });
    expect(fake.__log.some((q) => /INSERT INTO users/i.test(q.sql))).toBe(false);
  });

  it('allows the INSERT while the tenant is still under the limit', async () => {
    const fake = makeFake({ counts: { users: 1 } });
    const { handler } = handlerWith({ fake, ctx: tenantCtx({ limits: { users: 2 } }) });
    const r = await call(handler, {
      action: 'query',
      token: token(),
      sql: INSERT_USER,
      params: [CID, 'new-user', 'viewer'],
    });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(fake.__log.some((q) => /INSERT INTO users/i.test(q.sql))).toBe(true);
  });

  it('counts every INSERT in the batch (two inserts with one slot left is rejected)', async () => {
    const fake = makeFake({ counts: { users: 1 } });
    const { handler } = handlerWith({ fake, ctx: tenantCtx({ limits: { users: 2 } }) });
    const r = await call(handler, {
      action: 'transaction',
      token: token(),
      queries: [
        { sql: INSERT_USER, params: [CID, 'u1', 'viewer'] },
        { sql: INSERT_USER, params: [CID, 'u2', 'viewer'] },
      ],
    });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('plan-limit-reached');
    expect(fake.__log.some((q) => /INSERT INTO users/i.test(q.sql))).toBe(false);
  });

  it('enforces the companies limit inside a transaction and rolls back', async () => {
    const fake = makeFake({ counts: { companies: 2 } });
    const { handler } = handlerWith({ fake, ctx: tenantCtx({ limits: { users: 10, companies: 2 } }) });
    const r = await call(handler, {
      action: 'transaction',
      token: token(),
      queries: [{ sql: INSERT_COMPANY, params: ['New Co', CID] }],
    });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'plan-limit-reached', limit: 'companies', max: 2, current: 2 });
    expect(fake.__log.some((q) => q.sql === 'ROLLBACK')).toBe(true);
    expect(fake.__log.some((q) => /INSERT INTO companies/i.test(q.sql))).toBe(false);
  });

  it('does not apply limits when the plan omits them (or in self-hosted mode)', async () => {
    const fake = makeFake({ counts: { users: 999 } });
    const { handler } = handlerWith({ fake, ctx: tenantCtx({ limits: {} }) });
    const managed = await call(handler, {
      action: 'query',
      token: token(),
      sql: INSERT_USER,
      params: [CID, 'new-user', 'viewer'],
    });
    expect(managed.status).toBe(200);

    // Self-hosted: no managed context at all → no limit check query runs.
    const selfHosted = createRelayHandler({
      env: ENV,
      pgPool: () => fake,
      dnsLookup: async () => ['93.184.216.34'],
      readMigrations: async () => [],
    });
    fake.__log.length = 0;
    const r = await selfHosted.handle({
      method: 'POST',
      body: { action: 'query', databaseUrl: DB_URL, token: token(), sql: INSERT_USER, params: [CID, 'u3', 'viewer'] },
      headers: {},
      clientIp: '1.1.1.1',
    });
    expect(r.status).toBe(200);
    expect(fake.__log.some((q) => /count\(\*\)/i.test(q.sql))).toBe(false);
  });

  it('fails closed with 500 limit-check-failed when the count cannot run', async () => {
    const fake = makeFake({ counts: { users: 0 } });
    const originalQuery = fake.query;
    fake.query = async (sql, params) => {
      if (/count\(\*\)/i.test(sql)) throw new Error('permission denied');
      return originalQuery(sql, params);
    };
    const { handler } = handlerWith({ fake, ctx: tenantCtx({ limits: { users: 5 } }) });
    const r = await call(handler, {
      action: 'query',
      token: token(),
      sql: INSERT_USER,
      params: [CID, 'new-user', 'viewer'],
    });
    expect(r.status).toBe(500);
    expect(r.body.code).toBe('limit-check-failed');
  });
});
