import { describe, it, expect, vi, beforeEach } from 'vitest';
import { webcrypto } from 'node:crypto';

// jsdom + setup.ts ship a crypto without subtle/getRandomValues — provide
// Node's WebCrypto (same patch as backupEngine.test.ts).
if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

vi.mock('@/modules/ai/api/keyVault', () => ({
  encryptApiKey: vi.fn(async (plain: string) => `enc:v1:test:${plain}`),
  decryptApiKey: vi.fn(async (value: string | null | undefined) =>
    value?.startsWith('enc:v1:test:') ? value.slice('enc:v1:test:'.length) : null,
  ),
}));

import {
  ensureScheduledPassphrase,
  getLastScheduleError,
  getScheduledPassphrase,
  loadBackupSchedule,
  runScheduledBackupIfDue,
  saveBackupSchedule,
} from './backupService';
import { getDbAdapter } from '@/core/database/adapters';
import { loadHistory } from './backupHistory';
import type { DriveTransport } from './driveTransport';
import { DEFAULT_BACKUP_SCHEDULE } from './backupScheduler';

const COMPANY = 'co-sched-1';

/** In-memory settings table + empty planned-table reads. */
function mockSettingsAdapter(seed: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(seed).map(([k, v]) => [`${COMPANY}|${k}`, v]));
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM settings')) {
      const key = `${params[0]}|${params[1]}`;
      const value = store.get(key);
      return { success: true, rows: value === undefined ? [] : [{ value }] };
    }
    if (sql.includes('INSERT INTO settings')) {
      store.set(`${params[1]}|${params[2]}`, String(params[3]));
      return { success: true, rows: [] };
    }
    // planned-table backup reads
    return { success: true, rows: [] };
  });
  const transaction = vi.fn(async () => ({ success: true, results: [] as unknown[] }));
  vi.mocked(getDbAdapter).mockResolvedValue({ query, transaction } as unknown as Awaited<ReturnType<typeof getDbAdapter>>);
  return { query, store };
}

function fakeTransport(overrides: Partial<DriveTransport> = {}): DriveTransport {
  return {
    kind: 'web',
    status: async () => ({ connected: true, email: 'owner@gmail.com', configured: true }),
    connect: async () => ({ connected: true, email: 'owner@gmail.com', configured: true }),
    disconnect: async () => undefined,
    ensureConnected: async () => true,
    listBackups: async () => [],
    uploadBackup: async () => ({ id: 'drv-file-1' }),
    downloadBackup: async () => '{}',
    deleteBackup: async () => undefined,
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(getDbAdapter).mockReset();
  delete (window as unknown as Record<string, unknown>).electronDB;
  localStorage.clear();
});

describe('loadBackupSchedule', () => {
  it('defaults when nothing is stored', async () => {
    mockSettingsAdapter();
    const s = await loadBackupSchedule(COMPANY);
    expect(s).toEqual(DEFAULT_BACKUP_SCHEDULE);
  });

  it('migrates legacy autoEnabled/lastAutoAt into the schedule model', async () => {
    mockSettingsAdapter({
      'backup.autoEnabled': 'true',
      'backup.lastAutoAt': '1700000000000',
    });
    const s = await loadBackupSchedule(COMPANY);
    expect(s.enabled).toBe(true);
    expect(s.frequency).toBe('daily');
    expect(s.destinations).toEqual(['opfs']);
    expect(s.lastRunAt).toBe(1700000000000);
  });

  it('save/load roundtrip normalizes and syncs the legacy flag', async () => {
    const { store } = mockSettingsAdapter();
    const saved = await saveBackupSchedule(COMPANY, {
      ...DEFAULT_BACKUP_SCHEDULE,
      enabled: true,
      frequency: 'weekly',
      weekday: 2,
      timeOfDay: '23:30',
      destinations: ['drive'],
      retention: 3,
    });
    expect(saved.weekday).toBe(2);
    expect(store.get(`${COMPANY}|backup.autoEnabled`)).toBe('true');
    const loaded = await loadBackupSchedule(COMPANY);
    expect(loaded).toEqual(saved);
  });
});

