import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createDriveTransport, electronDriveBridge } from './driveTransport';
import { resetGisForTests } from './googleDrive';

function mockBridge(overrides: Record<string, unknown> = {}) {
  const bridge = {
    status: vi.fn(async () => ({ success: true, connected: true, email: 'owner@gmail.com', configured: true })),
    connect: vi.fn(async () => ({ success: true, connected: true, email: 'owner@gmail.com', configured: true })),
    disconnect: vi.fn(async () => ({ success: true })),
    listBackups: vi.fn(async () => ({ success: true, files: [{ id: 'f1', name: 'a.mab', size: 10, modifiedTime: '2026-09-04T00:00:00Z' }] })),
    uploadBackup: vi.fn(async () => ({ success: true, id: 'drv1' })),
    downloadBackup: vi.fn(async () => ({ success: true, text: 'backup-bytes' })),
    deleteBackup: vi.fn(async () => ({ success: true })),
    ...overrides,
  };
  (window as unknown as Record<string, unknown>).electronDB = { googleDrive: bridge };
  return bridge;
}

/** DriveClient lazily injects the GIS script; fire its load event by hand. */
function flushGisScript() {
  const script = document.querySelector<HTMLScriptElement>(
    'script[src="https://accounts.google.com/gsi/client"]',
  );
  script?.onload?.(new Event('load'));
}

function mockGis() {
  (window as unknown as Record<string, unknown>).google = {
    accounts: {
      initTokenClient: ({ callback }: { callback: (r: object) => void }) => ({
        requestAccessToken: () => callback({ access_token: 'tok123', expires_in: 3600 }),
      }),
    },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).includes('userinfo')) {
        return { ok: true, json: async () => ({ email: 'web@gmail.com' }), text: async () => '{}' } as Response;
      }
      return { ok: true, json: async () => ({ files: [] }), text: async () => '{}' } as Response;
    }),
  );
}

beforeEach(() => {
  vi.unstubAllGlobals();
  resetGisForTests();
  delete (window as unknown as Record<string, unknown>).electronDB;
  delete (window as unknown as Record<string, unknown>).google;
});

describe('createDriveTransport — Electron (main-process vault)', () => {
  it('prefers the Electron bridge and unwraps IPC results', async () => {
    const bridge = mockBridge();
    const transport = createDriveTransport('cid.apps.googleusercontent.com');
    expect(transport.kind).toBe('electron');
    expect(electronDriveBridge()).toBe(bridge);

    await expect(transport.status()).resolves.toEqual({
      connected: true,
      email: 'owner@gmail.com',
      configured: true,
    });
    await expect(transport.listBackups()).resolves.toHaveLength(1);
    await expect(transport.uploadBackup('b.mab', '{}')).resolves.toEqual({ id: 'drv1' });
    expect(bridge.uploadBackup).toHaveBeenCalledWith({ name: 'b.mab', content: '{}' });
    await expect(transport.downloadBackup('drv1')).resolves.toBe('backup-bytes');
    await transport.deleteBackup('drv1');
    await transport.disconnect();
    expect(await transport.ensureConnected()).toBe(true);
  });

  it('surfaces bridge failures as errors and ensureConnected=false', async () => {
    mockBridge({
      status: vi.fn(async () => ({ success: false, error: 'Login required' })),
    });
    const transport = createDriveTransport('');
    await expect(transport.status()).rejects.toThrow(/Login required/);
    await expect(transport.ensureConnected()).resolves.toBe(false);
  });
});

describe('createDriveTransport — Web (GIS)', () => {
  it('falls back to GIS when no Electron bridge exists', async () => {
    mockGis();
    const transport = createDriveTransport('cid.apps.googleusercontent.com');
    expect(transport.kind).toBe('web');
    await expect(transport.status()).resolves.toEqual({
      connected: false,
      email: null,
      configured: true,
    });
    const connecting = transport.connect();
    flushGisScript();
    const status = await connecting;
    expect(status.connected).toBe(true);
    expect(status.email).toBe('web@gmail.com');
    await expect(transport.ensureConnected()).resolves.toBe(true);
  });

  it('reports unconfigured when no client id exists anywhere', async () => {
    const transport = createDriveTransport('');
    expect(transport.kind).toBe('web');
    await expect(transport.status()).resolves.toMatchObject({ connected: false, configured: false });
    await expect(transport.connect()).rejects.toThrow(/not configured/);
  });
});
