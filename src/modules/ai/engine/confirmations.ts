import type { PendingToolCall } from '../types';
import { normalizeArabic } from '@/core/utils/normalizeArabic';
import { sanitizeToolArgs } from './argNormalizers';
import { stableStringify } from './stableStringify';

/**
 * Identical-retry ceiling: the same write (toolName + stable args) that
 * fails this many times stops spawning confirmation cards — the model gets
 * an honest error instead of an infinite approve→fail→retry loop.
 */
export const WRITE_RETRY_LIMIT = 2;

function cleanArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  return sanitizeToolArgs(args as Record<string, unknown>).args;
}

/** Stable key for a (toolName, args) pair — key order must not matter. */
export function writeAttemptKey(toolName: string, args: unknown): string {
  // Key on what executeToolCall will ACTUALLY run, not raw model text.
  // "1,000" vs 1000, "12-8" vs 2026-08-12 collapse to one write attempt.
  return `${toolName}::${stableStringify(cleanArgs(args))}`;
}

/** Find a pending write by callId (pure — no store access). */
export function findPendingCall(calls: PendingToolCall[], callId: string): PendingToolCall | undefined {
  return calls.find((c) => c.callId === callId);
}

/**
 * Remove a pending write by callId (pure — returns a new array).
 * The engine prunes BEFORE any await: main-thread saturation can process
 * a second queued UI activation before React flushes, and the old
 * "prune after execute" window executed the same financial write twice.
 */
export function prunePendingCall(calls: PendingToolCall[], callId: string): PendingToolCall[] {
  return calls.filter((c) => c.callId !== callId);
}

/**
 * Append a JEV badge/reason to a card summary (Phase-9 extraction): joins
 * with ' — ' and never duplicates a badge already present. Empty badge →
 * summary unchanged ('' when no summary either).
 */
export function withBadge(current: string | undefined, badge: string | undefined): string {
  if (!badge) return current ?? '';
  if (current?.includes(badge)) return current;
  return [current, badge].filter(Boolean).join(' — ');
}

/** True when this exact write already failed enough to stop re-asking. */
export function hasExhaustedRetries(attempts: Map<string, number>, toolName: string, args: unknown): boolean {
  return (attempts.get(writeAttemptKey(toolName, args)) ?? 0) >= WRITE_RETRY_LIMIT;
}

/**
 * Dedup key for READ/search calls — Arabic-normalized at the leaves AND
 * argument-normalized exactly like execution. "شركة الأمل" vs "شركه الامل",
 * "1,000" vs 1000, "12-8" vs 2026-08-12 map to ONE key.
 * Writes use writeAttemptKey on the same cleaned args.
 */
export function readAttemptKey(toolName: string, args: unknown): string {
  // Pagination CAP alone must not mint a fresh key (live 2026-12-15: the
  // model alternated limit:10 / no-limit on the same search and evaded the
  // loop guard every other cycle). `page` stays in the key — paging to the
  // NEXT page is a legitimate different read; only the row cap is dropped
  // (a replayed superset result is a safe substitute for a smaller cap).
  const capped = (args && typeof args === 'object' && !Array.isArray(args))
    ? Object.fromEntries(Object.entries(args as Record<string, unknown>).filter(([k]) => k !== 'limit'))
    : args;
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, stable((v as Record<string, unknown>)[k])]),
      );
    }
    if (typeof v === 'string') {
      return normalizeArabic(v);
    }
    return v;
  };
  return `${toolName}::${stableStringify(stable(cleanArgs(capped)))}`;
}