describe('runScheduledBackupIfDue', () => {
  it('disabled schedule never runs', async () => {
    mockSettingsAdapter();
    const outcome = await runScheduledBackupIfDue({ companyId: COMPANY, companyName: 'Co', transport: fakeTransport() });
    expect(outcome.ran).toBe(false);
    expect(outcome.reason).toBe('disabled');
  });

  it('not-due schedule reports the next slot without reading tables', async () => {
    const lastRun = new Date(2026, 11, 13, 0, 30).getTime(); // today 00:30
    mockSettingsAdapter({
      'backup.schedule.v1': JSON.stringify({
        ...DEFAULT_BACKUP_SCHEDULE,
        enabled: true,
        frequency: 'daily',
        timeOfDay: '02:00',
        lastRunAt: lastRun,
      }),
    });
    const outcome = await runScheduledBackupIfDue({
      companyId: COMPANY,
      companyName: 'Co',
      transport: fakeTransport(),
      now: new Date(2026, 11, 13, 1, 0),
    });
    expect(outcome.ran).toBe(false);
    expect(outcome.reason).toBe('not-due');
    expect(outcome.nextRunAt).toBe(new Date(2026, 11, 13, 2, 0).toISOString());
  });

  it('due run uploads to Drive and records history + lastAutoAt', async () => {
    const { store } = mockSettingsAdapter({
      'backup.schedule.v1': JSON.stringify({
        ...DEFAULT_BACKUP_SCHEDULE,
        enabled: true,
        frequency: 'daily',
        timeOfDay: '02:00',
        destinations: ['drive'],
        lastRunAt: new Date(2026, 11, 12, 2, 0).getTime(),
      }),
    });
    const transport = fakeTransport();
    const uploadSpy = vi.spyOn(transport, 'uploadBackup');
    const outcome = await runScheduledBackupIfDue({
      companyId: COMPANY,
      companyName: 'SchedCo',
      transport,
      now: new Date(2026, 11, 13, 10, 0),
    });
    expect(outcome.ran).toBe(true);
    expect(outcome.entry?.destinations.driveFileId).toBe('drv-file-1');
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0][0]).toMatch(/\.mab$/);
    expect(loadHistory(COMPANY)[0]?.destinations.driveFileId).toBe('drv-file-1');
    expect(Number(store.get(`${COMPANY}|backup.lastAutoAt`))).toBeGreaterThan(0);
    expect(outcome.nextRunAt).toBe(new Date(2026, 11, 14, 2, 0).toISOString());
  });

  it('due run with Drive unreachable and no OPFS records a schedule error', async () => {
    mockSettingsAdapter({
      'backup.schedule.v1': JSON.stringify({
        ...DEFAULT_BACKUP_SCHEDULE,
        enabled: true,
        frequency: 'daily',
        timeOfDay: '02:00',
        destinations: ['drive'],
        lastRunAt: new Date(2026, 11, 12, 2, 0).getTime(),
      }),
    });
    const outcome = await runScheduledBackupIfDue({
      companyId: COMPANY,
      companyName: 'SchedCo',
      transport: fakeTransport({ ensureConnected: async () => false }),
      now: new Date(2026, 11, 13, 10, 0),
    });
    expect(outcome.ran).toBe(false);
    expect(outcome.reason).toBe('failed');
    const recorded = await getLastScheduleError(COMPANY);
    expect(recorded?.error).toContain('drive-not-connected');
  });
});

describe('scheduled passphrase (app-managed key)', () => {
  it('generates once, persists encrypted, and decrypts back', async () => {
    const { store } = mockSettingsAdapter();
    const first = await ensureScheduledPassphrase(COMPANY);
    expect(first.isNew).toBe(true);
    expect(first.passphrase.startsWith('Maghz-')).toBe(true);
    const stored = store.get(`${COMPANY}|backup.scheduleKeyEnc`) || '';
    expect(stored.startsWith('enc:v1:test:')).toBe(true);
    // (mock cipher is prefix-only, so containment can't be asserted here —
    // real AES-GCM envelopes never embed the plaintext, per keyVault tests)
    expect(stored).not.toBe(first.passphrase);
    const second = await ensureScheduledPassphrase(COMPANY);
    expect(second.isNew).toBe(false);
    expect(second.passphrase).toBe(first.passphrase);
    await expect(getScheduledPassphrase(COMPANY)).resolves.toBe(first.passphrase);
  });

  it('encrypted scheduled run fails closed without a key, succeeds with one', async () => {
    mockSettingsAdapter({
      'backup.schedule.v1': JSON.stringify({
        ...DEFAULT_BACKUP_SCHEDULE,
        enabled: true,
        frequency: 'daily',
        timeOfDay: '02:00',
        destinations: ['drive'],
        encrypt: true,
        lastRunAt: new Date(2026, 11, 12, 2, 0).getTime(),
      }),
    });
    const now = new Date(2026, 11, 13, 10, 0);
    const noKey = await runScheduledBackupIfDue({
      companyId: COMPANY,
      companyName: 'SchedCo',
      transport: fakeTransport(),
      now,
    });
    expect(noKey.ran).toBe(false);
    expect(noKey.error).toContain('scheduled-encryption-key-missing');

    await ensureScheduledPassphrase(COMPANY);
    const withKey = await runScheduledBackupIfDue({
      companyId: COMPANY,
      companyName: 'SchedCo',
      transport: fakeTransport(),
      now,
    });
    expect(withKey.ran).toBe(true);
    expect(withKey.entry?.encrypted).toBe(true);
    expect(withKey.entry?.scheduledKey).toBe(true);
  });
});
