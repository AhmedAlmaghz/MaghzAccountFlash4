import { describe, it, expect, vi } from 'vitest';
import { createHandoffHandler } from './handoff.js';
import { verifyRelayToken } from '../relayAuth.js';

const ENV = { MAGHZ_RELAY_SECRET: 'test-secret-that-is-long-enough-0123456789' };
const DB_URL = 'postgres://u:p@db.example.com:5432/tenant';
const HOST = 'acme.maghz.app';

function makeRes() {
  const out = { status: 0, body: null, headers: {} };
  return {
    out,
    res: {
      status(code) { out.status = code; return { json(b) { out.body = b; } }; },
      setHeader(k, v) { out.headers[k] = v; },
    },
  };
}

function tenantCtx(overrides = {}) {
  return {
    ok: true,
    host: HOST,
    dbUrl: DB_URL,
    tenant: { id: 'ten_1', slug: 'acme', status: 'active', readOnly: false, plan: null },
    readOnly: false,
    features: { handoffSso: true },
    limits: {},
    ai: {},
    usage: null,
    branding: {},
    platform: {},
    ...overrides,
  };
}

function makePool({ user = null, permissions = ['core.view', 'ai.use'] } = {}) {
  const log = [];
  const pool = {
    query: vi.fn(async (sql, params = []) => {
      log.push({ sql, params });
      if (/FROM users WHERE lower\(email\)/i.test(sql)) return { rows: user ? [user] : [] };
      if (/FROM roles WHERE name/i.test(sql)) {
        return { rows: [{ id: 'role-1', permissions }] };
      }
      return { rows: [{ id: 'row-1' }], rowCount: 1 };
    }),
    end: vi.fn(async () => {}),
    __log: log,
  };
  return pool;
}

function setup({ ctx = tenantCtx(), verified = { ok: true, status: 200, data: { valid: true, email: 'Owner@Acme.test' } }, user, permissions, runtime: rtOverrides = {}, env = ENV, pool } = {}) {
  const fakePool = pool || makePool({ user, permissions });
  const verifyHandoff = vi.fn(async () => verified);
  const resolveHost = vi.fn(async () => ctx);
  const runtime = {
    enabled: true,
    misconfigured: false,
    resolveHost,
    platform: { verifyHandoff },
    ...rtOverrides,
  };
  const handler = createHandoffHandler({
    env,
    runtime,
    now: () => 1_700_000_000_000,
    poolFactory: () => fakePool,
  });
  return { handler, verifyHandoff, resolveHost, pool: fakePool };
}

async function call(handler, body, { method = 'POST', host = HOST } = {}) {
  const { res, out } = makeRes();
  await handler.handle({ method, body, headers: { host } }, res);
  return out;
}

const ACTIVE_USER = {
  id: '00000000-0000-0000-0000-000000000099',
  company_id: '00000000-0000-0000-0000-000000000001',
  username: 'owner',
  email: 'owner@acme.test',
  full_name: 'Owner',
  phone: null,
  photo_url: null,
  role: 'admin',
  branch_id: null,
  is_active: true,
};

