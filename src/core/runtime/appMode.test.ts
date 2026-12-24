import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ensureRuntimeContext,
  getRuntimeContext,
  isManaged,
  getRuntimeMode,
  isManagedReadOnly,
  managedAllowsApp,
  resetRuntimeContextForTests,
  RuntimeContextError,
} from './appMode';

function jsonResponse(body: unknown, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
  } as unknown as Response;
}

function htmlResponse() {
  return {
    status: 200,
    ok: true,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
    json: async () => { throw new Error('not json'); },
  } as unknown as Response;
}

describe('appMode — runtime context', () => {
  beforeEach(() => {
    resetRuntimeContextForTests();
  });
  afterEach(() => {
    resetRuntimeContextForTests();
  });

  it('defaults to self-hosted when the endpoint is missing (404)', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}, 404)) as unknown as typeof fetch;
    const ctx = await ensureRuntimeContext({ fetchImpl });
    expect(ctx.mode).toBe('selfhosted');
    expect(isManaged()).toBe(false);
    expect(getRuntimeMode()).toBe('selfhosted');
  });

  it('treats a managed 404 (unknown tenant host) as an error, not self-hosted', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ mode: 'managed', error: 'unknown-tenant' }, 404)) as unknown as typeof fetch;
    await expect(ensureRuntimeContext({ fetchImpl })).rejects.toMatchObject({ code: 'http_error' });
    expect(isManaged()).toBe(false);
  });

  it('defaults to self-hosted on static hosts that answer HTML', async () => {
    const fetchImpl = vi.fn(async () => htmlResponse()) as unknown as typeof fetch;
    const ctx = await ensureRuntimeContext({ fetchImpl });
    expect(ctx.mode).toBe('selfhosted');
    expect(isManaged()).toBe(false);
  });

  it('loads a managed context from the server', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      mode: 'managed',
      tenant: { id: 'ten_1', slug: 'acme', status: 'trialing', plan: { id: 'trial', name: 'Trial', trialEndsAt: '2027-01-05T00:00:00Z' } },
      features: { ai: true },
      limits: { users: 2 },
      ai: { models: ['m1'], defaultModel: 'm1' },
      usage: { aiUsedUsd: 0.1, aiAllowanceUsd: 0.5, periodEnd: '2027-01-01T00:00:00Z' },
    })) as unknown as typeof fetch;

    const ctx = await ensureRuntimeContext({ fetchImpl });
    expect(ctx.mode).toBe('managed');
    expect(isManaged()).toBe(true);
    expect(getRuntimeMode()).toBe('managed');
    expect(getRuntimeContext()?.tenant?.slug).toBe('acme');
    expect(managedAllowsApp()).toBe(true);
    expect(isManagedReadOnly()).toBe(false);
  });

  it('memoizes the context (one fetch per session unless forced)', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ mode: 'managed', tenant: { id: 'ten_1', status: 'active' } })) as unknown as typeof fetch;
    await ensureRuntimeContext({ fetchImpl });
    await ensureRuntimeContext({ fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await ensureRuntimeContext({ fetchImpl, force: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rejects an incomplete managed payload (fail-closed)', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ mode: 'managed', tenant: {} })) as unknown as typeof fetch;
    await expect(ensureRuntimeContext({ fetchImpl })).rejects.toBeInstanceOf(RuntimeContextError);
    expect(isManaged()).toBe(false);
  });

  it('maps network failures to an unavailable RuntimeContextError', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('network down'); }) as unknown as typeof fetch;
    await expect(ensureRuntimeContext({ fetchImpl })).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('maps 5xx to http_error', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}, 503)) as unknown as typeof fetch;
    await expect(ensureRuntimeContext({ fetchImpl })).rejects.toMatchObject({ code: 'http_error' });
  });

  it('derives read-only and app-allowed flags from tenant status', async () => {
    const suspended = vi.fn(async () => jsonResponse({
      mode: 'managed',
      tenant: { id: 'ten_1', status: 'suspended', readOnly: true },
    })) as unknown as typeof fetch;
    await ensureRuntimeContext({ fetchImpl: suspended });
    expect(isManagedReadOnly()).toBe(true);
    expect(managedAllowsApp()).toBe(true);

    resetRuntimeContextForTests();
    const provisioning = vi.fn(async () => jsonResponse({
      mode: 'managed',
      tenant: { id: 'ten_1', status: 'provisioning' },
    })) as unknown as typeof fetch;
    await ensureRuntimeContext({ fetchImpl: provisioning });
    expect(managedAllowsApp()).toBe(false);
    expect(isManagedReadOnly()).toBe(false);

    resetRuntimeContextForTests();
    const failedProv = vi.fn(async () => jsonResponse({
      mode: 'managed',
      tenant: { id: 'ten_1', status: 'failed', readOnly: true },
      provisioning: { state: 'failed', failedStep: 'migrate' },
    })) as unknown as typeof fetch;
    await ensureRuntimeContext({ fetchImpl: failedProv });
    expect(managedAllowsApp()).toBe(false);
  });
});
