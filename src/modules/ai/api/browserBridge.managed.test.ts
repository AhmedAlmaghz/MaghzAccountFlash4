import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { browserAiBridge, resetAiRateLimiterForTests } from '@/modules/ai/api/browserBridge';
import { setRelayToken, clearRelayToken } from '@/core/database/relayClient';
import { setRuntimeContextForTests, resetRuntimeContextForTests } from '@/core/runtime/appMode';
import { useAuthStore } from '@/modules/auth/store';

const COMPANY_ID = '00000000-0000-0000-0000-000000000001';
const USER_ID = '00000000-0000-0000-0000-000000000099';
const JWT = 'managed-relay-jwt';

function managedContext(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'managed' as const,
    tenant: { id: 'ten_1', slug: 'acme', status: 'active' },
    features: { ai: true },
    limits: { maxTokensPerRequest: 2048 },
    ai: { models: ['m1', 'm2'], defaultModel: 'm1' },
    usage: { aiUsedUsd: 0.1, aiAllowanceUsd: 0.5, periodEnd: '2027-01-01T00:00:00Z' },
    ...overrides,
  };
}

describe('browser AI bridge — managed mode', () => {
  beforeEach(() => {
    localStorage.clear();
    resetAiRateLimiterForTests();
    setRuntimeContextForTests(managedContext());
    setRelayToken(JWT);
    useAuthStore.getState().login(
      { id: USER_ID, companyId: COMPANY_ID, username: 'admin', email: 'a@b.c', role: 'admin', isActive: true },
      [],
    );
  });

  afterEach(() => {
    clearRelayToken();
    resetRuntimeContextForTests();
    vi.unstubAllGlobals();
  });

  it('getConfig returns the managed plan view — no provider key, no URL, allowed models + wallet', async () => {
    const res = await browserAiBridge.getConfig(COMPANY_ID);
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      managed: true,
      provider: 'managed',
      model: 'm1',
      enabled: true,
      hasApiKey: true,
      maskedKey: null,
      keySource: 'managed',
      keyStorage: 'session',
      hasFallbackKey: false,
      allowedModels: ['m1', 'm2'],
      usage: { usedUsd: 0.1, allowanceUsd: 0.5, periodEnd: '2027-01-01T00:00:00Z' },
    });
    expect(res.data?.baseUrl).toBe(`${window.location.origin}/api/ai`);
    expect(res.data?.baseUrl).not.toContain('generativelanguage');
  });

  it('getConfig reports AI disabled when the plan disables it', async () => {
    setRuntimeContextForTests(managedContext({ features: { ai: false } }));
    const res = await browserAiBridge.getConfig(COMPANY_ID);
    expect(res.success).toBe(true);
    expect(res.data?.enabled).toBe(false);
  });

  it('saveConfig is locked for provider/key fields', async () => {
    const res = await browserAiBridge.saveConfig({ companyId: COMPANY_ID, provider: 'openai' });
    expect(res).toEqual({ success: false, error: 'managed-locked' });

    const keyRes = await browserAiBridge.saveConfig({ companyId: COMPANY_ID, apiKey: 'sk-x' });
    expect(keyRes).toEqual({ success: false, error: 'managed-locked' });
  });

  it('saveConfig accepts an allowed default model and rejects a disallowed one', async () => {
    const ok = await browserAiBridge.saveConfig({ companyId: COMPANY_ID, model: 'm2' });
    expect(ok.success).toBe(true);
    expect((await browserAiBridge.getConfig(COMPANY_ID)).data?.model).toBe('m2');

    const bad = await browserAiBridge.saveConfig({ companyId: COMPANY_ID, model: 'not-in-plan' });
    expect(bad.success).toBe(false);
    expect((await browserAiBridge.getConfig(COMPANY_ID)).data?.model).toBe('m2');
  });

  it('listModels calls the managed gateway endpoint with the relay session JWT', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ object: 'list', data: [{ id: 'm1' }, { id: 'm2' }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await browserAiBridge.listModels({ companyId: COMPANY_ID });
    expect(res).toEqual({ success: true, data: ['m1', 'm2'] });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${window.location.origin}/api/ai/models`);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${JWT}`);
  });

  it('complete forwards to the same-origin proxy with the JWT and the plan model', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({
        choices: [{ message: { content: 'مرحباً' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await browserAiBridge.complete({
      companyId: COMPANY_ID,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.success).toBe(true);
    expect(res.data?.content).toBe('مرحباً');

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${window.location.origin}/api/ai/chat/completions`);
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${JWT}`);
    expect(headers['X-Maghz-Mode']).toBe('managed');
    const body = JSON.parse(String(init.body)) as { model?: string };
    expect(body.model).toBe('m1');
  });

  it('complete surfaces the proxy Arabic quota error verbatim', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 402,
      headers: { get: () => null },
      text: async () => JSON.stringify({ error: { type: 'quota_exceeded', message: 'نفد رصيد الذكاء الاصطناعي' } }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await browserAiBridge.complete({
      companyId: COMPANY_ID,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.success).toBe(false);
    expect(res.error).toBe('نفد رصيد الذكاء الاصطناعي');
  });

  it('complete fails without a session token instead of calling the network', async () => {
    clearRelayToken();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = await browserAiBridge.complete({
      companyId: COMPANY_ID,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