describe('handoff SSO handler', () => {
  it('rejects non-POST methods', async () => {
    const { handler } = setup();
    const out = await call(handler, {}, { method: 'GET' });
    expect(out.status).toBe(405);
    expect(out.body.code).toBe('method-not-allowed');
  });

  it('answers 404 when managed mode is disabled (self-hosted)', async () => {
    const { handler } = setup({ runtime: { enabled: false, misconfigured: false } });
    const out = await call(handler, { token: 't' });
    expect(out.status).toBe(404);
    expect(out.body.code).toBe('not-managed');
  });

  it('answers 503 when managed mode is misconfigured', async () => {
    const { handler } = setup({ runtime: { enabled: true, misconfigured: true } });
    const out = await call(handler, { token: 't' });
    expect(out.status).toBe(503);
    expect(out.body.code).toBe('platform-unavailable');
  });

  it('requires a token in the body', async () => {
    const { handler } = setup();
    const out = await call(handler, {});
    expect(out.status).toBe(400);
    expect(out.body.code).toBe('bad-request');
  });

  it('blocks provisioning and archived tenants before verification', async () => {
    const { handler, verifyHandoff } = setup({ ctx: tenantCtx({ tenant: { id: 't', status: 'provisioning' } }) });
    let out = await call(handler, { token: 't' });
    expect(out.status).toBe(423);
    expect(verifyHandoff).not.toHaveBeenCalled();

    const archived = setup({ ctx: tenantCtx({ tenant: { id: 't', status: 'archived' } }) });
    out = await call(archived.handler, { token: 't' });
    expect(out.status).toBe(410);
    expect(archived.verifyHandoff).not.toHaveBeenCalled();
  });

  it('refuses when the plan does not include handoffSso', async () => {
    const { handler, verifyHandoff } = setup({ ctx: tenantCtx({ features: {} }) });
    const out = await call(handler, { token: 't' });
    expect(out.status).toBe(403);
    expect(out.body.code).toBe('handoff-disabled');
    expect(verifyHandoff).not.toHaveBeenCalled();
  });

  it('returns 503 when the platform is unreachable', async () => {
    const { handler } = setup({ verified: { ok: false, status: 0, error: 'timeout', data: null } });
    const out = await call(handler, { token: 't' });
    expect(out.status).toBe(503);
    expect(out.body.code).toBe('platform-unavailable');
  });

  it('maps a platform 401 to invalid-handoff', async () => {
    const { handler } = setup({ verified: { ok: false, status: 401, data: { error: 'expired' } } });
    const out = await call(handler, { token: 't' });
    expect(out.status).toBe(401);
    expect(out.body.code).toBe('invalid-handoff');
  });

  it('rejects a verified response without an email', async () => {
    const { handler } = setup({ verified: { ok: true, status: 200, data: { valid: true } } });
    const out = await call(handler, { token: 't' });
    expect(out.status).toBe(401);
    expect(out.body.code).toBe('invalid-handoff');
  });

  it('issues a relay JWT bound to the tenant DB for the active user', async () => {
    const { handler, pool } = setup({ user: ACTIVE_USER });
    const out = await call(handler, { token: 'handoff-token' });
    expect(out.status).toBe(200);
    expect(out.body.success).toBe(true);
    expect(out.body.user).toMatchObject({
      id: ACTIVE_USER.id,
      companyId: ACTIVE_USER.company_id,
      username: 'owner',
      email: 'owner@acme.test',
      role: 'admin',
      roleId: 'role-1',
    });
    expect(out.body.permissions).toEqual(['core.view', 'ai.use']);

    const checked = verifyRelayToken(out.body.token, DB_URL, ENV, 1_700_000_000_000);
    expect(checked.ok).toBe(true);
    expect(checked.session.user).toMatchObject({
      id: ACTIVE_USER.id,
      companyId: ACTIVE_USER.company_id,
      role: 'admin',
    });
    expect(checked.session.permissions).toEqual(['core.view', 'ai.use']);
    // Lookup is case-insensitive on email and the pool is always closed.
    const lookup = pool.__log.find((q) => /FROM users WHERE lower\(email\)/i.test(q.sql));
    expect(lookup.params).toEqual(['owner@acme.test']);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('rejects a handoff token minted for another tenant', async () => {
    const { handler, pool } = setup({
      verified: { ok: true, status: 200, data: { valid: true, email: 'owner@acme.test', tenantId: 'ten_other' } },
      user: ACTIVE_USER,
    });
    const out = await call(handler, { token: 'handoff-token' });
    expect(out.status).toBe(401);
    expect(out.body.code).toBe('invalid-handoff');
    // The foreign token is rejected before any tenant database is touched.
    expect(pool.query).not.toHaveBeenCalled();
    expect(pool.end).not.toHaveBeenCalled();
  });

  it('rejects when no active user matches the email', async () => {
    const { handler, pool } = setup({ user: null });
    const out = await call(handler, { token: 'handoff-token' });
    expect(out.status).toBe(401);
    expect(out.body.code).toBe('user-not-found');
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('rejects an inactive user', async () => {
    const { handler } = setup({ user: { ...ACTIVE_USER, is_active: false } });
    const out = await call(handler, { token: 'handoff-token' });
    expect(out.status).toBe(401);
    expect(out.body.code).toBe('user-not-found');
  });

  it('answers 500 when the relay secret is ephemeral', async () => {
    const { handler, verifyHandoff } = setup({ env: {}, user: ACTIVE_USER });
    const out = await call(handler, { token: 'handoff-token' });
    expect(out.status).toBe(500);
    expect(out.body.code).toBe('unavailable');
    expect(verifyHandoff).not.toHaveBeenCalled();
  });

  it('allows suspended tenants (read-only session)', async () => {
    const { handler } = setup({
      ctx: tenantCtx({ tenant: { id: 'ten_1', status: 'suspended', readOnly: true }, readOnly: true }),
      user: ACTIVE_USER,
    });
    const out = await call(handler, { token: 'handoff-token' });
    expect(out.status).toBe(200);
    expect(out.body.success).toBe(true);
  });
});
