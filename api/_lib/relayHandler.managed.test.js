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

function makeFake({ users = [] } = {}) {
  const log = [];
  const pool = {
    query: async (sql, params = []) => {
      log.push({ sql, params });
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

function handlerWith({ fake = makeFake(), ctx = tenantCtx(), misconfigured = false, env = ENV } = {}) {
  const targets = [];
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
