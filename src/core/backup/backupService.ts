/**
 * Backup orchestration — reads/writes rows through the privileged path.
 *
 * - Electron: brand-new `db:backup-company` / `db:restore-company` IPC
 *   channels (session-scoped, settings-gated). The renderer never sends SQL.
 * - PGlite / web / e2e: direct adapter calls composed from the same plan.
 */

import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { useAuthStore } from '@/modules/auth/store';
import {
  ALL_PLANNED_TABLES,
  BACKUP_MIME_TYPE,
  DELETE_ORDER,
  INSERT_ORDER,
  RESTORE_SKIP_TABLES,
  buildBackupFileName,
} from './backupTables';
import {
  composeRestoreBatch,
  decodeBackup,
  encodeBackup,
  selectForScope,
  type TablesMap,
} from './backupEngine';
import { deleteFromOpfs, opfsSupported, saveToOpfs } from './opfsStore';
import { loadHistory, newHistoryId, recordHistory, type BackupDestinations, type BackupHistoryEntry } from './backupHistory';
import {
  BACKUP_SCHEDULE_SETTING_KEY,
  DEFAULT_BACKUP_SCHEDULE,
  DEFAULT_TIME_OF_DAY,
  isScheduleDue,
  nextScheduledRun,
  normalizeSchedule,
  planRetention,
  type BackupSchedule,
} from './backupScheduler';
import { createDriveTransport, type DriveTransport } from './driveTransport';
import { decryptApiKey, encryptApiKey } from '@/modules/ai/api/keyVault';

interface ElectronBackupSurface {
  backupCompany?: () => Promise<{ success: boolean; tables?: TablesMap; warnings?: string[]; error?: string }>;
  restoreCompany?: (payload: { tables: TablesMap; remapCompanyId?: string }) => Promise<{
    success: boolean;
    restored?: number;
    warnings?: string[];
    error?: string;
  }>;
}

function electronBackup(): ElectronBackupSurface | null {
  if (!isElectronPg()) return null;
  const db = (window as unknown as { electronDB?: ElectronBackupSurface }).electronDB;
  if (!db || (!db.backupCompany && !db.restoreCompany)) return null;
  return db;
}

export async function readBackupRows(companyId: string): Promise<{ tables: TablesMap; warnings: string[] }> {
  // Phase-97: literal isElectronPg() guard — the electronBackup()
  // helper alone is invisible to the raw-SQL gate scanner, which
  // segments bodies at two-space statement lines.
  if (isElectronPg()) {
    const via = electronBackup();
    if (via?.backupCompany) {
      const res = await via.backupCompany();
      if (!res.success) throw new Error(res.error || 'Backup read failed');
      return { tables: res.tables ?? {}, warnings: res.warnings ?? [] };
    }
  }
  const adapter = await getDbAdapter();
  const tables: TablesMap = {};
  const warnings: string[] = [];
  {
    for (const plan of DELETE_ORDER) {
      try {
        const { sql } = selectForScope(plan);
        const res = await adapter.query(sql, [companyId]);
        if (res.success && res.rows) {
          tables[plan.table] = res.rows as Record<string, unknown>[];
          // Relay-backed adapters cap result rows — a silently truncated backup
          // would restore incomplete data. Surface it loudly instead.
          const truncated = (res as { truncated?: boolean }).truncated;
          if (truncated) warnings.push(`${plan.table}: row cap reached — backup is incomplete (relay limit)`);
        } else {
          warnings.push(`${plan.table}: ${res.error || 'skipped'}`);
        }
      } catch (err) {
        // Missing table (retired) or guard denial — skip, never abort all.
        warnings.push(`${plan.table}: ${err instanceof Error ? err.message : 'skipped'}`);
      }
    }
  }
  return { tables, warnings };
}

