import { describe, it, expect, vi } from 'vitest';
import {
  normalizeHost,
  isValidHost,
  publicRuntimeContext,
  createTenantResolver,
} from './tenantResolver.js';

const HOST = 'acme.maghz.app';
const DB_URL = 'postgres://u:p@db.example.com:5432/tenant';

function platformReturning(payload, calls = []) {
  return {
    getRuntimeContext: vi.fn(async (host) => {
      calls.push(host);
      if (typeof payload === 'function') return payload(host);
      return payload;
    }),
  };
}

const OK_PAYLOAD = {
  ok: true,
  status: 200,
  data: {
    tenant: { id: 'ten_1', slug: 'acme', name: 'Acme', status: 'active', plan: { id: 'trial', name: 'Trial' } },
    dbUrl: DB_URL,
    features: { ai: true },
    limits: { users: 2 },
    ai: { models: ['m1'] },
  },
};

describe('tenantResolver — host normalization and validation', () => {
  it('normalizes case, port, trailing dot and array headers', () => {
    expect(normalizeHost('ACME.Maghz.App:443')).toBe('acme.maghz.app');
    expect(normalizeHost(['acme.maghz.app:3000', 'other'])).toBe('acme.maghz.app');
    expect(normalizeHost('acme.maghz.app.')).toBe('acme.maghz.app');
    expect(normalizeHost('')).toBe('');
    expect(normalizeHost(undefined)).toBe('');
  });

  it('rejects invalid host shapes', () => {
    expect(isValidHost('acme.maghz.app')).toBe(true);
    expect(isValidHost('localhost')).toBe(true);
    expect(isValidHost('')).toBe(false);
    expect(isValidHost('bad host')).toBe(false);
    expect(isValidHost('a..b')).toBe(false);
    expect(isValidHost('-bad.example.com')).toBe(false);
  });
});

describe('tenantResolver — resolution', () => {
  it('resolves a host to the tenant context and strips secrets from the public projection', async () => {
    const resolver = createTenantResolver({ env: {}, platform: platformReturning(OK_PAYLOAD) });
    const ctx = await resolver.resolve(HOST);
    expect(ctx.ok).toBe(true);
    expect(ctx.tenant.id).toBe('ten_1');
    expect(ctx.dbUrl).toBe(DB_URL);
    expect(ctx.readOnly).toBe(false);

    const pub = publicRuntimeContext(ctx);
    expect(pub.mode).toBe('managed');
    expect(pub.tenant.slug).toBe('acme');
    expect(JSON.stringify(pub)).not.toContain(DB_URL);
    expect('dbUrl' in pub).toBe(false);
  });

  it('returns 400 for a missing/invalid host without calling the platform', async () => {
    const platform = platformReturning(OK_PAYLOAD);
    const resolver = createTenantResolver({ env: {}, platform });
    const res = await resolver.resolve('');
    expect(res).toMatchObject({ ok: false, status: 400, code: 'bad-host' });
    expect(platform.getRuntimeContext).not.toHaveBeenCalled();
  });

  it('caches positive results for the TTL and dedupes concurrent lookups', async () => {
    let now = 1_000;
    const platform = platformReturning(OK_PAYLOAD);
    const resolver = createTenantResolver({ env: {}, platform, now: () => now, cacheTtlMs: 60_000 });

    const [a, b] = await Promise.all([resolver.resolve(HOST), resolver.resolve(HOST)]);
    expect(a.ok && b.ok).toBe(true);
    expect(platform.getRuntimeContext).toHaveBeenCalledTimes(1);

    now += 30_000;
    await resolver.resolve(HOST);
    expect(platform.getRuntimeContext).toHaveBeenCalledTimes(1);

    now += 31_000;
    await resolver.resolve(HOST);
    expect(platform.getRuntimeContext).toHaveBeenCalledTimes(2);
  });

  it('maps platform 404/410 to unknown-tenant and caches the negative result briefly', async () => {
    let now = 1_000;
    const platform = platformReturning({ ok: false, status: 404, data: null });
    const resolver = createTenantResolver({ env: {}, platform, now: () => now, negativeTtlMs: 10_000 });

    const first = await resolver.resolve(HOST);
    expect(first).toMatchObject({ ok: false, status: 404, code: 'unknown-tenant' });

    now += 5_000;
    await resolver.resolve(HOST);
    expect(platform.getRuntimeContext).toHaveBeenCalledTimes(1);

    now += 6_000;
    await resolver.resolve(HOST);
    expect(platform.getRuntimeContext).toHaveBeenCalledTimes(2);
  });

  it('fails closed with 503 platform-unavailable when the platform is down', async () => {
    const platform = platformReturning({ ok: false, status: 500, data: null });
    const resolver = createTenantResolver({ env: {}, platform });
    expect(await resolver.resolve(HOST)).toMatchObject({ ok: false, status: 503, code: 'platform-unavailable' });

    const throwing = createTenantResolver({
      env: {},
      platform: { getRuntimeContext: vi.fn(async () => { throw new Error('boom'); }) },
    });
    expect(await throwing.resolve(HOST)).toMatchObject({ ok: false, status: 503, code: 'platform-unavailable' });
  });

  it('rejects an incomplete platform response (missing tenant id or dbUrl)', async () => {
    const resolver = createTenantResolver({
      env: {},
      platform: platformReturning({ ok: true, status: 200, data: { tenant: { id: 'ten_1' } } }),
    });
    expect(await resolver.resolve(HOST)).toMatchObject({ ok: false, status: 502, code: 'platform-bad-response' });
  });

  it('marks suspended tenants read-only', async () => {
    const payload = {
      ...OK_PAYLOAD,
      data: { ...OK_PAYLOAD.data, tenant: { ...OK_PAYLOAD.data.tenant, status: 'suspended' } },
    };
    const resolver = createTenantResolver({ env: {}, platform: platformReturning(payload) });
    const ctx = await resolver.resolve(HOST);
    expect(ctx.ok).toBe(true);
    expect(ctx.readOnly).toBe(true);
    expect(ctx.tenant.readOnly).toBe(true);
  });
});
