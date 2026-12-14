import { describe, it, expect } from 'vitest';
import {
  DEFAULT_BACKUP_SCHEDULE,
  computeNextRun,
  isScheduleDue,
  nextScheduledRun,
  normalizeSchedule,
  normalizeTimeOfDay,
  planRetention,
  type BackupSchedule,
} from './backupScheduler';

const sched = (patch: Partial<BackupSchedule>): BackupSchedule => ({
  ...DEFAULT_BACKUP_SCHEDULE,
  destinations: [...DEFAULT_BACKUP_SCHEDULE.destinations],
  ...patch,
});

describe('normalizeSchedule', () => {
  it('defaults and clamps hostile input', () => {
    expect(normalizeSchedule(null)).toEqual(DEFAULT_BACKUP_SCHEDULE);
    expect(normalizeSchedule('junk' as unknown)).toEqual(DEFAULT_BACKUP_SCHEDULE);
    const s = normalizeSchedule({
      enabled: true,
      frequency: 'weekly',
      timeOfDay: '9:5',
      weekday: 99,
      intervalHours: 0,
      destinations: ['drive', 'bogus'],
      retention: 500,
      encrypt: 'yes',
      lastRunAt: -5,
    });
    expect(s.enabled).toBe(true);
    expect(s.frequency).toBe('weekly');
    expect(s.timeOfDay).toBe('02:00'); // "9:5" is not HH:mm
    expect(s.weekday).toBe(6);
    expect(s.intervalHours).toBe(1);
    expect(s.destinations).toEqual(['drive']);
    expect(s.retention).toBe(90);
    expect(s.encrypt).toBe(false);
    expect(s.lastRunAt).toBeNull();
  });

  it('normalizes times and guarantees at least one destination', () => {
    expect(normalizeTimeOfDay('2:00')).toBe('02:00');
    expect(normalizeTimeOfDay('23:59')).toBe('23:59');
    expect(normalizeTimeOfDay('24:00')).toBe('02:00');
    expect(normalizeTimeOfDay(undefined)).toBe('02:00');
    expect(normalizeSchedule({ destinations: [] }).destinations).toEqual(['opfs']);
  });
});

describe('computeNextRun', () => {
  it('daily: today slot if ahead, else tomorrow', () => {
    const s = sched({ frequency: 'daily', timeOfDay: '02:00' });
    expect(computeNextRun(s, new Date(2026, 11, 13, 1, 0)).getDate()).toBe(13);
    expect(computeNextRun(s, new Date(2026, 11, 13, 1, 0)).getHours()).toBe(2);
    expect(computeNextRun(s, new Date(2026, 11, 13, 3, 0)).getDate()).toBe(14);
  });

  it('weekly: next matching weekday at time', () => {
    // 2026-12-13 is a Sunday; weekday 5 = Friday -> 2026-12-18
    const s = sched({ frequency: 'weekly', weekday: 5, timeOfDay: '03:00' });
    const next = computeNextRun(s, new Date(2026, 11, 13, 10, 0));
    expect(next.getDay()).toBe(5);
    expect(next.getDate()).toBe(18);
    // Same-day before the slot counts; after the slot rolls a full week.
    const sameDay = computeNextRun(s, new Date(2026, 11, 18, 1, 0));
    expect(sameDay.getDate()).toBe(18);
    const afterSlot = computeNextRun(s, new Date(2026, 11, 18, 4, 0));
    expect(afterSlot.getDate()).toBe(25);
  });

  it('every-hours: anchored on last run, else on from', () => {
    const s = sched({ frequency: 'every-hours', intervalHours: 6, lastRunAt: new Date(2026, 11, 13, 0, 0).getTime() });
    expect(computeNextRun(s, new Date(2026, 11, 13, 1, 0)).getHours()).toBe(6);
    const never = sched({ frequency: 'every-hours', intervalHours: 6, lastRunAt: null });
    expect(computeNextRun(never, new Date(2026, 11, 13, 1, 0)).getHours()).toBe(7);
  });
});

describe('isScheduleDue', () => {
  it('disabled is never due', () => {
    expect(isScheduleDue(sched({ enabled: false }), new Date())).toBe(false);
    expect(nextScheduledRun(sched({ enabled: false }))).toBeNull();
  });

  it('daily: due after slot passed since last run (catch-up for missed days)', () => {
    const last = new Date(2026, 11, 11, 2, 0).getTime(); // Dec 11 02:00
    const s = sched({ enabled: true, frequency: 'daily', timeOfDay: '02:00', lastRunAt: last });
    expect(isScheduleDue(s, new Date(2026, 11, 12, 1, 0))).toBe(false); // next slot Dec 12 02:00
    expect(isScheduleDue(s, new Date(2026, 11, 12, 3, 0))).toBe(true);
    expect(isScheduleDue(s, new Date(2026, 11, 15, 9, 0))).toBe(true); // 3 missed days -> catch up once
  });

  it('never-run schedules are due immediately (first backup right after enabling)', () => {
    const s = sched({ enabled: true, frequency: 'daily', timeOfDay: '02:00', lastRunAt: null });
    expect(isScheduleDue(s, new Date(2026, 11, 13, 10, 0))).toBe(true);
    expect(isScheduleDue(s, new Date(2026, 11, 13, 1, 0))).toBe(true);
  });

  it('never-run weekly is due immediately, then anchors on the run', () => {
    const weekly = sched({ enabled: true, frequency: 'weekly', weekday: 5, timeOfDay: '02:00', lastRunAt: null });
    expect(isScheduleDue(weekly, new Date(2026, 11, 13, 10, 0))).toBe(true); // Sunday, first run
    expect(isScheduleDue(weekly, new Date(2026, 11, 18, 1, 0))).toBe(true);
    const hours = sched({ enabled: true, frequency: 'every-hours', intervalHours: 6, lastRunAt: null });
    expect(isScheduleDue(hours, new Date(2026, 11, 13, 10, 0))).toBe(true);
  });

  it('nextScheduledRun returns now when due, the slot otherwise', () => {
    const last = new Date(2026, 11, 12, 2, 0).getTime();
    const s = sched({ enabled: true, frequency: 'daily', timeOfDay: '02:00', lastRunAt: last });
    const before = new Date(2026, 11, 13, 1, 0);
    expect(nextScheduledRun(s, before)?.getTime()).toBe(new Date(2026, 11, 13, 2, 0).getTime());
    const after = new Date(2026, 11, 13, 5, 0);
    expect(nextScheduledRun(s, after)?.getTime()).toBe(after.getTime());
  });
});

describe('planRetention', () => {
  it('keeps newest N and plans the rest for deletion', () => {
    const files = [5, 4, 3, 2, 1].map((modifiedMs) => ({ name: `b${modifiedMs}`, modifiedMs }));
    expect(planRetention(files, 2).map((f) => f.name)).toEqual(['b3', 'b2', 'b1']);
    expect(planRetention(files, 7)).toEqual([]);
    expect(planRetention(files, 0).length).toBe(4); // clamped to keep >= 1
  });
});