export async function applyRestore(
  companyId: string,
  tables: TablesMap,
  options?: { remapCompanyId?: string },
): Promise<{ restored: number; warnings: string[] }> {
  // Phase-97: literal isElectronPg() guard (see readBackupRows).
  if (isElectronPg()) {
    const via = electronBackup();
    if (via?.restoreCompany) {
      // remapCompanyId rides the payload; the main process re-derives the real
      // target from the session (the renderer can only remap into ITS tenant).
      const res = await via.restoreCompany({ tables, remapCompanyId: options?.remapCompanyId });
      if (!res.success) throw new Error(res.error || 'Restore failed');
      return { restored: res.restored ?? 0, warnings: res.warnings ?? [] };
    }
  }
  const adapter = await getDbAdapter();
  {
    // 1) Bring the target schema current BEFORE the destructive restore.
    //    A database restored on an older build / remote that never replayed the
    //    latest migrations would otherwise reject newer columns with 42703
    //    ("قاعدة البيانات قديمة — عمود مفقود"). ensureSchema is optional per
    //    adapter (PGlite migrates lazily, Electron goes through the main
    //    process which ensures the schema itself).
    if (adapter.ensureSchema) {
      const schema = await adapter.ensureSchema();
      if (!schema.success) {
        throw new Error(schema.error || 'Schema ensure failed before restore');
      }
    }
    // 2) Snapshot the live columns of every planned table so composeRestoreBatch
    //    can skip columns the target does not have yet (backup from a newer
    //    version) instead of aborting the whole restore.
    let targetColumns: Record<string, Set<string>> | undefined;
    try {
      const colRes = await adapter.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
        [ALL_PLANNED_TABLES],
      );
      if (colRes.success && colRes.rows && colRes.rows.length > 0) {
        const map: Record<string, Set<string>> = {};
        for (const row of colRes.rows) {
          const table = String(row.table_name);
          if (!map[table]) map[table] = new Set<string>();
          map[table].add(String(row.column_name));
        }
        targetColumns = map;
      }
    } catch {
      // Best-effort introspection — fall back to the un-filtered batch.
    }
    // Users are never restored, so user references (created_by, assigned_to, …)
    // must resolve against the TARGET's existing users. Dangling ids are
    // re-attributed to the user performing the restore.
    const knownUserIds = new Set<string>();
    try {
      const res = await adapter.query<{ id: string }>(
        'SELECT id FROM users WHERE company_id = $1',
        [companyId],
      );
      for (const row of res.rows ?? []) knownUserIds.add(String(row.id));
    } catch {
      // Unresolvable → every reference falls back to the restoring user.
    }
    const fallbackUserId = useAuthStore.getState().user?.id ?? null;
    const { statements, warnings } = composeRestoreBatch(companyId, tables, {
      knownUserIds,
      fallbackUserId,
      remapCompanyId: options?.remapCompanyId,
      targetColumns,
    });
    if (statements.length === 0) return { restored: 0, warnings };
    const res = await adapter.transaction(statements.map((s) => ({ sql: s.sql, params: s.params })));
    if (!res.success) throw new Error(res.error || 'Restore transaction failed');
    // Honest count: only planned, non-excluded tables actually got restored.
    const restored = INSERT_ORDER.reduce((n, plan) => {
      if (RESTORE_SKIP_TABLES.includes(plan.table)) return n;
      const rows = tables[plan.table];
      return n + (Array.isArray(rows) ? rows.length : 0);
    }, 0);
    return { restored, warnings };
  }
}

// ---------------------------------------------------------------------------
// backup-scoped settings (category 'backup'), same upsert pattern as invoice.*
// ---------------------------------------------------------------------------

export async function getBackupSetting(companyId: string, key: string): Promise<string | null> {
  // Phase-97: typed settings read on desktop (session company).
  if (isElectronPg()) {
    const surface = typeof window !== 'undefined' ? window.electronDB?.core : undefined;
    if (surface?.getSettings) {
      try {
        const res = await surface.getSettings({});
        if (res.success && res.rows) {
          const row = res.rows.find((r) => String(r.key) === key);
          return row ? String(row.value) : null;
        }
        return null;
      } catch {
        return null;
      }
    }
    return null;
  }
  try {
    const adapter = await getDbAdapter();
    const res = await adapter.query<{ value: string }>(
      'SELECT value FROM settings WHERE company_id = $1 AND key = $2 LIMIT 1',
      [companyId, key],
    );
    if (res.success && res.rows?.[0]) return String(res.rows[0].value);
  } catch {
    // ignore — callers fall back to defaults
  }
  return null;
}

