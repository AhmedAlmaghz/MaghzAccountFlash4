import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Managed mode must never touch the device vault or PGlite. Mock both so a
// regression (calling into them) fails the test loudly.
vi.mock('@/core/database/connectionVault', () => ({
  getActiveRemoteUrl: vi.fn(async () => {
    throw new Error('vault must not be read in managed mode');
  }),
}));

const relayPing = vi.fn();
const relayAvailable = vi.fn();
vi.mock('@/core/database/relayClient', () => ({
  isRelayAvailable: (...args: unknown[]) => relayAvailable(...args),
  relayCall: vi.fn(),
  getRelayToken: vi.fn(() => 'jwt'),
}));
vi.mock('@/core/database/adapters/relayHttpAdapter', () => ({
  relayHttpAdapter: {
    ping: (...args: unknown[]) => relayPing(...args),
    query: vi.fn(),
    transaction: vi.fn(),
  },
}));

import {
  getDbMode,
  getDbAdapter,
  isRelayRouteActive,
  ManagedDataUnavailableError,
} from '@/core/database/adapters';
import { setRuntimeContextForTests, resetRuntimeContextForTests } from '@/core/runtime/appMode';
import { getActiveRemoteUrl } from '@/core/database/connectionVault';

describe('database adapters — managed mode', () => {
  beforeEach(() => {
    localStorage.clear();
    relayPing.mockReset();
    relayAvailable.mockReset();
    vi.mocked(getActiveRemoteUrl).mockClear();
  });
  afterEach(() => {
    resetRuntimeContextForTests();
  });

  it('getDbMode always returns pg in managed mode (ignores the local choice)', () => {
    localStorage.setItem('maghzaccount-db-mode', 'pglite');
    expect(getDbMode()).toBe('pglite');
    setRuntimeContextForTests({ mode: 'managed', tenant: { id: 'ten_1', status: 'active' } });
    expect(getDbMode()).toBe('pg');
  });

  it('isRelayRouteActive is always true in managed mode', async () => {
    setRuntimeContextForTests({ mode: 'managed', tenant: { id: 'ten_1', status: 'active' } });
    await expect(isRelayRouteActive()).resolves.toBe(true);
  });

  it('acquires the relay adapter without reading the vault or PGlite', async () => {
    setRuntimeContextForTests({ mode: 'managed', tenant: { id: 'ten_1', status: 'active' } });
    relayAvailable.mockResolvedValue({ up: true, privateTargetsAllowed: false });
    relayPing.mockResolvedValue({ success: true, db: 'relay' });

    const adapter = await getDbAdapter();
    expect(await adapter.ping()).toEqual({ success: true, db: 'relay' });
    expect(getActiveRemoteUrl).not.toHaveBeenCalled();
  });

  it('fails closed with ManagedDataUnavailableError when the relay is down', async () => {
    setRuntimeContextForTests({ mode: 'managed', tenant: { id: 'ten_1', status: 'active' } });
    relayAvailable.mockResolvedValue({ up: false, privateTargetsAllowed: false });

    await expect(getDbAdapter()).rejects.toBeInstanceOf(ManagedDataUnavailableError);
    await expect(getDbAdapter()).rejects.toMatchObject({ code: 'managed-unavailable' });
  });

  it('fails closed when the managed ping fails', async () => {
    setRuntimeContextForTests({ mode: 'managed', tenant: { id: 'ten_1', status: 'active' } });
    relayAvailable.mockResolvedValue({ up: true, privateTargetsAllowed: false });
    relayPing.mockResolvedValue({ success: false, message: 'db unreachable' });

    await expect(getDbAdapter()).rejects.toMatchObject({ code: 'managed-unavailable' });
  });
});
