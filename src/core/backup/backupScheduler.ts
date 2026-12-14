/**
 * Backup schedule model — pure planning logic, no IO.
 *
 * A schedule says WHEN automatic backups run (daily at a local time,
 * weekly on a weekday, or every N hours), WHERE they go (this device's
 * OPFS store and/or Google Drive), how many generations to keep per
 * destination, and whether scheduled copies are encrypted with the
 * app-managed scheduled key. The runtime (backupService) loads/saves it
 * as one settings JSON and ticks it; this module only decides.
 */

export type BackupFrequency = 'daily' | 'weekly' | 'every-hours';
export type BackupDestinationKind = 'opfs' | 'drive';

export interface BackupSchedule {
  enabled: boolean;
  frequency: BackupFrequency;
  /** Local wall-clock "HH:mm" for daily/weekly runs. */
  timeOfDay: string;
  /** 0 (Sunday) .. 6 (Saturday) for weekly runs. */
  weekday: number;
  /** 1..168 hours for every-hours runs. */
  intervalHours: number;
  destinations: BackupDestinationKind[];
  /** Generations kept per destination (newest retained, older pruned). */
  retention: number;
  /** Encrypt scheduled copies with the app-managed scheduled key. */
  encrypt: boolean;
  /** Epoch ms of the last completed scheduled run (null = never). */
  lastRunAt: number | null;
}

export const BACKUP_SCHEDULE_SETTING_KEY = 'backup.schedule.v1';
export const DEFAULT_TIME_OF_DAY = '02:00';
export const DEFAULT_RETENTION = 7;
export const MIN_RETENTION = 1;
export const MAX_RETENTION = 90;
export const MIN_INTERVAL_HOURS = 1;
export const MAX_INTERVAL_HOURS = 24 * 7;

export const DEFAULT_BACKUP_SCHEDULE: BackupSchedule = {
  enabled: false,
  frequency: 'daily',
  timeOfDay: DEFAULT_TIME_OF_DAY,
  weekday: 5, // Friday — weekend-morning backup feels right for local ERPs
  intervalHours: 12,
  destinations: ['opfs'],
  retention: DEFAULT_RETENTION,
  encrypt: false,
  lastRunAt: null,
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeTimeOfDay(value: unknown): string {
  if (typeof value === 'string') {
    const m = value.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (m) {
      const h = Number(m[1]);
      const min = Number(m[2]);
      if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
        return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
      }
    }
  }
  return DEFAULT_TIME_OF_DAY;
}

/** Parse/normalize any stored shape (legacy rows included) into a schedule. */
export function normalizeSchedule(raw: unknown): BackupSchedule {
  const base: BackupSchedule = { ...DEFAULT_BACKUP_SCHEDULE, destinations: [...DEFAULT_BACKUP_SCHEDULE.destinations] };
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Record<string, unknown>;
  const frequency: BackupFrequency =
    r.frequency === 'weekly' || r.frequency === 'every-hours' ? r.frequency : 'daily';
  const destinations = Array.isArray(r.destinations)
    ? (['opfs', 'drive'] as BackupDestinationKind[]).filter((d) => (r.destinations as unknown[]).includes(d))
    : base.destinations;
  return {
    enabled: r.enabled === true,
    frequency,
    timeOfDay: normalizeTimeOfDay(r.timeOfDay),
    weekday: clampInt(r.weekday, 0, 6, base.weekday),
    intervalHours: clampInt(r.intervalHours, MIN_INTERVAL_HOURS, MAX_INTERVAL_HOURS, base.intervalHours),
    destinations: destinations.length > 0 ? destinations : ['opfs'],
    retention: clampInt(r.retention, MIN_RETENTION, MAX_RETENTION, DEFAULT_RETENTION),
    encrypt: r.encrypt === true,
    lastRunAt:
      typeof r.lastRunAt === 'number' && Number.isFinite(r.lastRunAt) && r.lastRunAt > 0 ? r.lastRunAt : null,
  };
}

function atTimeOfDay(day: Date, timeOfDay: string): Date {
  const [h, m] = timeOfDay.split(':').map(Number);
  const d = new Date(day);
  d.setHours(h || 0, m || 0, 0, 0);
  return d;
}

/**
 * The next run strictly after `from`. For daily/weekly this is the next
 * wall-clock slot; for every-hours it is anchored on the last run
 * (or on `from` when never run, so the first run lands one interval out).
 */
export function computeNextRun(schedule: BackupSchedule, from: Date): Date {
  const s = normalizeSchedule(schedule);
  if (s.frequency === 'every-hours') {
    const anchor = s.lastRunAt ? new Date(s.lastRunAt) : from;
    return new Date(anchor.getTime() + s.intervalHours * 60 * 60 * 1000);
  }
  if (s.frequency === 'weekly') {
    for (let add = 0; add < 8; add++) {
      const day = new Date(from);
      day.setDate(day.getDate() + add);
      const candidate = atTimeOfDay(day, s.timeOfDay);
      if (candidate.getDay() === s.weekday && candidate.getTime() > from.getTime()) return candidate;
    }
  }
  const today = atTimeOfDay(from, s.timeOfDay);
  if (today.getTime() > from.getTime()) return today;
  const tomorrow = atTimeOfDay(from, s.timeOfDay);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return tomorrow;
}

/**
 * Is a run due right now? Enabled + the slot computed from the last run
 * has passed — which also catches up runs missed while the app was
 * closed (the slot stays in the past until the next launch runs it).
 * A never-run schedule is due immediately: the first backup lands within
 * a minute of enabling (visible in history), then the regular cadence
 * anchors on that run. No stored "enabled at" guessing needed.
 */
export function isScheduleDue(schedule: BackupSchedule, now: Date = new Date()): boolean {
  const s = normalizeSchedule(schedule);
  if (!s.enabled) return false;
  if (s.lastRunAt === null) return true;
  const anchor = new Date(s.lastRunAt);
  return computeNextRun(s, anchor).getTime() <= now.getTime();
}

/** Human-ahead planning helper for the UI: next run instant or null. */
export function nextScheduledRun(schedule: BackupSchedule, now: Date = new Date()): Date | null {
  const s = normalizeSchedule(schedule);
  if (!s.enabled) return null;
  if (isScheduleDue(s, now)) return now;
  return computeNextRun(s, now);
}

/**
 * Retention plan: given file descriptors ASSUMED sorted newest-first,
 * return the names/ids beyond `keep` that should be deleted.
 */
export function planRetention<T extends { modifiedMs: number }>(files: T[], keep: number): T[] {
  const k = clampInt(keep, MIN_RETENTION, MAX_RETENTION, DEFAULT_RETENTION);
  if (files.length <= k) return [];
  return files.slice(k);
}