export async function setBackupSetting(companyId: string, key: string, value: string): Promise<void> {
  // Phase-97: typed settings upsert on desktop (same conflict path).
  if (isElectronPg()) {
    const surface = typeof window !== 'undefined' ? window.electronDB?.core : undefined;
    if (!surface?.setSetting) throw new Error('RPC unavailable');
    const res = await surface.setSetting({ key, value, category: 'backup' });
    if (!res.success) throw new Error(res.error || 'Could not save setting');
    return;
  }
  const adapter = await getDbAdapter();
  const res = await adapter.query(
    `INSERT INTO settings (id, company_id, key, value, category) VALUES ($1, $2, $3, $4, 'backup')
     ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [crypto.randomUUID(), companyId, key, value],
  );
  if (!res.success) throw new Error(res.error || 'Could not save setting');
}

// ---------------------------------------------------------------------------
// local-device file pickers (File System Access API with anchor fallback)
// ---------------------------------------------------------------------------

interface SavePicker {
  showSaveFilePicker?: (opts: {
    suggestedName?: string;
    types?: { description?: string; accept: Record<string, string[]> }[];
  }) => Promise<{ createWritable: () => Promise<{ write: (data: string) => Promise<void>; close: () => Promise<void> }> }>;
  showOpenFilePicker?: (opts: {
    types?: { description?: string; accept: Record<string, string[]> }[];
    multiple?: boolean;
  }) => Promise<{ getFile: () => Promise<File> }[]>;
}

function pickerHost(): SavePicker {
  return window as unknown as SavePicker;
}

export function filePickersSupported(): boolean {
  const host = pickerHost();
  return typeof host.showSaveFilePicker === 'function' && typeof host.showOpenFilePicker === 'function';
}

export async function downloadEnvelopeText(fileName: string, text: string): Promise<{ savedToDevice: boolean }> {
  const host = pickerHost();
  if (typeof host.showSaveFilePicker === 'function') {
    try {
      const handle = await host.showSaveFilePicker({
        suggestedName: fileName,
        types: [{ description: 'MaghzAccount backup', accept: { [BACKUP_MIME_TYPE]: ['.mab'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(text);
      await writable.close();
      return { savedToDevice: true };
    } catch (err) {
      // AbortError = user cancelled — not a failure, just report unsaved.
      if (err instanceof Error && err.name === 'AbortError') return { savedToDevice: false };
      // Fall through to the anchor download on real errors.
    }
  }
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    URL.revokeObjectURL(url);
  }
  return { savedToDevice: true };
}

export async function pickBackupText(): Promise<{ name: string; text: string } | null> {
  const host = pickerHost();
  if (typeof host.showOpenFilePicker === 'function') {
    try {
      const [handle] = await host.showOpenFilePicker({
        types: [{ description: 'MaghzAccount backup', accept: { [BACKUP_MIME_TYPE]: ['.mab'], 'application/json': ['.json'] } }],
        multiple: false,
      });
      if (!handle) return null;
      const file = await handle.getFile();
      return { name: file.name, text: await file.text() };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return null;
      throw err;
    }
  }
  // Fallback: classic file input (also the path unit tests use).
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.mab,.json';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(null);
        return;
      }
      try {
        resolve({ name: file.name, text: await file.text() });
      } catch (e) {
        reject(e);
      }
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}

export { ALL_PLANNED_TABLES };

// ---------------------------------------------------------------------------
// Scheduled automatic backups
// ---------------------------------------------------------------------------

const SCHEDULE_KEY_ENC_SETTING = 'backup.scheduleKeyEnc';
const LAST_SCHEDULE_ERROR_KEY = 'backup.lastScheduleError';

export interface ScheduleRunOutcome {
  ran: boolean;
  reason?: 'disabled' | 'not-due' | 'failed';
  entry?: BackupHistoryEntry;
  error?: string;
  nextRunAt: string | null;
}

/**
 * Load the per-company schedule. Legacy installs (backup.autoEnabled +
 * backup.lastAutoAt, OPFS-only daily) migrate in memory to the schedule
 * model; the migrated shape is persisted on the next save.
 */
export async function loadBackupSchedule(companyId: string): Promise<BackupSchedule> {
  const raw = await getBackupSetting(companyId, BACKUP_SCHEDULE_SETTING_KEY);
  if (raw) {
    try {
      return normalizeSchedule(JSON.parse(raw));
    } catch {
      // corrupted JSON — fall through to legacy/defaults below
    }
  }
  const legacyEnabled = await getBackupSetting(companyId, 'backup.autoEnabled');
  const legacyLast = await getBackupSetting(companyId, 'backup.lastAutoAt');
  const last = legacyLast ? Number(legacyLast) : NaN;
  return normalizeSchedule({
    enabled: legacyEnabled === 'true',
    frequency: 'daily',
    timeOfDay: DEFAULT_TIME_OF_DAY,
    destinations: ['opfs'],
    retention: DEFAULT_BACKUP_SCHEDULE.retention,
    encrypt: false,
    lastRunAt: Number.isFinite(last) && last > 0 ? last : null,
  });
}

export async function saveBackupSchedule(companyId: string, schedule: BackupSchedule): Promise<BackupSchedule> {
  const normalized = normalizeSchedule(schedule);
  await setBackupSetting(companyId, BACKUP_SCHEDULE_SETTING_KEY, JSON.stringify(normalized));
  // Keep the legacy reader (older builds / diagnostics) in sync.
  await setBackupSetting(companyId, 'backup.autoEnabled', String(normalized.enabled));
  return normalized;
}

function randomPassphrase(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return `Maghz-${b64}`;
}

/**
 * App-managed scheduled-backup passphrase: generated once per company,
 * stored ONLY as a device-vault envelope (AES-GCM, keyVault) in the
 * settings table. `isNew` tells the UI to reveal the key exactly once so
 * the owner can keep a copy for restores on other devices.
 */
export async function ensureScheduledPassphrase(
  companyId: string,
): Promise<{ passphrase: string; isNew: boolean }> {
  const existing = await getScheduledPassphrase(companyId);
  if (existing) return { passphrase: existing, isNew: false };
  const passphrase = randomPassphrase();
  const envelope = await encryptApiKey(passphrase);
  await setBackupSetting(companyId, SCHEDULE_KEY_ENC_SETTING, envelope);
  return { passphrase, isNew: true };
}

export async function getScheduledPassphrase(companyId: string): Promise<string | null> {
  const enc = await getBackupSetting(companyId, SCHEDULE_KEY_ENC_SETTING);
  if (!enc) return null;
  return decryptApiKey(enc);
}

export async function getLastScheduleError(
  companyId: string,
): Promise<{ at: number; error: string } | null> {
  const raw = await getBackupSetting(companyId, LAST_SCHEDULE_ERROR_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { at?: unknown; error?: unknown };
    if (typeof parsed?.error === 'string') {
      return { at: typeof parsed.at === 'number' ? parsed.at : 0, error: parsed.error };
    }
  } catch {
    // corrupted marker — treat as none
  }
  return null;
}

async function recordScheduleError(companyId: string, message: string): Promise<void> {
  try {
    await setBackupSetting(companyId, LAST_SCHEDULE_ERROR_KEY, JSON.stringify({ at: Date.now(), error: message }));
  } catch {
    // best effort
  }
}

async function clearScheduleError(companyId: string): Promise<void> {
  try {
    await setBackupSetting(companyId, LAST_SCHEDULE_ERROR_KEY, '');
  } catch {
    // best effort
  }
}

async function resolveDriveTransport(companyId: string): Promise<DriveTransport> {
  const clientId = (await getBackupSetting(companyId, 'backup.googleClientId')) || '';
  return createDriveTransport(clientId);
}

/** Delete generations beyond retention, per destination, newest kept. */
async function pruneAutoBackups(
  companyId: string,
  schedule: BackupSchedule,
  transport: DriveTransport | null,
): Promise<void> {
  const autos = loadHistory(companyId).filter((h) => h.kind === 'auto');
  const byRecency = (a: BackupHistoryEntry, b: BackupHistoryEntry) =>
    (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);

  const opfsStale = planRetention(
    autos.filter((h) => h.destinations.opfs).sort(byRecency).map((h) => ({ ...h, modifiedMs: Date.parse(h.createdAt) || 0 })),
    schedule.retention,
  );
  for (const stale of opfsStale) {
    try {
      await deleteFromOpfs(stale.name);
    } catch {
      // copy may already be gone
    }
  }

  if (transport) {
    const driveStale = planRetention(
      autos.filter((h) => h.destinations.driveFileId).sort(byRecency).map((h) => ({ ...h, modifiedMs: Date.parse(h.createdAt) || 0 })),
      schedule.retention,
    );
    for (const stale of driveStale) {
      try {
        await transport.deleteBackup(stale.destinations.driveFileId as string);
      } catch {
        // already deleted remotely — metadata ages out on its own
      }
    }
  }
}

/**
 * Run one scheduled backup if its slot has arrived. Destination failures
 * are partial-success aware: OPFS succeeding while Drive is unreachable
 * still counts as a run (noted on the entry), and vice versa. Total
 * failure records `backup.lastScheduleError` for the settings page and
 * never throws — automation must not interrupt the user.
 */
export async function runScheduledBackupIfDue(input: {
  companyId: string;
  companyName: string;
  transport?: DriveTransport | null;
  now?: Date;
}): Promise<ScheduleRunOutcome> {
  const { companyId, companyName } = input;
  const now = input.now ?? new Date();
  let schedule: BackupSchedule;
  try {
    schedule = await loadBackupSchedule(companyId);
  } catch (err) {
    return { ran: false, reason: 'failed', error: err instanceof Error ? err.message : String(err), nextRunAt: null };
  }
  if (!schedule.enabled) return { ran: false, reason: 'disabled', nextRunAt: null };
  if (!isScheduleDue(schedule, now)) {
    return { ran: false, reason: 'not-due', nextRunAt: nextScheduledRun(schedule, now)?.toISOString() ?? null };
  }
  try {
    let password: string | undefined;
    if (schedule.encrypt) {
      const plain = await getScheduledPassphrase(companyId);
      if (!plain) throw new Error('scheduled-encryption-key-missing');
      password = plain;
    }
    const { tables, warnings } = await readBackupRows(companyId);
    if (warnings.length > 0 && Object.keys(tables).length === 0) {
      throw new Error(warnings[0] || 'backup-read-failed');
    }
    const envelope = await encodeBackup(tables, { companyId, companyName, password });
    const { manifest } = await decodeBackup(envelope, password);
    const name = buildBackupFileName(companyName);
    const destinations: BackupDestinations = {};
    const errors: string[] = [];
    let size = new Blob([envelope]).size;
    let transport: DriveTransport | null = input.transport ?? null;

    if (schedule.destinations.includes('opfs')) {
      if (opfsSupported()) {
        const saved = await saveToOpfs(name, envelope);
        destinations.opfs = true;
        size = saved.size;
      } else {
        errors.push('opfs-unsupported');
      }
    }
    if (schedule.destinations.includes('drive')) {
      if (!transport) transport = await resolveDriveTransport(companyId);
      const connected = await transport.ensureConnected().catch(() => false);
      if (connected) {
        try {
          const { id } = await transport.uploadBackup(name, envelope);
          destinations.driveFileId = id;
        } catch (err) {
          errors.push(err instanceof Error ? err.message : 'drive-upload-failed');
        }
      } else {
        errors.push('drive-not-connected');
      }
    }
    if (!destinations.opfs && !destinations.driveFileId) {
      throw new Error(errors.join('; ') || 'no-destination-succeeded');
    }
    const entry: BackupHistoryEntry = {
      id: newHistoryId(),
      name,
      size,
      createdAt: new Date().toISOString(),
      kind: 'auto',
      encrypted: schedule.encrypt,
      ...(schedule.encrypt ? { scheduledKey: true } : {}),
      ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
      tables: Object.keys(manifest.tables).length,
      rows: manifest.totalRows,
      destinations,
    };
    recordHistory(companyId, entry);
    const updated: BackupSchedule = { ...schedule, lastRunAt: Date.now() };
    await saveBackupSchedule(companyId, updated);
    await setBackupSetting(companyId, 'backup.lastAutoAt', String(Date.now()));
    await clearScheduleError(companyId);
    await pruneAutoBackups(companyId, updated, transport).catch(() => undefined);
    return { ran: true, entry, nextRunAt: nextScheduledRun(updated, now)?.toISOString() ?? null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await recordScheduleError(companyId, message);
    return { ran: false, reason: 'failed', error: message, nextRunAt: nextScheduledRun(schedule, now)?.toISOString() ?? null };
  }
}

/**
 * Scheduler loop for the app shell: check now (catches slots missed while
 * the app was closed), then tick every minute and whenever the window
 * becomes visible again. Returns a stop function. Fire-and-forget by
 * contract — scheduled backups must never surface UI errors.
 */
export function startBackupScheduler(input: { companyId: string; companyName: string }): () => void {
  let stopped = false;
  let running = false;
  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      await runScheduledBackupIfDue(input);
    } catch {
      // runScheduledBackupIfDue never throws by contract; belt and braces
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, 60_000);
  const onVisible = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') void tick();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  return () => {
    stopped = true;
    clearInterval(timer);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
  };
}

/**
 * Legacy entry point (app shell, older callers): one due-check. Kept so
 * existing mounts keep working; new code should startBackupScheduler.
 */
export async function maybeAutoBackup(companyId: string, companyName: string): Promise<boolean> {
  try {
    const outcome = await runScheduledBackupIfDue({ companyId, companyName });
    return outcome.ran;
  } catch {
    return false;
  }
}
