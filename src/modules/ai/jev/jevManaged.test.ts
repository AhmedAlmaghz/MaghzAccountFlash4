import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  state: {
    managed: true,
    ctx: {
      mode: 'managed',
      features: { jev: true, ai: true } as Record<string, boolean>,
      tenant: { id: 't1', status: 'active' },
    },
    token: 'relay-jwt-token' as string | null,
  },
  dbQuery: vi.fn(),
  systemOne: vi.fn(),
}));

vi.mock('@/core/runtime/appMode', () => ({
  isManaged: vi.fn(() => h.state.managed),
  getRuntimeContext: vi.fn(() => h.state.ctx),
}));
vi.mock('@/core/database/relayClient', () => ({
  getRelayToken: vi.fn(() => h.state.token),
}));
vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(async () => ({ query: h.dbQuery })),
  isElectronPg: vi.fn(() => false),
}));
vi.mock('@typesafe-ai/sdk', () => ({
  TypeSafeClient: vi.fn(function (this: unknown) {
    return { systemOne: h.systemOne };
  }),
}));

import { getJevConfig, setJevSetting, JEV_DEFAULT_BASE_URL, JEV_DEFAULT_MODEL } from './jevConfig';
import { getJevResolvedConfig, jevSystemOne } from './jevClient';
import { getLastJevError, getLastJevTransport } from './jevMetrics';

const QUESTIONS = { q: { type: 'noul', instructions: 'Is it?' } } as never;

describe('JEV in managed hosting mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.state.managed = true;
    h.state.token = 'relay-jwt-token';
    h.state.ctx.features = { jev: true, ai: true };
    delete (window as unknown as Record<string, unknown>).electronAI;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('derives config from runtime features + relay JWT without touching the settings table', async () => {
    const cfg = await getJevConfig('company-1');
    expect(cfg.enabled).toBe(true);
    expect(cfg.apiKey).toBe('relay-jwt-token');
    expect(cfg.baseUrl).toBe(JEV_DEFAULT_BASE_URL);
    expect(cfg.model).toBe(JEV_DEFAULT_MODEL);
    expect(h.dbQuery).not.toHaveBeenCalled();
  });

  it('stays disabled when the plan does not include JEV', async () => {
    h.state.ctx.features = { jev: false, ai: true };
    const cfg = await getJevConfig('company-1');
    expect(cfg.enabled).toBe(false);
    expect(await getJevResolvedConfig('company-1')).toBeNull();
  });

  it('stays disabled when AI is switched off for the tenant', async () => {
    h.state.ctx.features = { jev: true, ai: false };
    const cfg = await getJevConfig('company-1');
    expect(cfg.enabled).toBe(false);
  });

  it('refuses to persist or revoke JEV keys in managed mode', async () => {
    const res = await setJevSetting('company-1', 'ai.jev_api_key', 'ts_test');
    expect(res).toEqual({ success: false, error: 'managed-locked' });
    expect(h.dbQuery).not.toHaveBeenCalled();
  });

  it('presents the relay session JWT to /api/jev-systemone and never calls the direct SDK', async () => {
    const relayData = {
      model: 'jev-1.13.0',
      answers: { q: { type: 'noul', noul: 0.8 } },
      usage: { input_tokens: 12, output_tokens: 0 },
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => relayData,
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await jevSystemOne('company-1', { state: 'x', questions: QUESTIONS }, { label: 't-managed' });
    expect(res).toMatchObject({ model: 'jev-1.13.0' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/jev-systemone');
    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string>; body: string };
    expect(init.headers['X-Maghz-Mode']).toBe('managed');
    expect(JSON.parse(init.body)).toMatchObject({ model: JEV_DEFAULT_MODEL, apiKey: 'relay-jwt-token' });
    expect(h.systemOne).not.toHaveBeenCalled();
    expect(getLastJevTransport()?.via).toBe('relay');
  });

  it('ignores a client key override in managed mode', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ model: 'jev-1.13.0', answers: { q: { type: 'noul', noul: 0.5 } }, usage: {} }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await jevSystemOne(
      'company-1',
      { state: 'x', questions: QUESTIONS },
      { label: 't-override', keyOverride: 'user-supplied-key' },
    );
    const init = fetchMock.mock.calls[0][1] as { body: string };
    expect(JSON.parse(init.body).apiKey).toBe('relay-jwt-token');
  });

  it('returns null and surfaces the server error when the relay rejects (no direct fallback)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 402,
      headers: { get: () => 'application/json' },
      json: async () => ({ success: false, error: 'quota exceeded' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await jevSystemOne('company-1', { state: 'x', questions: QUESTIONS }, { label: 't-quota' });
    expect(res).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.systemOne).not.toHaveBeenCalled();
    expect(getLastJevError()?.error).toBe('quota exceeded');
  });

  it('does not fall back to the direct SDK when the relay is missing in managed mode', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'text/html' },
      json: async () => { throw new Error('not json'); },
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await jevSystemOne('company-1', { state: 'x', questions: QUESTIONS }, { label: 't-html' });
    expect(res).toBeNull();
    expect(h.systemOne).not.toHaveBeenCalled();
  });

  it('keeps self-hosted behaviour when not in managed mode', async () => {
    h.state.managed = false;
    h.dbQuery.mockResolvedValue({
      success: true,
      rows: [
        { key: 'ai.jev_enabled', value: 'true' },
        { key: 'ai.jev_api_key', value: 'ts_selfhosted' },
      ],
    });
    const cfg = await getJevConfig('company-1');
    expect(cfg.enabled).toBe(true);
    expect(cfg.apiKey).toBe('ts_selfhosted');
    expect(h.dbQuery).toHaveBeenCalledTimes(1);
  });
});
