import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CalendarClock,
  Check,
  Clock,
  Copy,
  Database,
  Download,
  FileArchive,
  FolderDown,
  HardDrive,
  Cloud,
  CloudOff,
  KeyRound,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { Button, Can, Card, ConfirmDialog, Input, Modal, PageHeader } from '@/core/ui/components';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { logAudit } from '@/core/utils/auditLogger';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useToastStore } from '@/core/store/toastStore';
import { decodeBackup, encodeBackup, parseEnvelopeFile, type DecodedBackup } from '@/core/backup/backupEngine';
import { BACKUP_FILE_EXTENSION, buildBackupFileName } from '@/core/backup/backupTables';
import {
  applyRestore,
  downloadEnvelopeText,
  ensureScheduledPassphrase,
  filePickersSupported,
  getBackupSetting,
  getLastScheduleError,
  getScheduledPassphrase,
  loadBackupSchedule,
  pickBackupText,
  readBackupRows,
  saveBackupSchedule,
  setBackupSetting,
} from '@/core/backup/backupService';
import {
  DEFAULT_BACKUP_SCHEDULE,
  nextScheduledRun,
  normalizeSchedule,
  type BackupSchedule,
} from '@/core/backup/backupScheduler';
import {
  loadHistory,
  newHistoryId,
  recordHistory,
  removeHistory,
  type BackupHistoryEntry,
} from '@/core/backup/backupHistory';
import {
  deleteFromOpfs,
  listOpfs,
  opfsSupported,
  readFromOpfs,
  type OpfsFileInfo,
} from '@/core/backup/opfsStore';
import { createDriveTransport, type DriveFile, type DriveStatus } from '@/core/backup/driveTransport';

/** Google "G" mark (official 4-color paths) for the sign-in button. */
const GoogleG: React.FC = () => (
  <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true" className="shrink-0">
    <path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 30.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z" />
    <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
    <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-6.2 0-11.4-4.2-13.3-9.9l-6.4 4.9C7.7 39.6 15.3 44 24 44z" />
    <path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37.3 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z" />
  </svg>
);

