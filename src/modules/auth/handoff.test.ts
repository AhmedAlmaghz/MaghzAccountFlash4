import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  state: {
    managed: true,
    features: { handoffSso: true } as Record<string, boolean>,
  },
  setRelayToken: vi.fn(),
  login: vi.fn(),
}));

vi.mock('@/core/runtime/appMode', () => ({
  isManaged: vi.fn(() => h.state.managed),
  getRuntimeContext: vi.fn(() => ({ mode: 'managed', features: h.state.features, tenant: { id: 't1', status: 'active' } })),
}));
vi.mock('@/core/database/relayClient', () => ({
  setRelayToken: h.setRelayToken,
}));
vi.mock('./store', () => ({
  useAuthStore: { getState: () => ({ login: h.login }) },
}));

import { applyHandoffFromUrl, consumeHandoffToken, readHandoffToken, resetHandoffCaptureForTests, stripHandoffToken } from './handoff';

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe('handoff SSO client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.state.managed = true;
    h.state.features = { handoffSso: true };
    window.history.replaceState({}, '', '/');
    resetHandoffCaptureForTests();
  });
  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('reads and strips the handoff token from the URL', () => {
    window.history.replaceState({}, '', '/?handoff=tok-123&x=1');
    expect(readHandoffToken()).toBe('tok-123');
    stripHandoffToken();
    expect(window.location.search).toBe('?x=1');
    expect(readHandoffToken()).toBeNull();
  });

  it('does nothing on a normal visit', async () => {
    const fetchMock = vi.fn();
    const res = await applyHandoffFromUrl({ fetchImpl: fetchMock });
    expect(res.applied).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ignores (and strips) the token when not in managed mode', async () => {
    h.state.managed = false;
    window.history.replaceState({}, '', '/?handoff=tok-123');
    const fetchMock = vi.fn();
    const res = await applyHandoffFromUrl({ fetchImpl: fetchMock });
    expect(res.applied).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readHandoffToken()).toBeNull();
  });

  it('refuses when the plan does not include handoffSso', async () => {
    h.state.features = {};
    window.history.replaceState({}, '', '/?handoff=tok-123');
    const fetchMock = vi.fn();
    const res = await applyHandoffFromUrl({ fetchImpl: fetchMock });
    expect(res).toMatchObject({ applied: true, success: false, error: 'handoff-disabled' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('exchanges the token, stores the relay JWT and signs the user in', async () => {
    const user = { id: 'u1', companyId: 'c1', username: 'owner', role: 'admin' };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, {
      success: true,
      token: 'relay-jwt',
      user,
      permissions: ['core.view'],
    }));
    window.history.replaceState({}, '', '/?handoff=tok-123');
    const res = await applyHandoffFromUrl({ fetchImpl: fetchMock });
    expect(res).toMatchObject({ applied: true, success: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/handoff');
    const init = fetchMock.mock.calls[0][1] as { method: string; headers: Record<string, string>; body: string };
    expect(init.method).toBe('POST');
    expect(init.headers['X-Maghz-Mode']).toBe('managed');
    expect(JSON.parse(init.body)).toEqual({ token: 'tok-123' });
    expect(h.setRelayToken).toHaveBeenCalledWith('relay-jwt');
    expect(h.login).toHaveBeenCalledWith(user, ['core.view']);
    // Token is consumed once and removed from the address bar.
    expect(window.location.search).toBe('');
  });

  it('does not sign in when the server rejects the token', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(401, { success: false, code: 'invalid-handoff', error: 'handoff token rejected' }));
    const res = await consumeHandoffToken('bad-token', fetchMock);
    expect(res).toEqual({ success: false, error: 'handoff token rejected' });
    expect(h.setRelayToken).not.toHaveBeenCalled();
    expect(h.login).not.toHaveBeenCalled();
  });

  it('surfaces a network failure without throwing', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
    const res = await consumeHandoffToken('tok', fetchMock);
    expect(res).toEqual({ success: false, error: 'offline' });
    expect(h.login).not.toHaveBeenCalled();
  });
});
