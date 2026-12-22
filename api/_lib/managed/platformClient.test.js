import { describe, it, expect, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { readManagedConfig } from './config.js';
import { signPlatformRequest, createPlatformClient } from './platformClient.js';

const MANAGED_ENV = {
  APP_MODE: 'managed',
  PLATFORM_URL: 'https://platform.example.com/',
  PLATFORM_SERVICE_TOKEN: 'service-token-0123456789',
  MANAGED_BASE_DOMAIN: '*.maghz.app',
  VERCEL_ENV: 'production',
};

describe('readManagedConfig', () => {
  it('is disabled unless APP_MODE=managed (self-hosted stays untouched)', () => {
    for (const value of [undefined, '', 'selfhosted', 'self-hosted', 'production', 'managed-ish']) {
      const cfg = readManagedConfig({ APP_MODE: value });
      expect(cfg.enabled).toBe(false);
      expect(cfg.misconfigured).toBe(false);
      expect(cfg.missing).toEqual([]);
    }
  });

  it('accepts a complete managed configuration and normalizes fields', () => {
    const cfg = readManagedConfig(MANAGED_ENV);
    expect(cfg.enabled).toBe(true);
    expect(cfg.misconfigured).toBe(false);
    expect(cfg.platformUrl).toBe('https://platform.example.com');
    expect(cfg.baseDomain).toBe('maghz.app');
  });

  it('flags every missing/insecure variable as misconfigured (fail-closed)', () => {
    const cfg = readManagedConfig({ APP_MODE: 'managed', VERCEL_ENV: 'production' });
    expect(cfg.misconfigured).toBe(true);
    expect(cfg.missing).toEqual(expect.arrayContaining(['PLATFORM_URL', 'PLATFORM_SERVICE_TOKEN', 'MANAGED_BASE_DOMAIN']));

    const http = readManagedConfig({ ...MANAGED_ENV, PLATFORM_URL: 'http://platform.example.com' });
    expect(http.misconfigured).toBe(true);
    expect(http.missing).toContain('PLATFORM_URL');

    const shortToken = readManagedConfig({ ...MANAGED_ENV, PLATFORM_SERVICE_TOKEN: 'short' });
    expect(shortToken.missing).toContain('PLATFORM_SERVICE_TOKEN');
  });

  it('allows http only for localhost outside production', () => {
    const local = readManagedConfig({ ...MANAGED_ENV, PLATFORM_URL: 'http://localhost:4000', VERCEL_ENV: 'development', NODE_ENV: 'development' });
    expect(local.misconfigured).toBe(false);
  });
});

describe('signPlatformRequest', () => {
  it('signs METHOD\\npath\\ntimestamp\\nbody with HMAC-SHA256', () => {
    const sig = signPlatformRequest({
      serviceToken: 'tok',
      method: 'post',
      path: '/internal/ai/authorize',
      timestamp: '1700000000000',
      rawBody: '{"a":1}',
    });
    const expected = createHmac('sha256', 'tok')
      .update('POST\n/internal/ai/authorize\n1700000000000\n{"a":1}')
      .digest('hex');
    expect(sig).toBe(expected);
  });
});

describe('createPlatformClient', () => {
  it('sends bearer + timestamp + signature headers and encodes the host query', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ tenant: { id: 'ten_1' }, dbUrl: 'postgres://x' }),
    }));
    const client = createPlatformClient({ env: MANAGED_ENV, fetchImpl, now: () => 1_700_000_000_000 });

    const res = await client.getRuntimeContext('acme.maghz.app');
    expect(res.ok).toBe(true);
    expect(res.data.tenant.id).toBe('ten_1');

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://platform.example.com/internal/runtime/context?host=acme.maghz.app');
    expect(init.method).toBe('GET');
    expect(init.headers.authorization).toBe('Bearer service-token-0123456789');
    expect(init.headers['x-maghz-timestamp']).toBe('1700000000000');
    expect(init.headers['x-maghz-signature']).toBe(signPlatformRequest({
      serviceToken: MANAGED_ENV.PLATFORM_SERVICE_TOKEN,
      method: 'GET',
      path: '/internal/runtime/context?host=acme.maghz.app',
      timestamp: '1700000000000',
      rawBody: '',
    }));
    expect(init.body).toBeUndefined();
  });

  it('signs POST bodies exactly as serialized', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => '{"allowed":true}' }));
    const client = createPlatformClient({ env: MANAGED_ENV, fetchImpl, now: () => 42 });

    const payload = { tenantId: 'ten_1', userId: 'u1', model: 'm1', requestId: 'r1' };
    await client.aiAuthorize(payload);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://platform.example.com/internal/ai/authorize');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify(payload));
    expect(init.headers['x-maghz-signature']).toBe(signPlatformRequest({
      serviceToken: MANAGED_ENV.PLATFORM_SERVICE_TOKEN,
      method: 'POST',
      path: '/internal/ai/authorize',
      timestamp: '42',
      rawBody: JSON.stringify(payload),
    }));
  });

  it('maps network errors and timeouts to typed failures (never throws)', async () => {
    const netFail = createPlatformClient({
      env: MANAGED_ENV,
      fetchImpl: async () => { throw new Error('socket hang up'); },
    });
    expect(await netFail.getRuntimeContext('acme.maghz.app')).toMatchObject({ ok: false, status: 0, error: 'network' });

    const abortFail = createPlatformClient({
      env: MANAGED_ENV,
      fetchImpl: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; },
    });
    expect(await abortFail.getRuntimeContext('acme.maghz.app')).toMatchObject({ ok: false, status: 0, error: 'timeout' });
  });

  it('returns platform-not-configured when env is incomplete', async () => {
    const fetchImpl = vi.fn();
    const client = createPlatformClient({ env: { APP_MODE: 'managed' }, fetchImpl });
    expect(await client.getRuntimeContext('acme.maghz.app')).toMatchObject({ ok: false, status: 0, error: 'platform-not-configured' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