type Busy = 'idle' | 'backing-up' | 'restoring' | 'drive' | 'opfs';
type Destination = 'local' | 'drive';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export const BackupPage: React.FC = () => {
  const { t } = useTranslation();
  const addToast = useToastStore((s) => s.addToast);
  const activeCompany = useAppStore((state) => state.activeCompany);
  const user = useAuthStore((state) => state.user);
  // The authenticated session always knows its company (desktop login maps
  // company_id → user.companyId). Fall back to it so backup/restore never
  // become silent no-ops when the store's activeCompany has not hydrated yet.
  const companyId = activeCompany?.id || user?.companyId || '';
  const companyName = activeCompany?.name || 'company';

  const [busy, setBusy] = useState<Busy>('idle');
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [history, setHistory] = useState<BackupHistoryEntry[]>([]);
  const [opfsFiles, setOpfsFiles] = useState<OpfsFileInfo[]>([]);
  const [driveFiles, setDriveFiles] = useState<DriveFile[]>([]);
  const [driveStatus, setDriveStatus] = useState<DriveStatus | null>(null);
  const [clientId, setClientId] = useState('');
  const [destination, setDestination] = useState<Destination>('local');
  const [encrypt, setEncrypt] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [schedule, setSchedule] = useState<BackupSchedule>(DEFAULT_BACKUP_SCHEDULE);
  const [scheduleSaving, setScheduleSaving] = useState(false);
  const [lastScheduleError, setLastScheduleError] = useState<string | null>(null);
  const [schedKeyReveal, setSchedKeyReveal] = useState<string | null>(null);
  const [restoreText, setRestoreText] = useState<{ name: string; text: string } | null>(null);
  const [restorePassword, setRestorePassword] = useState('');
  const [restoreSummary, setRestoreSummary] = useState<{
    companyName: string;
    createdAt: string;
    tables: number;
    rows: number;
    encrypted: boolean;
    payloadVerified: boolean;
    /** True when the backup's company id differs from the active company. */
    companyIdMismatch: boolean;
    backupCompanyId: string;
  } | null>(null);
  /** Explicit "continue anyway" for a cross-company restore. */
  const [allowCompanyMismatch, setAllowCompanyMismatch] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BackupHistoryEntry | null>(null);
  const [opfsPickerOpen, setOpfsPickerOpen] = useState(false);
  // One transport per client-id (memoized): on web the OAuth token lives on
  // the instance in memory; on Electron the transport is a thin IPC shim
  // and the token never enters the renderer at all.
  const driveTransport = useMemo(
    () => createDriveTransport(clientId),
    [clientId],
  );
  const driveConnected = !!driveStatus?.connected;

  const refreshHistory = useCallback(() => {
    if (companyId) setHistory(loadHistory(companyId));
  }, [companyId]);

  const refreshOpfs = useCallback(async () => {
    try {
      setOpfsFiles(await listOpfs());
    } catch {
      setOpfsFiles([]);
    }
  }, []);

  const refreshDrive = useCallback(async () => {
    try {
      const status = await driveTransport.status();
      setDriveStatus(status);
      if (status.connected) {
        setDriveFiles(await driveTransport.listBackups());
      }
    } catch {
      // status/list failure must not nuke the last known state
    }
  }, [driveTransport]);

  useEffect(() => {
    refreshHistory();
    void refreshOpfs();
    if (!companyId) return;
    void getBackupSetting(companyId, 'backup.googleClientId').then((v) => {
      if (v) setClientId(v);
    });
    void loadBackupSchedule(companyId).then(setSchedule).catch(() => undefined);
    void getLastScheduleError(companyId).then((e) => setLastScheduleError(e?.error ?? null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId]);

  useEffect(() => {
    void driveTransport
      .status()
      .then(async (status) => {
        setDriveStatus(status);
        if (status.connected) {
          try {
            setDriveFiles(await driveTransport.listBackups());
          } catch {
            // keep the connected state; the list catches up on refresh
          }
        }
      })
      .catch(() => setDriveStatus(null));
  }, [driveTransport]);

  const flash = (kind: 'success' | 'error', text: string) => {
    setNotice({ kind, text });
    window.setTimeout(() => setNotice(null), 6000);
  };

  const audit = async (action: 'create' | 'update', recordId: string, recordLabel: string) => {
    try {
      await logAudit({
        userId: user?.id || 'system',
        username: user?.username,
        action,
        tableName: 'backups',
        recordId,
        recordLabel,
        companyId,
      });
    } catch {
      // audit is best-effort
    }
  };

  // ------------------------------------------------------------- create
  const handleBackup = async () => {
    if (!companyId) {
      addToast('error', t('settings.backup.noCompany'));
      return;
    }
    if (encrypt && !password) {
      addToast('error', t('settings.backup.passwordRequired'));
      return;
    }
    if (encrypt && password !== confirmPassword) {
      addToast('error', t('settings.backup.passwordMismatch'));
      return;
    }
    if (destination === 'drive' && !driveConnected) {
      addToast('error', t('settings.backup.driveNotConnected'));
      return;
    }
    setBusy('backing-up');
    try {
      const { tables, warnings } = await readBackupRows(companyId);
      const envelope = await encodeBackup(tables, {
        companyId,
        companyName,
        password: encrypt ? password : undefined,
      });
      const { manifest } = await decodeBackup(envelope, encrypt ? password : undefined);
      const name = buildBackupFileName(companyName);
      const size = new Blob([envelope]).size;
      const destinations: BackupHistoryEntry['destinations'] = {};

      if (destination === 'drive') {
        setBusy('drive');
        const { id } = await driveTransport.uploadBackup(name, envelope);
        destinations.driveFileId = id;
        await refreshDrive();
      } else {
        const { savedToDevice } = await downloadEnvelopeText(name, envelope);
        destinations.local = savedToDevice;
      }

      const entry: BackupHistoryEntry = {
        id: newHistoryId(),
        name,
        size,
        createdAt: new Date().toISOString(),
        kind: 'manual',
        encrypted: encrypt,
        tables: Object.keys(manifest.tables).length,
        rows: manifest.totalRows,
        destinations,
      };
      setHistory(recordHistory(companyId, entry));
      await audit('create', companyId, `Backup ${entry.tables} tables, ${entry.rows} rows → ${destination}`);
      if (warnings.length > 0) {
        flash('success', t('settings.backup.successWithWarnings', { warnings: warnings.length }));
      } else {
        flash('success', t('settings.backup.successMessage', { tables: entry.tables }));
      }
      addToast('success', t('settings.backup.successToast'));
      setPassword('');
      setConfirmPassword('');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      flash('error', t('settings.backup.errorMessage', { error: msg }));
      addToast('error', t('settings.backup.errorToast'));
    } finally {
      setBusy('idle');
    }
  };

  // ------------------------------------------------------------- restore
  const inspectRestoreText = async (name: string, text: string, pwd?: string) => {
    try {
      // The manifest lives OUTSIDE the encrypted payload — readable without
      // the password. Parse it first so an encrypted backup shows its summary
      // and the password field (previously a deadlock: PASSWORD_REQUIRED
      // aborted before the summary was set, so the field never appeared).
      const envelope = parseEnvelopeFile(text);
      // A backup from ANOTHER company is a legitimate migration, not a
      // corruption: warn and let the user choose (continue remaps the data
      // into the active company; cancel keeps everything as it is). The old
      // behaviour hard-refused, which made cross-company restores impossible.
      const companyIdMismatch = !!companyId && envelope.manifest.companyId !== companyId;
      let decoded: DecodedBackup | null = null;
      if (!envelope.manifest.encrypted) {
        decoded = await decodeBackup(text);
      } else if (pwd) {
        decoded = await decodeBackup(text, pwd); // throws WRONG_PASSWORD on mismatch
      } else {
        // Scheduled backups are encrypted with the app-managed key stored
        // (device-vault encrypted) for this company — unlock silently when
        // this file is one of ours, so restore stays a two-click flow.
        const entry = loadHistory(companyId).find((h) => h.name === name && h.scheduledKey);
        if (entry) {
          const stored = await getScheduledPassphrase(companyId).catch(() => null);
          if (stored) {
            try {
              decoded = await decodeBackup(text, stored);
              setRestorePassword(stored);
            } catch {
              decoded = null; // key rotated/lost — fall back to asking the user
            }
          }
        }
      }
      setRestoreText({ name, text });
      setAllowCompanyMismatch(false);
      setRestoreSummary({
        companyName: envelope.manifest.companyName,
        createdAt: envelope.manifest.createdAt,
        tables: Object.keys(envelope.manifest.tables).length,
        rows: envelope.manifest.totalRows,
        encrypted: envelope.manifest.encrypted,
        payloadVerified: !!decoded,
        companyIdMismatch,
        backupCompanyId: envelope.manifest.companyId,
      });
    } catch (err) {
      setRestoreText(null);
      setRestoreSummary(null);
      setAllowCompanyMismatch(false);
      addToast('error', err instanceof Error ? err.message : t('settings.backup.invalidFile'));
    }
  };

  const handlePickFile = async () => {
    try {
      const picked = await pickBackupText();
      if (picked) void inspectRestoreText(picked.name, picked.text);
    } catch (err) {
      addToast('error', err instanceof Error ? err.message : t('settings.backup.errorToast'));
    }
  };

  const handleRestoreOpfs = async (file: OpfsFileInfo) => {
    try {
      const text = await readFromOpfs(file.name);
      await inspectRestoreText(file.name, text);
    } catch (err) {
      addToast('error', err instanceof Error ? err.message : t('settings.backup.errorToast'));
    }
  };

  const handleRestoreDrive = async (file: DriveFile) => {
    setBusy('drive');
    try {
      const text = await driveTransport.downloadBackup(file.id);
      await inspectRestoreText(file.name, text);
    } catch (err) {
      addToast('error', err instanceof Error ? err.message : t('settings.backup.errorToast'));
    } finally {
      setBusy('idle');
    }
  };

  const handleConfirmRestore = async () => {
    // Never return silently: the confirm dialog must always close and the
    // user must always get an explanation when a prerequisite is missing.
    if (!restoreText || !restoreSummary) {
      setConfirmRestore(false);
      flash('error', t('settings.backup.invalidFile'));
      addToast('error', t('settings.backup.invalidFile'));
      return;
    }
    if (!companyId) {
      setConfirmRestore(false);
      flash('error', t('settings.backup.noCompany'));
      addToast('error', t('settings.backup.noCompany'));
      return;
    }
    if (restoreSummary.encrypted && !restorePassword) {
      addToast('error', t('settings.backup.passwordRequired'));
      return;
    }
    setConfirmRestore(false);
    setBusy('restoring');
    try {
      const { tables } = await decodeBackup(
        restoreText.text,
        restoreSummary?.encrypted ? restorePassword || undefined : undefined,
      );
      // Cross-company restore: the user acknowledged the warning, so the
      // data is remapped into the ACTIVE company (its profile is preserved).
      const { restored, warnings } = await applyRestore(companyId, tables, {
        remapCompanyId: restoreSummary?.companyIdMismatch ? companyId : undefined,
      });
      await audit('update', companyId, `Restore ${restored} rows from ${restoreText.name}`);
      flash('success', t('settings.backup.restoreSuccess', { rows: restored }));
      addToast('success', t('settings.backup.restoreSuccess', { rows: restored }));
      if (warnings.length > 0) {
        flash('success', t('settings.backup.successWithWarnings', { warnings: warnings.length }));
      }
      setRestoreText(null);
      setRestoreSummary(null);
      setRestorePassword('');
      setAllowCompanyMismatch(false);
      // Reload so every screen re-reads the restored data.
      window.setTimeout(() => window.location.reload(), 1500);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      flash('error', t('settings.backup.errorMessage', { error: msg }));
      addToast('error', msg || t('settings.backup.errorToast'));
    } finally {
      setBusy('idle');
    }
  };

  // ---------------------------------------------------------------- drive
  const handleSaveClientId = async () => {
    if (!companyId) return;
    try {
      await setBackupSetting(companyId, 'backup.googleClientId', clientId.trim());
      setDriveStatus(null);
      setDriveFiles([]);
      addToast('success', t('settings.backup.clientIdSaved'));
    } catch (err) {
      addToast('error', err instanceof Error ? err.message : t('settings.backup.errorToast'));
    }
  };

  const handleDriveConnect = async () => {
    setBusy('drive');
    try {
      const status = await driveTransport.connect();
      setDriveStatus(status);
      setDriveFiles(await driveTransport.listBackups());
      addToast('success', t('settings.backup.connected'));
    } catch (err) {
      addToast('error', err instanceof Error ? err.message : t('settings.backup.errorToast'));
    } finally {
      setBusy('idle');
    }
  };

  const handleDriveDisconnect = async () => {
    try {
      await driveTransport.disconnect();
    } catch {
      // local state is already dropped below — disconnect is best-effort
    }
    setDriveStatus({ connected: false, email: null, configured: driveStatus?.configured ?? false });
    setDriveFiles([]);
  };

  const handleDriveDelete = async (file: DriveFile) => {
    try {
      await driveTransport.deleteBackup(file.id);
      setDriveFiles((list) => list.filter((f) => f.id !== file.id));
      addToast('success', t('settings.backup.driveDeleted'));
    } catch (err) {
      addToast('error', err instanceof Error ? err.message : t('settings.backup.errorToast'));
    }
  };

  // ------------------------------------------------------------- schedule
  const handleSaveSchedule = async () => {
    if (!companyId) return;
    setScheduleSaving(true);
    try {
      const normalized = normalizeSchedule(schedule);
      let revealedKey: string | null = null;
      if (normalized.encrypt) {
        const ensured = await ensureScheduledPassphrase(companyId);
        if (ensured.isNew) revealedKey = ensured.passphrase;
      }
      const saved = await saveBackupSchedule(companyId, normalized);
      setSchedule(saved);
      setLastScheduleError(null);
      if (revealedKey) setSchedKeyReveal(revealedKey);
      addToast('success', t('settings.backup.scheduleSaved'));
      await audit('update', companyId, `Backup schedule ${saved.frequency} -> ${saved.destinations.join(',')}`);
    } catch (err) {
      addToast('error', err instanceof Error ? err.message : t('settings.backup.errorToast'));
    } finally {
      setScheduleSaving(false);
    }
  };

  const handleDeleteHistory = async (entry: BackupHistoryEntry) => {
    setDeleteTarget(null);
    try {
      if (entry.destinations.opfs) {
        try {
          await deleteFromOpfs(entry.name);
        } catch {
          // copy may already be gone
        }
        await refreshOpfs();
      }
      if (entry.destinations.driveFileId && driveConnected) {
        try {
          await driveTransport.deleteBackup(entry.destinations.driveFileId);
          await refreshDrive();
        } catch {
          // keep metadata deletion going
        }
      }
    } finally {
      setHistory(removeHistory(companyId, entry.id));
    }
  };

  const lastBackup = history[0] ?? null;
  const destinationBadge = (entry: BackupHistoryEntry) => {
    const parts: string[] = [];
    if (entry.destinations.local) parts.push(t('settings.backup.localBadge'));
    if (entry.destinations.opfs) parts.push(t('settings.backup.opfsBadge'));
    if (entry.destinations.driveFileId) parts.push(t('settings.backup.driveBadge'));
    return parts.join(' · ') || '—';
  };

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader
        title={t('settings.backup.title')}
        subtitle={t('settings.backup.subtitle')}
        icon={<Database size={22} />}
      />

      {notice && (
        <div
          className={
            notice.kind === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800 rounded-lg p-4 flex items-center gap-3'
              : 'bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 rounded-lg p-4 flex items-center gap-3'
          }
        >
          {notice.kind === 'success' ? (
            <Check size={20} className="text-emerald-600 shrink-0" />
          ) : (
            <AlertCircle size={20} className="text-rose-600 shrink-0" />
          )}
          <p
            className={
              notice.kind === 'success'
                ? 'text-emerald-700 dark:text-emerald-300 text-sm'
                : 'text-rose-700 dark:text-rose-300 text-sm'
            }
          >
            {notice.text}
          </p>
        </div>
      )}

      {/* Status */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card>
          <div className="p-4 flex items-center gap-3">
            <span className="w-10 h-10 rounded-xl bg-primary-50 dark:bg-primary-900/30 flex items-center justify-center shrink-0">
              <Clock size={18} className="text-primary-600 dark:text-primary-400" />
            </span>
            <div className="min-w-0">
              <p className="form-label">{t('settings.backup.lastBackup')}</p>
              <p className="text-sm font-semibold truncate">
                {lastBackup ? formatDateTime(lastBackup.createdAt) : t('settings.backup.neverBackedUp')}
              </p>
            </div>
          </div>
        </Card>
        <Card>
          <div className="p-4 flex items-center gap-3">
            <span className="w-10 h-10 rounded-xl bg-gold-100 dark:bg-gold-900/30 flex items-center justify-center shrink-0">
              <FileArchive size={18} className="text-gold-600 dark:text-gold-400" />
            </span>
            <div className="min-w-0">
              <p className="form-label">{t('settings.backup.totalBackups')}</p>
              <p className="text-sm font-semibold tabular">{history.length}</p>
            </div>
          </div>
        </Card>
        <Card>
          <div className="p-4 flex items-center gap-3">
            <span className="w-10 h-10 rounded-xl bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center shrink-0">
              <ShieldCheck size={18} className="text-emerald-600 dark:text-emerald-400" />
            </span>
            <div className="min-w-0">
              <p className="form-label">{t('settings.backup.autoBackup')}</p>
              <p className="text-sm font-semibold truncate">
                {schedule.enabled
                  ? t('settings.backup.nextRun', {
                      date: nextScheduledRun(schedule)
                        ? formatDateTime(nextScheduledRun(schedule)!.toISOString())
                        : '—',
                    })
                  : t('settings.backup.noSchedule')}
              </p>
            </div>
          </div>
        </Card>
      </div>

      {/* Create */}
      <Card>
        <div className="p-6">
          <h3 className="text-lg font-semibold mb-1">{t('settings.backup.createTitle')}</h3>
          <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">{t('settings.backup.createDesc')}</p>

          <p className="form-label mb-2">{t('settings.backup.destination')}</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-4">
            <button
              type="button"
              onClick={() => setDestination('local')}
              aria-pressed={destination === 'local'}
              className={`flex items-center gap-3 rounded-xl border-2 p-3 text-start transition-all ${
                destination === 'local'
                  ? 'border-primary-500 bg-primary-50 dark:bg-primary-900/20'
                  : 'border-slate-200 dark:border-slate-700 hover:border-slate-300'
              }`}
            >
              <HardDrive size={20} className="text-primary-600 dark:text-primary-400 shrink-0" />
              <span>
                <span className="block text-sm font-semibold">{t('settings.backup.destLocal')}</span>
                <span className="block text-xs text-slate-500 dark:text-slate-400">
                  {filePickersSupported()
                    ? t('settings.backup.destLocalDesc')
                    : t('settings.backup.destLocalFallback')}
                </span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => setDestination('drive')}
              aria-pressed={destination === 'drive'}
              className={`flex items-center gap-3 rounded-xl border-2 p-3 text-start transition-all ${
                destination === 'drive'
                  ? 'border-primary-500 bg-primary-50 dark:bg-primary-900/20'
                  : 'border-slate-200 dark:border-slate-700 hover:border-slate-300'
              }`}
            >
              <Cloud size={20} className="text-sky-600 dark:text-sky-400 shrink-0" />
              <span>
                <span className="block text-sm font-semibold">{t('settings.backup.destDrive')}</span>
                <span className="block text-xs text-slate-500 dark:text-slate-400">{t('settings.backup.destDriveDesc')}</span>
              </span>
            </button>
          </div>

          {destination === 'drive' && !driveConnected && (
            <p className="text-xs text-amber-600 dark:text-amber-400 mb-4 flex items-center gap-1.5">
              <AlertTriangle size={14} className="shrink-0" />
              {t('settings.backup.driveNotConnected')}
            </p>
          )}

          <label className="flex items-center justify-between rounded-xl border border-slate-200 dark:border-slate-700 p-3 mb-4 cursor-pointer">
            <span className="flex items-center gap-2 text-sm font-medium">
              <KeyRound size={16} className="text-gold-600 dark:text-gold-400" />
              {t('settings.backup.encrypt')}
            </span>
            <input
              type="checkbox"
              checked={encrypt}
              onChange={(e) => setEncrypt(e.target.checked)}
              className="w-5 h-5 accent-primary-600"
              aria-label={t('settings.backup.encrypt')}
            />
          </label>
          {encrypt && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
              <Input
                label={t('settings.backup.password')}
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
              />
              <Input
                label={t('settings.backup.confirmPassword')}
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                autoComplete="new-password"
              />
            </div>
          )}

          <Can action="create" module="settings">
            <Button
              variant="primary"
              className="w-full sm:w-auto"
              leftIcon={<Download size={18} />}
              onClick={handleBackup}
              isLoading={busy === 'backing-up' || busy === 'drive'}
              disabled={!companyId || busy !== 'idle'}
            >
              {busy === 'backing-up' ? t('settings.backup.creatingBackup') : t('settings.backup.create')}
            </Button>
          </Can>
        </div>
      </Card>

      {/* Restore */}
      <Card>
        <div className="p-6">
          <h3 className="text-lg font-semibold mb-1">{t('settings.backup.restoreTitle')}</h3>
          <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">{t('settings.backup.restoreDesc')}</p>
          <div className="flex flex-wrap gap-2 mb-4">
            <Button variant="secondary" leftIcon={<FolderDown size={16} />} onClick={handlePickFile} disabled={busy !== 'idle'}>
              {t('settings.backup.sourceFile')}
            </Button>
            <Button
              variant="secondary"
              leftIcon={<HardDrive size={16} />}
              onClick={() => {
                void refreshOpfs();
                setOpfsPickerOpen(true);
              }}
              disabled={busy !== 'idle'}
              title={t('settings.backup.sourceOpfs')}
            >
              {t('settings.backup.sourceOpfs')} ({opfsFiles.length})
            </Button>
            <Can action="edit" module="settings">
              <Button
                variant="secondary"
                leftIcon={<RotateCcw size={16} />}
                onClick={() => restoreSummary && setConfirmRestore(true)}
                isLoading={busy === 'restoring'}
                disabled={
                  !restoreSummary ||
                  busy !== 'idle' ||
                  (restoreSummary.companyIdMismatch && !allowCompanyMismatch)
                }
              >
                {t('settings.backup.restore')}
              </Button>
            </Can>
          </div>

          {restoreSummary ? (
            <div className="rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-900/10 p-4 space-y-1 text-sm">
              <p className="flex items-center gap-2 font-semibold text-emerald-700 dark:text-emerald-300">
                <ShieldCheck size={16} />
                {restoreSummary.payloadVerified || !restoreSummary.encrypted
                  ? t('settings.backup.verifyOk')
                  : t('settings.backup.encryptedHint')}
              </p>
              <p className="text-slate-600 dark:text-slate-300">
                {t('settings.backup.manifestSummary', {
                  tables: restoreSummary.tables,
                  rows: restoreSummary.rows,
                  date: formatDateTime(restoreSummary.createdAt),
                })}
              </p>
              {restoreSummary.encrypted && (
                <div className="pt-2 max-w-sm">
                  <Input
                    label={t('settings.backup.password')}
                    type="password"
                    value={restorePassword}
                    onChange={(e) => setRestorePassword(e.target.value)}
                    autoComplete="current-password"
                  />
                </div>
              )}
            </div>
          ) : (
            <p className="text-xs text-slate-400">{t('settings.backup.noFileSelected')}</p>
          )}

          {restoreSummary?.companyIdMismatch && (
            <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-4 space-y-3 text-sm">
              <p className="flex items-start gap-2 font-semibold text-amber-800 dark:text-amber-300">
                <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                {t('settings.backup.companyMismatchTitle')}
              </p>
              <p className="text-amber-800/90 dark:text-amber-200/80">
                {t('settings.backup.companyMismatchDesc')}
              </p>
              <label className="flex items-start gap-2 cursor-pointer text-amber-900 dark:text-amber-200">
                <input
                  type="checkbox"
                  checked={allowCompanyMismatch}
                  onChange={(e) => setAllowCompanyMismatch(e.target.checked)}
                  className="mt-1 w-4 h-4 accent-amber-600"
                />
                <span>{t('settings.backup.companyMismatchConfirm')}</span>
              </label>
            </div>
          )}
        </div>
      </Card>

      {/* Scheduled automatic backups */}
      <Card>
        <div className="p-6">
          <div className="flex items-center justify-between gap-3 mb-1">
            <h3 className="text-lg font-semibold flex items-center gap-2">
              <CalendarClock size={20} className="text-primary-600 dark:text-primary-400" />
              {t('settings.backup.scheduleTitle')}
            </h3>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={schedule.enabled}
                onChange={(e) => setSchedule((s) => ({ ...s, enabled: e.target.checked }))}
                className="w-5 h-5 accent-primary-600"
                aria-label={t('settings.backup.scheduleEnable')}
              />
              <span className="text-slate-500 dark:text-slate-400">{t('settings.backup.scheduleEnable')}</span>
            </label>
          </div>
          <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">{t('settings.backup.scheduleDesc')}</p>

          {lastScheduleError && (
            <div className="rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-3 mb-4 flex items-start gap-2 text-sm text-amber-800 dark:text-amber-200">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <span>{t('settings.backup.lastScheduleError', { error: lastScheduleError })}</span>
            </div>
          )}

          <div className={schedule.enabled ? 'space-y-4' : 'space-y-4 opacity-50 pointer-events-none'}>
            <div>
              <p className="form-label mb-2">{t('settings.backup.scheduleFrequency')}</p>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    ['daily', 'settings.backup.freqDaily'],
                    ['weekly', 'settings.backup.freqWeekly'],
                    ['every-hours', 'settings.backup.freqInterval'],
                  ] as const
                ).map(([value, labelKey]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={schedule.frequency === value}
                    onClick={() => setSchedule((s) => ({ ...s, frequency: value }))}
                    className={`rounded-xl border-2 p-2.5 text-sm font-semibold transition-all ${
                      schedule.frequency === value
                        ? 'border-primary-500 bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300'
                        : 'border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:border-slate-300'
                    }`}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {schedule.frequency === 'weekly' && (
                <div>
                  <label className="form-label block mb-1">{t('settings.backup.scheduleWeekday')}</label>
                  <select
                    value={schedule.weekday}
                    onChange={(e) => setSchedule((s) => ({ ...s, weekday: Number(e.target.value) }))}
                    className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500"
                  >
                    {[0, 1, 2, 3, 4, 5, 6].map((d) => (
                      <option key={d} value={d}>
                        {t(`settings.backup.weekday${d}`)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {schedule.frequency !== 'every-hours' && (
                <div>
                  <label className="form-label block mb-1">{t('settings.backup.scheduleTime')}</label>
                  <input
                    type="time"
                    value={schedule.timeOfDay}
                    onChange={(e) => setSchedule((s) => ({ ...s, timeOfDay: e.target.value }))}
                    dir="ltr"
                    className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500"
                  />
                </div>
              )}
              {schedule.frequency === 'every-hours' && (
                <div>
                  <label className="form-label block mb-1">{t('settings.backup.scheduleIntervalHours')}</label>
                  <input
                    type="number"
                    min={1}
                    max={168}
                    value={schedule.intervalHours}
                    onChange={(e) => setSchedule((s) => ({ ...s, intervalHours: Number(e.target.value) }))}
                    dir="ltr"
                    className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500"
                  />
                </div>
              )}
              <div>
                <label className="form-label block mb-1">{t('settings.backup.scheduleRetention')}</label>
                <input
                  type="number"
                  min={1}
                  max={90}
                  value={schedule.retention}
                  onChange={(e) => setSchedule((s) => ({ ...s, retention: Number(e.target.value) }))}
                  dir="ltr"
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500"
                />
                <p className="text-[11px] text-slate-400 mt-1">{t('settings.backup.retentionHint')}</p>
              </div>
            </div>

            <div>
              <p className="form-label mb-2">{t('settings.backup.scheduleDestinations')}</p>
              <div className="flex flex-wrap gap-2">
                <label
                  className={`flex items-center gap-2 rounded-xl border-2 px-3 py-2 text-sm cursor-pointer transition-all ${
                    schedule.destinations.includes('opfs')
                      ? 'border-primary-500 bg-primary-50 dark:bg-primary-900/20'
                      : 'border-slate-200 dark:border-slate-700'
                  } ${opfsSupported() ? '' : 'opacity-50'}`}
                >
                  <input
                    type="checkbox"
                    checked={schedule.destinations.includes('opfs')}
                    disabled={!opfsSupported()}
                    onChange={(e) =>
                      setSchedule((s) => ({
                        ...s,
                        destinations: e.target.checked
                          ? [...new Set([...s.destinations, 'opfs' as const])]
                          : s.destinations.filter((d) => d !== 'opfs'),
                      }))
                    }
                    className="w-4 h-4 accent-primary-600"
                  />
                  <HardDrive size={16} className="text-primary-600 dark:text-primary-400" />
                  {t('settings.backup.destDevice')}
                </label>
                <label
                  className={`flex items-center gap-2 rounded-xl border-2 px-3 py-2 text-sm cursor-pointer transition-all ${
                    schedule.destinations.includes('drive')
                      ? 'border-primary-500 bg-primary-50 dark:bg-primary-900/20'
                      : 'border-slate-200 dark:border-slate-700'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={schedule.destinations.includes('drive')}
                    onChange={(e) =>
                      setSchedule((s) => ({
                        ...s,
                        destinations: e.target.checked
                          ? [...new Set([...s.destinations, 'drive' as const])]
                          : s.destinations.filter((d) => d !== 'drive'),
                      }))
                    }
                    className="w-4 h-4 accent-primary-600"
                  />
                  <Cloud size={16} className="text-sky-600 dark:text-sky-400" />
                  Google Drive
                  {!driveConnected && (
                    <span className="text-[11px] text-amber-600 dark:text-amber-400">
                      ({t('settings.backup.driveNotConnected')})
                    </span>
                  )}
                </label>
              </div>
              {!opfsSupported() && (
                <p className="text-xs text-amber-600 dark:text-amber-400 mt-2">
                  {t('settings.backup.autoUnsupported')}
                </p>
              )}
            </div>

            <label className="flex items-start justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-700 p-3 cursor-pointer">
              <span>
                <span className="flex items-center gap-2 text-sm font-medium">
                  <KeyRound size={16} className="text-gold-600 dark:text-gold-400" />
                  {t('settings.backup.scheduleEncrypt')}
                </span>
                <span className="block text-xs text-slate-500 dark:text-slate-400 mt-1">
                  {t('settings.backup.scheduleEncryptDesc')}
                </span>
              </span>
              <input
                type="checkbox"
                checked={schedule.encrypt}
                onChange={(e) => setSchedule((s) => ({ ...s, encrypt: e.target.checked }))}
                className="w-5 h-5 accent-primary-600 mt-0.5 shrink-0"
                aria-label={t('settings.backup.scheduleEncrypt')}
              />
            </label>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-slate-400">
                {schedule.enabled && nextScheduledRun(schedule)
                  ? t('settings.backup.nextRun', {
                      date: formatDateTime(nextScheduledRun(schedule)!.toISOString()),
                    })
                  : t('settings.backup.noSchedule')}
                {schedule.lastRunAt
                  ? ` · ${t('settings.backup.lastAutoRun', { date: formatDateTime(new Date(schedule.lastRunAt).toISOString()) })}`
                  : ''}
              </p>
              <Can action="edit" module="settings">
                <Button variant="primary" size="sm" onClick={handleSaveSchedule} isLoading={scheduleSaving}>
                  {t('settings.backup.scheduleSave')}
                </Button>
              </Can>
            </div>
          </div>
          {opfsFiles.length > 0 ? (
            <div className="space-y-2">
              {opfsFiles.map((f) => (
                <div
                  key={f.name}
                  className="flex items-center justify-between gap-2 py-2 px-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <HardDrive size={15} className="text-slate-400 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{f.name}</p>
                      <p className="text-xs text-slate-400 tabular">
                        {formatBytes(f.size)} · {formatDateTime(f.modifiedAt)}
                      </p>
                    </div>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <Button size="sm" variant="ghost" onClick={() => handleRestoreOpfs(f)} title={t('settings.backup.restore')}>
                      <RotateCcw size={14} />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      title={t('settings.backup.driveActionDownload')}
                      onClick={() =>
                        readFromOpfs(f.name)
                          .then((text) => downloadEnvelopeText(f.name, text))
                          .catch((err) => addToast('error', err instanceof Error ? err.message : t('settings.backup.errorToast')))
                      }
                    >
                      <Download size={14} />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      title={t('settings.common.delete')}
                      onClick={() => deleteFromOpfs(f.name).then(() => refreshOpfs()).catch(() => {})}
                    >
                      <Trash2 size={14} className="text-rose-500" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-400">{t('settings.backup.opfsEmpty')}</p>
          )}
        </div>
      </Card>

      {/* Google Drive */}
      <Card>
        <div className="p-6">
          <div className="flex items-center justify-between gap-3 mb-1">
            <h3 className="text-lg font-semibold flex items-center gap-2">
              {driveConnected ? (
                <Cloud size={20} className="text-sky-600 dark:text-sky-400" />
              ) : (
                <CloudOff size={20} className="text-slate-400" />
              )}
              {t('settings.backup.driveTitle')}
            </h3>
            {driveConnected && (
              <span className="flex items-center gap-2 text-sm text-emerald-600 dark:text-emerald-400 min-w-0">
                <Check size={16} className="shrink-0" />
                <span className="truncate" dir="ltr">
                  {driveStatus?.email
                    ? t('settings.backup.driveConnectedAs', { email: driveStatus.email })
                    : t('settings.backup.connected')}
                </span>
              </span>
            )}
          </div>
          <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">{t('settings.backup.driveDesc')}</p>

          {driveConnected ? (
            <div className="flex flex-wrap items-center gap-2 mb-4">
              <Button size="sm" variant="secondary" onClick={handleDriveDisconnect}>
                {t('settings.backup.disconnect')}
              </Button>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={handleDriveConnect}
                disabled={!driveStatus?.configured || busy !== 'idle'}
                className="flex items-center gap-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-4 py-2.5 text-sm font-semibold text-slate-700 dark:text-slate-200 shadow-sm hover:shadow transition-all disabled:opacity-50 disabled:cursor-not-allowed mb-3"
              >
                <GoogleG />
                {busy === 'drive'
                  ? t('settings.backup.driveSigningIn')
                  : t('settings.backup.driveSignIn')}
              </button>
              <p className="text-xs text-slate-400 mb-3">{t('settings.backup.driveSignInDesc')}</p>
              {driveStatus && !driveStatus.configured && (
                <p className="text-xs text-amber-600 dark:text-amber-400 mb-3 flex items-start gap-1.5">
                  <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                  {t('settings.backup.driveNotConfigured')}
                </p>
              )}
            </>
          )}

          <details className="group mb-4">
            <summary className="text-xs font-medium text-slate-500 dark:text-slate-400 cursor-pointer select-none">
              {t('settings.backup.driveAdminSetup')} · {t('settings.backup.driveAdvanced')}
            </summary>
            <div className="mt-3 space-y-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/40 p-4">
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                {t('settings.backup.driveAdminSetupDesc')}
              </p>
              <div className="flex flex-col sm:flex-row gap-2">
                <div className="flex-1">
                  <Input
                    label={t('settings.backup.clientId')}
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                    dir="ltr"
                    placeholder="xxxx.apps.googleusercontent.com"
                  />
                </div>
                <div className="flex items-end">
                  <Button variant="secondary" onClick={handleSaveClientId} disabled={!companyId}>
                    {t('settings.common.save')}
                  </Button>
                </div>
              </div>
              <p className="text-xs text-slate-400">{t('settings.backup.clientIdDesc')}</p>
            </div>
          </details>
          {driveConnected && (
            <div className="space-y-2">
              {driveFiles.length === 0 && <p className="text-xs text-slate-400">{t('settings.backup.driveEmpty')}</p>}
              {driveFiles.map((f) => (
                <div
                  key={f.id}
                  className="flex items-center justify-between gap-2 py-2 px-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <FileArchive size={15} className="text-slate-400 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{f.name}</p>
                      <p className="text-xs text-slate-400 tabular">
                        {formatBytes(f.size)} · {formatDateTime(f.modifiedTime)}
                      </p>
                    </div>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <Button size="sm" variant="ghost" title={t('settings.backup.restore')} onClick={() => handleRestoreDrive(f)}>
                      <RotateCcw size={14} />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      title={t('settings.backup.driveActionDownload')}
                      onClick={() =>
                        driveTransport
                          .downloadBackup(f.id)
                          .then((text) => downloadEnvelopeText(f.name.endsWith(BACKUP_FILE_EXTENSION) ? f.name : `${f.name}${BACKUP_FILE_EXTENSION}`, text))
                          .catch((err) => addToast('error', err instanceof Error ? err.message : t('settings.backup.errorToast')))
                      }
                    >
                      <Download size={14} />
                    </Button>
                    <Button size="sm" variant="ghost" title={t('settings.common.delete')} onClick={() => handleDriveDelete(f)}>
                      <Trash2 size={14} className="text-rose-500" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      {/* History */}
      <Card>
        <div className="p-4">
          <h3 className="font-semibold mb-4">{t('settings.backup.recentTitle')}</h3>
          {history.length === 0 ? (
            <p className="text-xs text-slate-400 py-4 text-center">{t('settings.backup.historyEmpty')}</p>
          ) : (
            <div className="space-y-2">
              {history.map((entry) => (
                <div
                  key={entry.id}
                  className="flex items-center justify-between gap-2 py-2 px-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <FileArchive size={16} className="text-slate-400 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{entry.name}</p>
                      <p className="text-xs text-slate-400 tabular">
                        {formatDateTime(entry.createdAt)} · {formatBytes(entry.size)} ·{' '}
                        {entry.kind === 'auto' ? t('settings.backup.typeAuto') : t('settings.backup.typeManual')} ·{' '}
                        {destinationBadge(entry)}
                        {entry.encrypted ? ` · ${t('settings.backup.encryptedBadge')}` : ''}
                      </p>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    title={t('settings.common.delete')}
                    onClick={() => setDeleteTarget(entry)}
                  >
                    <Trash2 size={14} className="text-rose-500" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      <ConfirmDialog
        isOpen={confirmRestore}
        onClose={() => setConfirmRestore(false)}
        onConfirm={handleConfirmRestore}
        title={t('settings.backup.restoreConfirmTitle')}
        message={
          restoreSummary?.companyIdMismatch
            ? `${t('settings.backup.restoreConfirmMessage', { name: restoreText?.name ?? '' })}\n\n${t('settings.backup.companyMismatchWarning')}`
            : t('settings.backup.restoreConfirmMessage', { name: restoreText?.name ?? '' })
        }
        confirmText={
          restoreSummary?.companyIdMismatch
            ? t('settings.backup.restoreAnyway')
            : t('settings.backup.restore')
        }
        variant="danger"
      />
      <ConfirmDialog
        isOpen={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && handleDeleteHistory(deleteTarget)}
        title={t('settings.backup.deleteConfirmTitle')}
        message={t('settings.backup.deleteConfirmMessage', { name: deleteTarget?.name ?? '' })}
        confirmText={t('settings.common.delete')}
        variant="danger"
      />

      {/* Restore-from-OPFS picker */}
      <Modal
        isOpen={opfsPickerOpen}
        onClose={() => setOpfsPickerOpen(false)}
        title={t('settings.backup.sourceOpfs')}
        size="md"
      >
        {opfsFiles.length === 0 ? (
          <p className="text-sm text-slate-400 py-4 text-center">{t('settings.backup.opfsEmpty')}</p>
        ) : (
          <div className="space-y-2">
            {opfsFiles.map((f) => (
              <button
                key={f.name}
                type="button"
                onClick={() => {
                  setOpfsPickerOpen(false);
                  void handleRestoreOpfs(f);
                }}
                className="w-full flex items-center justify-between gap-2 py-2.5 px-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-primary-400 transition-colors text-start"
              >
                <span className="min-w-0">
                  <span className="block text-sm font-medium truncate">{f.name}</span>
                  <span className="block text-xs text-slate-400 tabular">
                    {formatBytes(f.size)} · {formatDateTime(f.modifiedAt)}
                  </span>
                </span>
                <RotateCcw size={16} className="text-primary-600 dark:text-primary-400 shrink-0" />
              </button>
            ))}
          </div>
        )}
      </Modal>

      {/* One-time reveal of the generated scheduled-backup key */}
      <Modal
        isOpen={schedKeyReveal !== null}
        onClose={() => setSchedKeyReveal(null)}
        title={t('settings.backup.schedKeyTitle')}
        size="md"
      >
        <div className="space-y-4">
          <p className="text-sm text-slate-500 dark:text-slate-400">{t('settings.backup.schedKeyDesc')}</p>
          <div className="flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/60 p-3">
            <code className="flex-1 text-sm font-mono break-all select-all" dir="ltr">
              {schedKeyReveal}
            </code>
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Copy size={14} />}
              onClick={() => {
                if (schedKeyReveal) void navigator.clipboard?.writeText(schedKeyReveal).catch(() => undefined);
              }}
            >
              {t('settings.backup.copyKey')}
            </Button>
          </div>
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => setSchedKeyReveal(null)}>
              {t('settings.backup.keySavedAck')}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default BackupPage;
